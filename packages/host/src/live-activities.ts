import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import {
  buildLiveActivitySnapshot, classifySessionPhase, liveActivityActions, liveActivityContent, liveActivityDetailLink,
  liveActivityNoticeSchema, liveActivityPushToStartSchema, liveActivitySessionTask, liveActivitySubscriptionSchema,
  liveActivityStartText, liveActivityTerminalTask, needsAttention, phasePriority, pickText, RpcError, terminalState,
  wakeupNoticeSchema, WIRE_TEXT, type LiveActivityNotice, type TextLocale, type LiveActivityPushToStart, type LiveActivitySubscription, type LiveActivityTask,
  type SessionSummary, type TerminalInfo, type WakeupEventType, type WakeupNotice,
} from "@linkshell/wire";
import type { SessionHub, Subscriber } from "./hub.js";
import type { TerminalManager } from "./terminals.js";

const SUBSCRIBE_PENDING_MS = 90_000;
const ORPHAN_BACKOFF_BASE_MS = 120_000;
const ORPHAN_BACKOFF_CAP_MS = 15 * 60 * 1000;
const ESCALATION_FLOOR_MS = 60_000;
const PUSH_TO_START_ACTIVITY_MAX_AGE_MS = 8 * 60 * 60 * 1000;
const ROUTINE_COALESCE_MS = 15_000;
const DEFAULT_SCHEDULE_MS = 5000;

export type RegistrationState = "active" | "ending";
export type PushToStartState = "idle" | "starting_pending_subscribe" | "orphan_backoff";

export interface LiveActivityRegistrationDiagnostic {
  activityId: string;
  computerKey: string;
  deviceId?: string;
  state: RegistrationState;
  expiresAt: number;
  sequence: number;
  failures: number;
  retryAfter?: number;
  pendingNotices: number;
}

export interface PushToStartDiagnostic {
  deviceId: string;
  platform: LiveActivityPushToStart["platform"];
  computerKey: string;
  ptsState: PushToStartState;
  expiresAt: number;
  orphanStrikes: number;
  lastAttemptAt?: number;
  subscribeDeadlineAt?: number;
  backoffUntil?: number;
  hasPendingStart: boolean;
  ptsActivityActive?: boolean;
  ptsActivityBound?: boolean;
  failures: number;
}

export interface LiveActivityDiagnostics {
  serviceUrl: string;
  stopped: boolean;
  flushing: boolean;
  watchedSessions: number;
  registrations: LiveActivityRegistrationDiagnostic[];
  pushToStart: PushToStartDiagnostic[];
}

interface Registration extends LiveActivitySubscription {
  state: RegistrationState;
  sequence: number; retryAfter?: number; failures?: number;
  notices?: LiveActivityNotice[]; lastNoticeId?: string;
  /** In-memory digest of the last accepted delivery to avoid burning APNs budget on unchanged heartbeats. */
  lastPayloadHash?: string;
}

interface PendingPushToStart {
  sessionId: string;
  phase: LiveActivityTask["phase"];
  requestKey: string;
  wakeup?: WakeupNotice;
  createdAt: number;
}

interface PushToStartRegistration extends LiveActivityPushToStart {
  sequence: number;
  retryAfter?: number;
  failures?: number;
  pendingStart?: PendingPushToStart;
  ptsState: PushToStartState;
  lastPushToStartAt?: number;
  lastAttemptAt?: number;
  subscribeDeadlineAt?: number;
  backoffUntil?: number;
  orphanStrikes: number;
  lastStartRequestKey?: string;
  lastStartPhase?: LiveActivityTask["phase"];
  /** True after push-to-start launched a card so desktop answers/ends forward via /v1/push-to-start/:deviceId/events. */
  ptsActivityActive?: boolean;
  /** True once /v1/push-to-start/:deviceId/events confirmed APNs delivery to a background-bound activity token. */
  ptsActivityBound?: boolean;
  ptsActivityStartedAt?: number;
  ptsLastPayloadHash?: string;
  ptsNotices?: LiveActivityNotice[];
  ptsLastNoticeId?: string;
}

function sessionRequestKey(value: SessionSummary): string {
  return [value.permission?.requestId, ...(value.asyncQuestions ?? []).map((question) => question.id)]
    .filter(Boolean)
    .join(":");
}

function isUrgentPhase(phase: LiveActivityTask["phase"]): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input" || phase === "failed";
}

function isPhaseEscalation(
  previousPhase: LiveActivityTask["phase"] | undefined,
  nextPhase: LiveActivityTask["phase"],
): boolean {
  return previousPhase === "failed" && (nextPhase === "waiting_for_approval" || nextPhase === "waiting_for_input");
}

function pickHighestAttentionSession(sessions: SessionSummary[]): SessionSummary | undefined {
  const urgent = sessions.filter((session) => !session.archived && (needsAttention(session) || session.state === "error"));
  if (!urgent.length) return undefined;
  return urgent.sort((a, b) => {
    const pa = phasePriority(classifySessionPhase(a, true));
    const pb = phasePriority(classifySessionPhase(b, true));
    if (pa !== pb) return pa - pb;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  })[0];
}

function isValidPushToStartState(value: unknown): value is PushToStartState {
  return value === "idle" || value === "starting_pending_subscribe" || value === "orphan_backoff";
}

function isValidPhase(value: unknown): value is LiveActivityTask["phase"] {
  return value === "waiting_for_approval"
    || value === "waiting_for_input"
    || value === "failed"
    || value === "running"
    || value === "starting"
    || value === "completed"
    || value === "stale";
}

function isSupersededRegistration(existing: Registration, incoming: LiveActivitySubscription): boolean {
  if (existing.activityId === incoming.activityId) return false;
  if (existing.computerKey !== incoming.computerKey) return false;
  if (existing.deviceId && incoming.deviceId) {
    return existing.deviceId === incoming.deviceId || existing.grant === incoming.grant;
  }
  if (existing.grant === incoming.grant) return true;
  // Legacy subscriptions without deviceId cannot be distinguished per device; supersede
  // older untagged entries for the same computerKey to stop duplicate APNs fanout.
  return !existing.deviceId || !incoming.deviceId;
}

/** Its subscriptions outlive a phone socket; only a device-scoped delivery grant leaves that socket. */
/**
 * The push service titles a lock-screen alert in the device's language. Chinese is its default,
 * so it is left out then: the request stays exactly what push services before this field accept.
 */
function alertLocale(locale: TextLocale | undefined): { locale?: "en" | "ja" } {
  return locale === "en" || locale === "ja" ? { locale } : {};
}

function writeEntries(path: string, entries: unknown[]): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, JSON.stringify(entries), { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

export class LiveActivityRelay {
  private readonly registrations = new Map<string, Registration>();
  private readonly pushToStart = new Map<string, PushToStartRegistration>();
  private readonly watched = new Map<string, Subscriber>();
  private readonly sessions = new Map<string, SessionSummary>();
  private readonly terminals = new Map<string, TerminalInfo>();
  private readonly stopListeners: Array<() => void> = [];
  private readonly abort = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private scheduledAt = 0;
  private heartbeat?: ReturnType<typeof setInterval>;
  private stopped = false;
  private flushing = false;

  constructor(private readonly options: {
    path: string;
    hub: Pick<SessionHub, "listSessions" | "subscribe" | "unsubscribe" | "onSummary" | "onRemoved">;
    terminals: Pick<TerminalManager, "list" | "onChange">;
    computerName: () => string;
    machineId?: () => string;
    /** True when the user is actively viewing this session on a foreground client; downgrades alerts to silent updates. */
    isSessionFocused?: (sessionId: string) => boolean;
    onWakeup?: (notice: WakeupNotice) => void;
    serviceUrl?: string;
    pushToStartCooldownMs?: number;
    pushToStartSubscribePendingMs?: number;
    pushToStartBackoffBaseMs?: number;
    pushToStartEscalationFloorMs?: number;
    request?: typeof fetch;
    log: (message: string) => void;
  }) {}

  private get serviceUrl() { return (this.options.serviceUrl ?? "https://push.itool.tech").replace(/\/$/, ""); }
  private get pushToStartPath() { return `${this.options.path.replace(/\.json$/, "")}-push-to-start.json`; }
  private get orphanBackoffCapMs() { return this.options.pushToStartCooldownMs ?? ORPHAN_BACKOFF_CAP_MS; }
  private get subscribePendingMs() { return this.options.pushToStartSubscribePendingMs ?? SUBSCRIBE_PENDING_MS; }
  private get orphanBackoffBaseMs() { return this.options.pushToStartBackoffBaseMs ?? ORPHAN_BACKOFF_BASE_MS; }
  private get escalationFloorMs() { return this.options.pushToStartEscalationFloorMs ?? ESCALATION_FLOOR_MS; }
  private resolveComputerName() {
    const configured = this.options.computerName?.()?.trim();
    return [...(configured || hostname().trim() || "LinkShell")].slice(0, 80).join("") || "LinkShell";
  }
  private pushToStartKey(item: Pick<LiveActivityPushToStart, "deviceId" | "platform" | "computerKey">) {
    return `${item.deviceId}:${item.platform}:${item.computerKey}`;
  }
  private hasForegroundFor(computerKey: string, deviceId?: string, now = Date.now()) {
    for (const row of this.registrations.values()) {
      // A registration whose `end` is in flight cannot absorb new attention (fixes N1 end-vs-start race).
      if (row.state === "ending" || row.computerKey !== computerKey || row.expiresAt <= now) continue;
      if (!row.deviceId || !deviceId || row.deviceId === deviceId) return true;
    }
    return false;
  }
  private isPushToStartActivityAlive(row: PushToStartRegistration, now = Date.now()): boolean {
    if (!row.ptsActivityActive || row.expiresAt <= now) return false;
    if (this.hasForegroundFor(row.computerKey, row.deviceId, now)) return false;
    if (row.ptsActivityStartedAt && now - row.ptsActivityStartedAt >= PUSH_TO_START_ACTIVITY_MAX_AGE_MS) return false;
    return true;
  }
  private hasActivePushToStartActivity(now = Date.now()): boolean {
    for (const row of this.pushToStart.values()) {
      if (this.isPushToStartActivityAlive(row, now)) return true;
    }
    return false;
  }
  private clearPushToStartActivity(row: PushToStartRegistration): boolean {
    const had = Boolean(
      row.ptsActivityActive ||
      row.ptsActivityBound ||
      row.ptsActivityStartedAt !== undefined ||
      row.ptsLastPayloadHash !== undefined ||
      row.ptsNotices?.length ||
      row.ptsLastNoticeId !== undefined,
    );
    row.ptsActivityActive = false;
    row.ptsActivityBound = false;
    row.ptsActivityStartedAt = undefined;
    row.ptsLastPayloadHash = undefined;
    row.ptsNotices = undefined;
    row.ptsLastNoticeId = undefined;
    return had;
  }
  private advancePushToStartState(row: PushToStartRegistration, now = Date.now()): boolean {
    let changed = false;
    if (row.ptsActivityActive && row.ptsActivityStartedAt && now - row.ptsActivityStartedAt >= PUSH_TO_START_ACTIVITY_MAX_AGE_MS) {
      this.clearPushToStartActivity(row);
      changed = true;
    }
    if (row.ptsActivityBound) {
      // Confirmed bound via push-to-start bridge: not an orphan.
      if (row.ptsState !== "idle" || row.orphanStrikes !== 0 || row.subscribeDeadlineAt !== undefined || row.backoffUntil !== undefined) {
        row.ptsState = "idle";
        row.orphanStrikes = 0;
        row.subscribeDeadlineAt = undefined;
        row.backoffUntil = undefined;
        changed = true;
      }
      return changed;
    }
    if (this.orphanBackoffCapMs <= 0) {
      if (row.ptsState !== "idle" || row.subscribeDeadlineAt !== undefined || row.backoffUntil !== undefined) {
        row.ptsState = "idle";
        row.subscribeDeadlineAt = undefined;
        row.backoffUntil = undefined;
        changed = true;
      }
      return changed;
    }
    if (row.ptsState === "starting_pending_subscribe") {
      const deadline = row.subscribeDeadlineAt ?? ((row.lastAttemptAt ?? row.lastPushToStartAt ?? 0) + this.subscribePendingMs);
      if (now >= deadline) {
        row.orphanStrikes = (row.orphanStrikes ?? 0) + 1;
        const backoffMs = Math.min(this.orphanBackoffCapMs, this.orphanBackoffBaseMs * 2 ** (row.orphanStrikes - 1));
        row.ptsState = "orphan_backoff";
        row.backoffUntil = deadline + backoffMs;
        row.subscribeDeadlineAt = undefined;
        changed = true;
      }
    }
    if (row.ptsState === "orphan_backoff") {
      if (typeof row.backoffUntil !== "number" || now >= row.backoffUntil) {
        row.ptsState = "idle";
        row.backoffUntil = undefined;
        changed = true;
      }
    }
    return changed;
  }
  private canStartPushToStart(
    row: PushToStartRegistration,
    candidate: { requestKey: string; phase: LiveActivityTask["phase"] },
    now = Date.now(),
  ): boolean {
    if (this.advancePushToStartState(row, now)) this.savePushToStart();
    // An activity already confirmed bound on the push service receives live updates via /events
    // and must not spawn a duplicate push-to-start card.
    if (row.ptsActivityBound && this.isPushToStartActivityAlive(row, now)) return false;
    if (this.orphanBackoffCapMs <= 0) return true;
    if (row.ptsState === "idle") return true;
    if (row.ptsState === "starting_pending_subscribe") return false;
    // Inside orphan_backoff: permit bypass after the anti-spam floor for a genuinely new
    // approval/question requestId or a phase escalation (failed -> waiting_*).
    const lastAttempt = row.lastAttemptAt ?? row.lastPushToStartAt ?? 0;
    if (now - lastAttempt < this.escalationFloorMs) return false;
    const isNewDistinctRequest = Boolean(candidate.requestKey) && candidate.requestKey !== (row.lastStartRequestKey ?? "");
    const isEscalation = isPhaseEscalation(row.lastStartPhase, candidate.phase);
    return isNewDistinctRequest || isEscalation;
  }
  private resetPushToStartState(
    computerKey: string,
    deviceId?: string,
    options: { clearPending?: boolean; now?: number } = {},
  ) {
    const now = options.now ?? Date.now();
    let changed = false;
    for (const row of this.pushToStart.values()) {
      if (row.computerKey !== computerKey) continue;
      if (deviceId && row.deviceId !== deviceId) continue;
      if (!options.clearPending && this.hasForegroundFor(computerKey, row.deviceId, now)) continue;
      if (this.clearPushToStartActivity(row)) changed = true;
      if (
        row.ptsState !== "idle" ||
        row.orphanStrikes !== 0 ||
        row.lastPushToStartAt !== undefined ||
        row.lastAttemptAt !== undefined ||
        row.subscribeDeadlineAt !== undefined ||
        row.backoffUntil !== undefined ||
        row.lastStartRequestKey !== undefined ||
        row.lastStartPhase !== undefined
      ) {
        row.ptsState = "idle";
        row.orphanStrikes = 0;
        row.lastPushToStartAt = undefined;
        row.lastAttemptAt = undefined;
        row.subscribeDeadlineAt = undefined;
        row.backoffUntil = undefined;
        row.lastStartRequestKey = undefined;
        row.lastStartPhase = undefined;
        changed = true;
      }
      if (options.clearPending && row.pendingStart) {
        row.pendingStart = undefined;
      }
    }
    if (changed) this.savePushToStart();
  }
  private hasPendingPushToStart() {
    for (const row of this.pushToStart.values()) {
      if (row.pendingStart) return true;
    }
    return false;
  }

  /** Non-secret diagnostic snapshot for `support-bundle` and runtime inspection (zero tokens/grants). */
  getDiagnostics(now = Date.now()): LiveActivityDiagnostics {
    const registrations: LiveActivityRegistrationDiagnostic[] = [...this.registrations.values()].map((row) => ({
      activityId: row.activityId,
      computerKey: row.computerKey,
      ...(row.deviceId ? { deviceId: row.deviceId } : {}),
      state: row.state,
      expiresAt: row.expiresAt,
      sequence: row.sequence,
      failures: row.failures ?? 0,
      ...(row.retryAfter ? { retryAfter: row.retryAfter } : {}),
      pendingNotices: row.notices?.length ?? 0,
    }));
    const pushToStart: PushToStartDiagnostic[] = [...this.pushToStart.values()].map((row) => {
      let ptsState = row.ptsState;
      let orphanStrikes = row.orphanStrikes;
      let subscribeDeadlineAt = row.subscribeDeadlineAt;
      let backoffUntil = row.backoffUntil;
      if (this.orphanBackoffCapMs <= 0) {
        ptsState = "idle";
        subscribeDeadlineAt = undefined;
        backoffUntil = undefined;
      } else {
        if (ptsState === "starting_pending_subscribe") {
          const deadline = subscribeDeadlineAt ?? ((row.lastAttemptAt ?? row.lastPushToStartAt ?? 0) + this.subscribePendingMs);
          if (now >= deadline) {
            orphanStrikes += 1;
            const backoffMs = Math.min(this.orphanBackoffCapMs, this.orphanBackoffBaseMs * 2 ** (orphanStrikes - 1));
            ptsState = "orphan_backoff";
            backoffUntil = deadline + backoffMs;
            subscribeDeadlineAt = undefined;
          }
        }
        if (ptsState === "orphan_backoff" && (typeof backoffUntil !== "number" || now >= backoffUntil)) {
          ptsState = "idle";
          backoffUntil = undefined;
        }
      }
      return {
        deviceId: row.deviceId,
        platform: row.platform,
        computerKey: row.computerKey,
        ptsState,
        expiresAt: row.expiresAt,
        orphanStrikes,
        ...(row.lastAttemptAt !== undefined ? { lastAttemptAt: row.lastAttemptAt } : {}),
        ...(subscribeDeadlineAt !== undefined ? { subscribeDeadlineAt } : {}),
        ...(backoffUntil !== undefined ? { backoffUntil } : {}),
        hasPendingStart: Boolean(row.pendingStart),
        ...(row.ptsActivityActive ? { ptsActivityActive: true } : {}),
        ...(row.ptsActivityBound ? { ptsActivityBound: true } : {}),
        failures: row.failures ?? 0,
      };
    });
    return {
      serviceUrl: this.serviceUrl,
      stopped: this.stopped,
      flushing: this.flushing,
      watchedSessions: this.watched.size,
      registrations,
      pushToStart,
    };
  }

  start() {
    try {
      if (existsSync(this.options.path)) {
        const saved: unknown = JSON.parse(readFileSync(this.options.path, "utf8"));
        if (Array.isArray(saved)) for (const item of saved.slice(0, 16)) {
          const parsed = liveActivitySubscriptionSchema.safeParse(item);
          if (parsed.success && parsed.data.expiresAt > Date.now() && parsed.data.serviceUrl === this.serviceUrl) {
            const notices = (Array.isArray(item.notices) ? item.notices : []).flatMap((notice: unknown) => {
              const result = liveActivityNoticeSchema.safeParse(notice);
              return result.success && Date.now() - result.data.createdAt < 180_000 ? [result.data] : [];
            }).slice(-8);
            const restored: Registration = {
              ...parsed.data,
              state: "active",
              sequence: Number.isSafeInteger(item.sequence) ? item.sequence : 0,
              notices,
              lastNoticeId: typeof item.lastNoticeId === "string" ? item.lastNoticeId.slice(0, 128) : undefined,
            };
            for (const [existingId, existing] of this.registrations) {
              if (isSupersededRegistration(existing, restored)) {
                this.registrations.delete(existingId);
              }
            }
            this.registrations.set(parsed.data.activityId, restored);
          }
        }
      }
    } catch { this.options.log("[live-activity] could not restore registrations"); }
    try {
      if (existsSync(this.pushToStartPath)) {
        const saved: unknown = JSON.parse(readFileSync(this.pushToStartPath, "utf8"));
        const now = Date.now();
        if (Array.isArray(saved)) for (const item of saved.slice(0, 16)) {
          const parsed = liveActivityPushToStartSchema.safeParse(item);
          if (parsed.success && parsed.data.expiresAt > now && parsed.data.serviceUrl === this.serviceUrl) {
            const key = this.pushToStartKey(parsed.data);
            const raw = item as Record<string, unknown>;
            const seq = raw.sequence;
            const lastSent = typeof raw.lastPushToStartAt === "number" && Number.isSafeInteger(raw.lastPushToStartAt) && raw.lastPushToStartAt > 0
              ? raw.lastPushToStartAt
              : undefined;
            const lastAttemptAt = typeof raw.lastAttemptAt === "number" && Number.isSafeInteger(raw.lastAttemptAt) && raw.lastAttemptAt > 0
              ? raw.lastAttemptAt
              : lastSent;
            const orphanStrikes = typeof raw.orphanStrikes === "number" && Number.isSafeInteger(raw.orphanStrikes) && raw.orphanStrikes >= 0
              ? raw.orphanStrikes
              : 0;
            const subscribeDeadlineAt = typeof raw.subscribeDeadlineAt === "number" && Number.isSafeInteger(raw.subscribeDeadlineAt) && raw.subscribeDeadlineAt > 0
              ? raw.subscribeDeadlineAt
              : undefined;
            const backoffUntil = typeof raw.backoffUntil === "number" && Number.isSafeInteger(raw.backoffUntil) && raw.backoffUntil > 0
              ? raw.backoffUntil
              : undefined;
            const lastStartRequestKey = typeof raw.lastStartRequestKey === "string" ? raw.lastStartRequestKey.slice(0, 512) : undefined;
            const lastStartPhase = isValidPhase(raw.lastStartPhase) ? raw.lastStartPhase : undefined;

            let ptsState: PushToStartState = isValidPushToStartState(raw.ptsState) ? raw.ptsState : "idle";
            let resolvedSubscribeDeadlineAt = subscribeDeadlineAt;
            let resolvedBackoffUntil = backoffUntil;
            let resolvedStrikes = orphanStrikes;
            if (!isValidPushToStartState(raw.ptsState) && lastSent !== undefined) {
              // Seamless migration from legacy persisted `lastPushToStartAt`.
              ptsState = "starting_pending_subscribe";
              resolvedSubscribeDeadlineAt = lastSent + this.subscribePendingMs;
              resolvedBackoffUntil = undefined;
              resolvedStrikes = 0;
            }
            const ptsActivityStartedAt = typeof raw.ptsActivityStartedAt === "number" && Number.isSafeInteger(raw.ptsActivityStartedAt) && raw.ptsActivityStartedAt > 0
              ? raw.ptsActivityStartedAt
              : undefined;
            const ptsActivityActive = raw.ptsActivityActive === true && (!ptsActivityStartedAt || now - ptsActivityStartedAt < PUSH_TO_START_ACTIVITY_MAX_AGE_MS);
            const ptsActivityBound = ptsActivityActive && raw.ptsActivityBound === true;
            const restored: PushToStartRegistration = {
              ...parsed.data,
              sequence: typeof seq === "number" && Number.isSafeInteger(seq) ? seq : 0,
              ptsState,
              lastPushToStartAt: lastSent,
              lastAttemptAt,
              subscribeDeadlineAt: resolvedSubscribeDeadlineAt,
              backoffUntil: resolvedBackoffUntil,
              orphanStrikes: resolvedStrikes,
              lastStartRequestKey,
              lastStartPhase,
              ...(ptsActivityActive ? { ptsActivityActive: true, ptsActivityStartedAt } : {}),
              ...(ptsActivityBound ? { ptsActivityBound: true } : {}),
            };
            this.advancePushToStartState(restored, now);
            this.pushToStart.set(key, restored);
          }
        }
      }
    } catch { this.options.log("[live-activity] could not restore push-to-start registrations"); }
    for (const session of this.options.hub.listSessions({ limit: 200 }).sessions) this.sessions.set(session.id, session);
    for (const terminal of this.options.terminals.list()) this.terminals.set(terminal.id, terminal);
    this.stopListeners.push(this.options.hub.onSummary((session) => this.sessionChanged(session)),
      this.options.hub.onRemoved((sessionId) => this.sessionRemoved(sessionId)),
      this.options.terminals.onChange((terminal, closed) => this.terminalChanged(terminal, closed)));
    this.heartbeat = setInterval(() => {
      if (this.stopped) return;
      if (this.pushToStart.size && !this.registrations.size && !this.hasPendingPushToStart()) {
        this.reconcileWatches(this.options.hub.listSessions({ limit: 200 }).sessions);
      }
      this.schedule();
    }, 60_000);
    this.heartbeat.unref();
    if (this.pushToStart.size && !this.registrations.size) {
      this.reconcileWatches(this.options.hub.listSessions({ limit: 200 }).sessions);
    }
    this.schedule(0);
  }

  subscribe(subscription: LiveActivitySubscription) {
    const data = liveActivitySubscriptionSchema.parse(subscription);
    if (data.serviceUrl !== this.serviceUrl) throw RpcError.app("invalid_params", "实时活动服务地址与电脑配置不一致");
    if (data.expiresAt <= Date.now() || data.expiresAt > Date.now() + 8 * 60 * 60 * 1000) throw RpcError.app("invalid_params", "实时活动授权已过期");
    const superseded: Registration[] = [];
    for (const row of this.registrations.values()) {
      if (isSupersededRegistration(row, data)) superseded.push(row);
    }
    const nextSize = this.registrations.size - superseded.length + (this.registrations.has(data.activityId) ? 0 : 1);
    if (nextSize > 16) throw RpcError.app("busy", "实时活动数量已达上限");
    for (const old of superseded) {
      this.registrations.delete(old.activityId);
      this.options.log(`[live-activity] retiring superseded ${old.activityId} (replaced by ${data.activityId})`);
      void this.retireSuperseded(old);
    }
    const previous = this.registrations.get(data.activityId);
    // Clear lastPayloadHash on (re)subscribe so foreground resume always pushes one fresh reconciliation snapshot.
    this.registrations.set(data.activityId, {
      ...previous,
      ...data,
      state: "active",
      sequence: previous?.sequence ?? 0,
      lastPayloadHash: undefined,
    });
    if (!previous) this.options.log(`[live-activity] registered ${data.activityId}`);
    // Successful foreground subscribe proves the device woke cleanly: clear pendingStart,
    // reset orphan strikes to 0, and return push-to-start FSM to idle.
    this.resetPushToStartState(data.computerKey, data.deviceId, { clearPending: true });
    this.save();
    this.schedule(0);
  }

  private async retireSuperseded(old: Registration) {
    if (this.stopped || old.expiresAt <= Date.now()) return;
    const sequence = Math.max(Date.now(), old.sequence + 1);
    const contentState = liveActivityContent({
      active: false,
      computerName: this.resolveComputerName(),
      computerKey: old.computerKey,
      phase: "completed",
      title: pickText(old.locale, WIRE_TEXT.supersededTitle),
      subtitle: pickText(old.locale, WIRE_TEXT.supersededSubtitle),
      deepLink: `linkshell:///activity?computer=${encodeURIComponent(old.computerKey)}`,
    });
    try {
      const response = await this.request()(`${this.serviceUrl}/v1/activities/${old.activityId}/events`, {
        method: "POST",
        headers: { Authorization: `Bearer ${old.grant}`, "content-type": "application/json" },
        body: JSON.stringify({ sequence, event: "end", contentState, notice: null }),
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(10_000)]),
        redirect: "error",
      });
      if (!response.ok && response.status !== 410 && !this.stopped) {
        await this.request()(`${this.serviceUrl}/v1/activities/${old.activityId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${old.grant}` },
          signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(10_000)]),
          redirect: "error",
        });
      }
    } catch { /* Best-effort cleanup of superseded activity grant. */ }
  }

  registerPushToStart(registration: LiveActivityPushToStart): { ok: true } {
    const data = liveActivityPushToStartSchema.parse(registration);
    if (data.serviceUrl !== this.serviceUrl) throw RpcError.app("invalid_params", "实时活动服务地址与电脑配置不一致");
    if (data.expiresAt <= Date.now() || data.expiresAt > Date.now() + 30 * 24 * 60 * 60 * 1000) {
      throw RpcError.app("invalid_params", "实时活动授权已过期");
    }
    const key = this.pushToStartKey(data);
    if (!this.pushToStart.has(key) && this.pushToStart.size >= 16) throw RpcError.app("busy", "实时活动数量已达上限");
    const previous = this.pushToStart.get(key);
    const sameGrant = previous?.grant === data.grant;
    this.pushToStart.set(key, {
      ...previous,
      ...data,
      sequence: previous?.sequence ?? 0,
      ptsState: previous?.ptsState ?? "idle",
      orphanStrikes: previous?.orphanStrikes ?? 0,
      ...(sameGrant ? {} : {
        ptsActivityActive: false,
        ptsActivityBound: false,
        ptsActivityStartedAt: undefined,
        ptsLastPayloadHash: undefined,
        ptsNotices: undefined,
        ptsLastNoticeId: undefined,
      }),
      failures: 0,
      retryAfter: 0,
    });
    if (!previous) this.options.log(`[live-activity] registered push-to-start ${data.platform}:${data.deviceId}`);
    this.savePushToStart();
    if (!this.stopped) this.reconcileWatches(this.options.hub.listSessions({ limit: 200 }).sessions);
    return { ok: true };
  }

  async unsubscribe(activityId: string) {
    const registration = this.registrations.get(activityId);
    this.registrations.delete(activityId);
    if (registration) {
      this.options.log(`[live-activity] revoked by device ${activityId}`);
      this.resetPushToStartState(registration.computerKey, registration.deviceId, { clearPending: false });
    }
    this.save();
    if (!this.registrations.size && !this.pushToStart.size) this.reconcileWatches([]);
    if (!registration) return;
    try {
      await this.request()(`${this.serviceUrl}/v1/activities/${activityId}`, {
        method: "DELETE", headers: { Authorization: `Bearer ${registration.grant}` },
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(10_000)]), redirect: "error",
      });
    } catch { /* The native activity already ended; the server also bounds every grant's lifetime. */ }
  }

  private request() { return this.options.request ?? fetch; }
  private startText(phase: LiveActivityTask["phase"], locale: TextLocale | undefined): { title?: string; subtitle?: string } {
    if (!locale || locale === "zh") return {};
    const text = liveActivityStartText(phase);
    return { title: pickText(locale, text.title), subtitle: pickText(locale, text.subtitle) };
  }
  private sessionChanged(session: SessionSummary) {
    const before = this.sessions.get(session.id);
    this.sessions.set(session.id, session);
    let immediate = false;
    let routineRunning = false;
    if (!session.archived) {
      const task = liveActivitySessionTask(session);
      const beforePhase = before ? liveActivitySessionTask(before).phase : undefined;
      const attention = needsAttention(session) || session.state === "error";
      const wasAttention = !!before && (needsAttention(before) || before.state === "error");
      const attentionCleared = wasAttention && !attention;
      const currentRequestKey = sessionRequestKey(session);
      const beforeRequestKey = before ? sessionRequestKey(before) : "";
      const attentionTransition = attention && (!before || beforePhase !== task.phase || beforeRequestKey !== currentRequestKey);
      const completedTransition = session.state === "idle" && !!before && (before.state === "running" || needsAttention(before));
      routineRunning = !attention && !wasAttention && !completedTransition && before?.state === "running" && session.state === "running";

      // If an earlier `end` failed before flush and active work reappears, restore registration to active.
      if (!this.flushing && (attention || session.state === "running")) {
        for (const row of this.registrations.values()) {
          if (row.state === "ending") row.state = "active";
        }
      }

      const focusedOnDesktop = Boolean(this.options.isSessionFocused?.(session.id));
      const hasActivePts = this.hasActivePushToStartActivity();
      if (this.registrations.size || hasActivePts) {
        // Discovery can replay existing work after a restart. Alert on a transition
        // we observed, not on a historical question being discovered for the first time.
        if (attention && before && (beforePhase !== task.phase || beforeRequestKey !== currentRequestKey)) {
          if (!focusedOnDesktop) this.enqueue(task, currentRequestKey || String(session.updatedAt));
          immediate = true;
        } else if (completedTransition) {
          if (!focusedOnDesktop) this.enqueue(task, String(session.updatedAt));
          immediate = true;
        } else {
          this.removeOutdatedNotices(task);
          // Answering a question or resolving an approval on the computer must clear the lock-screen
          // waiting prompt immediately rather than lingering behind a routine coalesce timer.
          if (attentionCleared) immediate = true;
        }
      }

      let wakeupEventType: WakeupEventType | undefined;
      if (!focusedOnDesktop) {
        if (attentionTransition) {
          wakeupEventType = task.phase === "waiting_for_approval"
            ? "approval"
            : task.phase === "waiting_for_input"
              ? "question"
              : "error";
        } else if (completedTransition) {
          wakeupEventType = "completed";
        }
      }

      const now = Date.now();
      const wakeup: WakeupNotice | undefined = wakeupEventType
        ? wakeupNoticeSchema.parse({
            machineId: this.options.machineId?.() || "local",
            sessionId: session.id,
            eventType: wakeupEventType,
            createdAt: now,
          })
        : undefined;
      if (wakeup) {
        try {
          this.options.onWakeup?.(wakeup);
        } catch {
          this.options.log("[live-activity] wakeup listener failed");
        }
      }

      // Push-to-start wakes idle devices ONLY for actionable/urgent transitions (waiting or error),
      // never for routine running/starting turns or sessions actively focused on desktop,
      // and respects the 3-state FSM + escalation floor.
      if (this.pushToStart.size && attentionTransition && !focusedOnDesktop) {
        let queued = false;
        for (const row of this.pushToStart.values()) {
          if (row.expiresAt <= now) continue;
          if (this.hasForegroundFor(row.computerKey, row.deviceId, now)) continue;
          // An already-bound push-to-start card receives the transition directly in Phase 1b
          // with a priority-10 notice alert; if the card was dismissed (`idle: true`), Phase 2
          // immediately falls back to `/v1/activities/start`.
          if (row.ptsActivityBound && this.isPushToStartActivityAlive(row, now)) continue;
          if (!this.canStartPushToStart(row, { requestKey: currentRequestKey, phase: task.phase }, now)) continue;
          row.pendingStart = {
            sessionId: session.id,
            phase: task.phase,
            requestKey: currentRequestKey,
            wakeup,
            createdAt: now,
          };
          queued = true;
        }
        if (queued) immediate = true;
      } else if (this.pushToStart.size && attentionCleared) {
        for (const row of this.pushToStart.values()) {
          if (row.pendingStart?.sessionId === session.id) row.pendingStart = undefined;
        }
      }
    } else {
      for (const row of this.registrations.values()) row.notices = row.notices?.filter((notice) => notice.task.kind !== "session" || notice.task.id !== session.id);
      for (const row of this.pushToStart.values()) {
        if (row.pendingStart?.sessionId === session.id) row.pendingStart = undefined;
        row.ptsNotices = row.ptsNotices?.filter((notice) => notice.task.kind !== "session" || notice.task.id !== session.id);
      }
      if (before && (needsAttention(before) || before.state === "running" || before.state === "error")) immediate = true;
    }
    // Keep desktop sessions subscribed for push-to-start-only hosts so waiting/answer transitions
    // are observed in real time rather than waiting for the 30s catalog refresh.
    if (this.pushToStart.size && !this.registrations.size) {
      const stateChanged = !before || before.state !== session.state || before.archived !== session.archived || needsAttention(before) !== needsAttention(session);
      if (stateChanged) this.reconcileWatches(this.options.hub.listSessions({ limit: 200 }).sessions);
    }
    this.schedule(immediate ? 0 : routineRunning ? ROUTINE_COALESCE_MS : DEFAULT_SCHEDULE_MS);
  }
  private sessionRemoved(sessionId: string) {
    this.sessions.delete(sessionId);
    const subscriber = this.watched.get(sessionId);
    if (subscriber) {
      this.options.hub.unsubscribe(sessionId, subscriber);
      this.watched.delete(sessionId);
    }
    for (const row of this.registrations.values()) row.notices = row.notices?.filter((notice) => notice.task.kind !== "session" || notice.task.id !== sessionId);
    for (const row of this.pushToStart.values()) {
      if (row.pendingStart?.sessionId === sessionId) row.pendingStart = undefined;
      row.ptsNotices = row.ptsNotices?.filter((notice) => notice.task.kind !== "session" || notice.task.id !== sessionId);
    }
    if (this.registrations.size) this.save();
    this.schedule(0);
  }
  private terminalChanged(terminal: TerminalInfo, closed = false) {
    const before = this.terminals.get(terminal.id);
    if (closed) this.terminals.delete(terminal.id); else this.terminals.set(terminal.id, terminal);
    const task = liveActivityTerminalTask(terminal);
    if (!closed && !terminal.interrupted && before && terminalState(before).busy && !terminalState(terminal).busy) {
      this.enqueue(task, String(terminal.activeAt));
    } else if (closed) {
      for (const row of this.registrations.values()) row.notices = row.notices?.filter((notice) => notice.task.kind !== "terminal" || notice.task.id !== terminal.id);
      for (const row of this.pushToStart.values()) row.ptsNotices = row.ptsNotices?.filter((notice) => notice.task.kind !== "terminal" || notice.task.id !== terminal.id);
    } else this.removeOutdatedNotices(task);
    this.schedule();
  }
  private removeOutdatedNotices(task: LiveActivityTask) {
    for (const row of this.registrations.values()) row.notices = row.notices?.filter((notice) =>
      notice.task.id !== task.id || notice.task.kind !== task.kind || notice.task.phase === task.phase);
    for (const row of this.pushToStart.values()) row.ptsNotices = row.ptsNotices?.filter((notice) =>
      notice.task.id !== task.id || notice.task.kind !== task.kind || notice.task.phase === task.phase);
  }
  private makeNotice(task: LiveActivityTask, transition: string, now = Date.now()): LiveActivityNotice {
    return {
      id: createHash("sha256").update(JSON.stringify([task.kind, task.id, task.phase, transition])).digest("hex"),
      createdAt: now,
      task: { ...task, title: task.title.slice(0, 160), subtitle: task.subtitle.slice(0, 360), project: task.project.slice(0, 160) },
    };
  }
  private enqueuePushToStartNotice(row: PushToStartRegistration, task: LiveActivityTask, transition: string, now = Date.now()) {
    const notice = this.makeNotice(task, transition, now);
    if (row.ptsLastNoticeId !== notice.id) {
      row.ptsNotices = [...(row.ptsNotices ?? []).filter((item) => item.task.id !== task.id || item.task.kind !== task.kind), notice].slice(-8);
    }
  }
  private enqueue(task: LiveActivityTask, transition: string) {
    const now = Date.now();
    const notice = this.makeNotice(task, transition, now);
    for (const row of this.registrations.values()) {
      if (row.lastNoticeId !== notice.id) row.notices = [...(row.notices ?? []).filter((item) => item.task.id !== task.id || item.task.kind !== task.kind), notice].slice(-8);
    }
    for (const row of this.pushToStart.values()) {
      // Only attach notices to push-to-start activities that are already confirmed bound;
      // unbound initial starts already deliver an APNs alert in event:"start".
      if (row.ptsActivityBound && this.isPushToStartActivityAlive(row, now)) {
        this.enqueuePushToStartNotice(row, task, transition, now);
      }
    }
    if (this.registrations.size) this.save();
    this.schedule(0);
  }
  private save() {
    const entries = [...this.registrations.values()].map(
      ({ state: _state, retryAfter: _retry, failures: _failures, lastPayloadHash: _hash, ...entry }) => entry,
    );
    writeEntries(this.options.path, entries);
  }
  private savePushToStart() {
    const entries = [...this.pushToStart.values()].map(
      ({
        retryAfter: _retry,
        failures: _failures,
        pendingStart: _pending,
        ptsLastPayloadHash: _ptsHash,
        ptsNotices: _ptsNotices,
        ptsLastNoticeId: _ptsLastNoticeId,
        ...entry
      }) => entry,
    );
    writeEntries(this.pushToStartPath, entries);
  }
  private schedule(delay = 5000) {
    if (this.stopped || (!this.registrations.size && !this.hasPendingPushToStart() && !this.hasActivePushToStartActivity())) return;
    const at = Date.now() + delay;
    if (this.timer && this.scheduledAt <= at) return;
    clearTimeout(this.timer);
    this.scheduledAt = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush().catch(() => this.options.log("[live-activity] update failed"));
    }, delay);
    this.timer.unref();
  }
  private reconcileWatches(sessions: SessionSummary[]) {
    const hasWatchers = this.registrations.size > 0 || this.pushToStart.size > 0;
    const wanted = new Set(hasWatchers ? sessions.filter((session) => !session.archived && (session.state === "running" || needsAttention(session))).map((session) => session.id) : []);
    for (const [id, subscriber] of this.watched) if (!wanted.has(id)) {
      this.options.hub.unsubscribe(id, subscriber);
      this.watched.delete(id);
    }
    for (const session of sessions) {
      if (!wanted.has(session.id) || this.watched.has(session.id)) continue;
      const subscriber: Subscriber = { event: () => {} };
      this.watched.set(session.id, subscriber);
      void this.options.hub.subscribe(session.id, session.lastSeq, subscriber).then(() => {
        if (this.stopped || this.watched.get(session.id) !== subscriber) this.options.hub.unsubscribe(session.id, subscriber);
      }).catch(() => { if (this.watched.get(session.id) === subscriber) this.watched.delete(session.id); });
    }
  }

  private reconcileAfterRetire(retired: Array<{ computerKey: string; deviceId?: string }>) {
    if (this.stopped || !retired.length || !this.pushToStart.size) return;
    const latestSessions = this.options.hub.listSessions({ limit: 200 }).sessions;
    const topAttention = pickHighestAttentionSession(latestSessions);
    if (!topAttention) return;
    const task = liveActivitySessionTask(topAttention);
    const requestKey = sessionRequestKey(topAttention);
    const now = Date.now();
    const eventType: WakeupEventType = task.phase === "waiting_for_approval"
      ? "approval"
      : task.phase === "waiting_for_input"
        ? "question"
        : "error";
    const wakeup = wakeupNoticeSchema.parse({
      machineId: this.options.machineId?.() || "local",
      sessionId: topAttention.id,
      eventType,
      createdAt: now,
    });
    let queued = false;
    for (const row of this.pushToStart.values()) {
      const affected = retired.some((item) => item.computerKey === row.computerKey && (!item.deviceId || item.deviceId === row.deviceId));
      if (!affected || row.expiresAt <= now) continue;
      if (this.hasForegroundFor(row.computerKey, row.deviceId, now)) continue;
      if (row.pendingStart) {
        queued = true;
        continue;
      }
      if (!this.canStartPushToStart(row, { requestKey, phase: task.phase }, now)) continue;
      row.pendingStart = {
        sessionId: topAttention.id,
        phase: task.phase,
        requestKey,
        wakeup,
        createdAt: now,
      };
      queued = true;
    }
    if (queued) this.schedule(0);
  }

  private buildDeliveryPayload(
    computerName: string,
    computerKey: string,
    sessions: SessionSummary[],
    terminals: TerminalInfo[],
    notices: LiveActivityNotice[] | undefined,
    lastNoticeId: string | undefined,
    locale?: TextLocale,
  ) {
    const payload = buildLiveActivitySnapshot(computerName, sessions, terminals, true, computerKey, {}, locale);
    const activeNotices = notices?.filter((notice) => {
      if (Date.now() - notice.createdAt >= 180_000) return false;
      // Discovery may reconcile removed or stale sessions before this relay starts.
      if (notice.task.kind === "session") {
        const session = sessions.find((session) => session.id === notice.task.id);
        return session && !session.archived && liveActivitySessionTask(session).phase === notice.task.phase;
      }
      const terminal = terminals.find((terminal) => terminal.id === notice.task.id);
      return terminal && liveActivityTerminalTask(terminal).phase === notice.task.phase;
    });
    // A notice is queued once for every device in Chinese; each device gets it in its own language.
    // Chinese devices get the queued text unchanged, as before.
    const notice = activeNotices?.[0] && locale && locale !== "zh"
      ? this.localizedNotice(activeNotices[0], sessions, terminals, locale)
      : activeNotices?.[0];
    const selected = notice?.task.kind === "session" ? sessions.find((session) => session.id === notice.task.id) : undefined;
    const buttons = selected ? liveActivityActions(selected, computerKey, locale) : { actions: [], hasMoreActions: false };
    const event: "update" | "end" = payload.active || (activeNotices?.length ?? 0) > 1 ? "update" : "end";
    const contentState = liveActivityContent(notice ? {
      ...payload, ...notice.task, ...buttons, noticeId: notice.id,
      deepLink: liveActivityDetailLink(computerKey, notice.task.kind, notice.task.id),
      tasks: [notice.task, ...(payload.tasks ?? []).filter((task) => task.id !== notice.task.id || task.kind !== notice.task.kind)],
    } : payload.active ? { ...payload, noticeId: lastNoticeId }
      : { ...payload, phase: "completed", title: pickText(locale, WIRE_TEXT.endedTitle), subtitle: pickText(locale, WIRE_TEXT.endedSubtitle), noticeId: lastNoticeId });
    const payloadHash = createHash("sha256")
      .update(JSON.stringify({ event, contentState, hasNotice: Boolean(notice), noticeId: notice?.id ?? null }))
      .digest("hex");
    return { activeNotices, notice, event, contentState, payloadHash };
  }

  private localizedNotice(notice: LiveActivityNotice, sessions: SessionSummary[], terminals: TerminalInfo[], locale: TextLocale): LiveActivityNotice {
    const session = notice.task.kind === "session" ? sessions.find((item) => item.id === notice.task.id) : undefined;
    const terminal = notice.task.kind === "terminal" ? terminals.find((item) => item.id === notice.task.id) : undefined;
    const task = session ? liveActivitySessionTask(session, true, locale) : terminal ? liveActivityTerminalTask(terminal, true, locale) : undefined;
    if (!task || task.phase !== notice.task.phase) return notice;
    return { ...notice, task: { ...task, title: task.title.slice(0, 160), subtitle: task.subtitle.slice(0, 360), project: task.project.slice(0, 160) } };
  }

  async flush() {
    if (this.stopped) return;
    if (this.flushing) { this.schedule(); return; }
    this.flushing = true;
    try {
      const now = Date.now();
      for (const [id, row] of this.registrations) if (row.expiresAt <= now) {
        this.registrations.delete(id);
        this.options.log(`[live-activity] authorization expired ${id}`);
      }
      let pushToStartChanged = false;
      let followUpImmediate = false;
      for (const [key, row] of this.pushToStart) {
        if (row.expiresAt <= now) {
          this.pushToStart.delete(key);
          pushToStartChanged = true;
          this.options.log(`[live-activity] push-to-start authorization expired ${key}`);
        } else if (this.advancePushToStartState(row, now)) {
          pushToStartChanged = true;
        }
      }
      const sessions = this.options.hub.listSessions({ limit: 200 }).sessions;
      this.reconcileWatches(sessions);
      const terminals = this.options.terminals.list();
      const computerName = this.resolveComputerName();
      const retired: Array<{ computerKey: string; deviceId?: string }> = [];

      // Phase 1a: run foreground activity updates/ends BEFORE evaluating push-to-start requests so an
      // in-flight `end` (marked state="ending") can retire and immediately reconcile new attention.
      const sends = [...this.registrations.values()].filter((row) => (row.retryAfter ?? 0) <= Date.now()).map(async (row) => {
        const built = this.buildDeliveryPayload(computerName, row.computerKey, sessions, terminals, row.notices, row.lastNoticeId, row.locale);
        row.notices = built.activeNotices;
        const { notice, event, contentState, payloadHash } = built;
        if (event === "update" && !notice && row.lastPayloadHash === payloadHash) {
          row.state = "active";
          return;
        }
        row.state = event === "end" ? "ending" : "active";
        row.sequence = Math.max(Date.now(), row.sequence + 1);
        try {
          const response = await this.request()(`${this.serviceUrl}/v1/activities/${row.activityId}/events`, {
            method: "POST", headers: { Authorization: `Bearer ${row.grant}`, "content-type": "application/json" },
            body: JSON.stringify({ sequence: row.sequence, event, contentState, notice: notice ?? null, ...alertLocale(row.locale) }),
            signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(15_000)]), redirect: "error",
          });
          if (this.registrations.get(row.activityId) !== row || this.stopped) return;
          // A rejected payload or a proxy's 400 is not a revoked ActivityKit
          // token. Keep the grant so the next snapshot can recover unattended.
          if (response.status === 410 || (response.ok && event === "end")) {
            this.registrations.delete(row.activityId);
            this.resetPushToStartState(row.computerKey, row.deviceId, { clearPending: false });
            retired.push({ computerKey: row.computerKey, deviceId: row.deviceId });
            this.options.log(`[live-activity] retired ${row.activityId}: ${response.status === 410 ? "registration expired" : "completed"}`);
          } else if (response.ok) {
            row.state = "active";
            row.failures = 0; row.retryAfter = 0;
            row.lastPayloadHash = payloadHash;
            if (notice) {
              row.notices = row.notices?.filter((item) => item.id !== notice.id);
              row.lastNoticeId = notice.id;
            }
          } else if (response.status === 429) {
            const retryAfterSec = Number(response.headers?.get?.("retry-after"));
            const retryDelayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
              ? Math.min(15_000, Math.ceil(retryAfterSec * 1000) + 150)
              : 1500;
            row.retryAfter = Date.now() + retryDelayMs;
            this.options.log(`[live-activity] coalesced HTTP 429 for ${row.activityId}; retrying in ${retryDelayMs}ms`);
            this.schedule(retryDelayMs);
          } else {
            this.options.log(`[live-activity] delivery HTTP ${response.status} for ${row.activityId}; retaining registration`);
            throw new Error("delivery unavailable");
          }
        } catch {
          if (this.registrations.get(row.activityId) !== row || this.stopped) return;
          row.failures = Math.min((row.failures ?? 0) + 1, 5);
          row.retryAfter = Date.now() + Math.min(60_000, 5000 * 2 ** (row.failures - 1));
          this.schedule();
        }
      });

      // Phase 1b: forward state transitions (especially desktop-answered questions and turn ends)
      // to push-to-start activities whose update tokens were bound directly by iOS in background.
      const ptsEventSends = [...this.pushToStart.entries()]
        .filter(([, row]) =>
          this.isPushToStartActivityAlive(row, now) &&
          !row.pendingStart &&
          (row.retryAfter ?? 0) <= now,
        )
        .map(async ([key, row]) => {
          const built = this.buildDeliveryPayload(computerName, row.computerKey, sessions, terminals, row.ptsNotices, row.ptsLastNoticeId, row.locale);
          row.ptsNotices = built.activeNotices;
          const { notice, event, contentState, payloadHash } = built;
          // Before the push service confirms an iOS activity token is bound, only forward
          // attention-clearing / completion transitions or explicit suppressed-start notices so
          // unanswered prompts clear immediately without spamming unbound cooldown cards.
          if (!row.ptsActivityBound && !notice && event === "update" && isUrgentPhase(contentState.phase)) return;
          if (event === "update" && !notice && row.ptsLastPayloadHash === payloadHash) return;
          row.sequence = Math.max(Date.now(), row.sequence + 1);
          pushToStartChanged = true;
          try {
            const response = await this.request()(`${this.serviceUrl}/v1/push-to-start/${encodeURIComponent(row.deviceId)}/events`, {
              method: "POST",
              headers: { Authorization: `Bearer ${row.grant}`, "content-type": "application/json" },
              body: JSON.stringify({
                computerKey: row.computerKey,
                sequence: row.sequence,
                event,
                contentState,
                notice: notice ?? null,
                ...alertLocale(row.locale),
              }),
              signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(15_000)]),
              redirect: "error",
            });
            if (this.pushToStart.get(key) !== row || this.stopped) return;
            if (response.status === 410) {
              this.pushToStart.delete(key);
              this.options.log(`[live-activity] retired push-to-start ${key}: registration expired`);
            } else if (response.status === 404) {
              // Older push service without /v1/push-to-start/:deviceId/events support.
              this.clearPushToStartActivity(row);
            } else if (response.status === 409) {
              row.failures = 0;
              row.retryAfter = 0;
            } else if (response.ok) {
              const resBody = await response.json().catch(() => ({})) as {
                delivered?: boolean;
                queued?: boolean;
                idle?: boolean;
                ended?: boolean;
              };
              row.failures = 0;
              row.retryAfter = 0;
              row.ptsLastPayloadHash = payloadHash;
              if (notice) {
                row.ptsNotices = row.ptsNotices?.filter((item) => item.id !== notice.id);
                row.ptsLastNoticeId = notice.id;
              }
              if (resBody.delivered) {
                row.ptsActivityBound = true;
                row.ptsState = "idle";
                row.orphanStrikes = 0;
                row.subscribeDeadlineAt = undefined;
                row.backoffUntil = undefined;
                if (event === "end" || resBody.ended) {
                  this.clearPushToStartActivity(row);
                  row.lastStartRequestKey = undefined;
                  row.lastStartPhase = undefined;
                  retired.push({ computerKey: row.computerKey, deviceId: row.deviceId });
                  this.options.log(`[live-activity] retired push-to-start activity ${key}: completed`);
                }
              } else if (resBody.idle) {
                this.clearPushToStartActivity(row);
                row.ptsState = "idle";
                row.orphanStrikes = 0;
                row.subscribeDeadlineAt = undefined;
                row.backoffUntil = undefined;
                row.lastStartRequestKey = undefined;
                row.lastStartPhase = undefined;
                retired.push({ computerKey: row.computerKey, deviceId: row.deviceId });
              } else if (resBody.queued && event === "end") {
                // Push service buffered `end` until iOS binds the token; stop repeating `end`.
                this.clearPushToStartActivity(row);
              }
            } else if (response.status === 429) {
              const retryAfterSec = Number(response.headers?.get?.("retry-after"));
              const retryDelayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? Math.min(15_000, Math.ceil(retryAfterSec * 1000) + 150)
                : 1500;
              row.retryAfter = Date.now() + retryDelayMs;
              this.options.log(`[live-activity] coalesced HTTP 429 for push-to-start ${key}; retrying in ${retryDelayMs}ms`);
              this.schedule(retryDelayMs);
            } else {
              this.options.log(`[live-activity] push-to-start event HTTP ${response.status} for ${key}; retaining registration`);
              throw new Error("push-to-start event unavailable");
            }
          } catch {
            if (this.pushToStart.get(key) !== row || this.stopped) return;
            row.failures = Math.min((row.failures ?? 0) + 1, 5);
            row.retryAfter = Date.now() + Math.min(60_000, 5000 * 2 ** (row.failures - 1));
            this.schedule();
          }
        });

      if (this.registrations.size || existsSync(this.options.path)) this.save();
      if (pushToStartChanged) this.savePushToStart();
      await Promise.allSettled([...sends, ...ptsEventSends]);

      // Phase 2: post-retire reconciliation — if any activity ended (2xx or 410) while urgent
      // work exists, immediately enqueue push-to-start so no waiting/failed session is stranded.
      if (!this.stopped && retired.length > 0) {
        this.reconcileAfterRetire(retired);
      }

      // Phase 3: dispatch pending push-to-start requests after updates/ends have settled.
      const startSends = [...this.pushToStart.entries()]
        .filter(([, row]) => Boolean(row.pendingStart) && (row.retryAfter ?? 0) <= Date.now())
        .map(async ([key, row]) => {
          const pending = row.pendingStart;
          if (!pending) return;
          const sendNow = Date.now();
          if (
            this.hasForegroundFor(row.computerKey, row.deviceId, sendNow) ||
            !this.canStartPushToStart(row, { requestKey: pending.requestKey, phase: pending.phase }, sendNow)
          ) {
            row.pendingStart = undefined;
            return;
          }
          const startBaselineHash = this.buildDeliveryPayload(computerName, row.computerKey, sessions, terminals, undefined, undefined, row.locale).payloadHash;
          const wakeup: WakeupNotice = pending.wakeup ?? {
            machineId: this.options.machineId?.() || "local",
            sessionId: pending.sessionId,
            eventType: pending.phase === "waiting_for_approval"
              ? "approval"
              : pending.phase === "waiting_for_input"
                ? "question"
                : pending.phase === "failed"
                  ? "error"
                  : "completed",
            createdAt: pending.createdAt,
          };
          row.sequence = Math.max(Date.now(), row.sequence + 1);
          pushToStartChanged = true;
          try {
            const response = await this.request()(`${this.serviceUrl}/v1/activities/start`, {
              method: "POST",
              headers: { Authorization: `Bearer ${row.grant}`, "content-type": "application/json" },
              body: JSON.stringify({
                sequence: row.sequence,
                deviceId: row.deviceId,
                platform: row.platform,
                pushToStartToken: row.pushToStartToken,
                computerKey: row.computerKey,
                computerName,
                phase: pending.phase,
                // The push service writes the card's first words itself, in Chinese; a device in
                // another language gets the same words in its own. Generic phase text only, never content.
                ...this.startText(pending.phase, row.locale),
                wakeup,
              }),
              signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(15_000)]),
              redirect: "error",
            });
            if (this.pushToStart.get(key) !== row || this.stopped) return;
            if (response.status === 410) {
              this.pushToStart.delete(key);
              this.options.log(`[live-activity] retired push-to-start ${key}: registration expired`);
            } else if (response.ok) {
              const startBody = await response.json().catch(() => ({})) as { suppressed?: string };
              const sentAt = Date.now();
              row.failures = 0;
              row.retryAfter = 0;
              row.lastPushToStartAt = sentAt;
              row.lastAttemptAt = sentAt;
              row.ptsState = "starting_pending_subscribe";
              row.subscribeDeadlineAt = sentAt + this.subscribePendingMs;
              row.backoffUntil = undefined;
              row.lastStartRequestKey = pending.requestKey;
              row.lastStartPhase = pending.phase;
              if (row.pendingStart === pending) row.pendingStart = undefined;
              if (startBody.suppressed !== "non_urgent_status") {
                row.ptsActivityActive = true;
                row.ptsActivityStartedAt = startBody.suppressed && row.ptsActivityStartedAt ? row.ptsActivityStartedAt : sentAt;
                if (startBody.suppressed === "active_activity_exists" || startBody.suppressed === "cooldown") {
                  // An existing card is already on the device and did not receive an APNs start alert:
                  // enqueue a notice for the urgent request so the follow-up update expands the Dynamic
                  // Island at priority 10 with aps.alert and brings the waiting task to the front.
                  if (startBody.suppressed === "active_activity_exists") row.ptsActivityBound = true;
                  const latestSessions = this.options.hub.listSessions({ limit: 200 }).sessions;
                  const currentSession = latestSessions.find((session) => session.id === pending.sessionId && !session.archived);
                  if (currentSession) {
                    const currentTask = liveActivitySessionTask(currentSession);
                    const stillUrgent = needsAttention(currentSession) || currentSession.state === "error";
                    if (stillUrgent && currentTask.phase === pending.phase) {
                      this.enqueuePushToStartNotice(row, currentTask, pending.requestKey || String(currentSession.updatedAt), sentAt);
                    }
                  }
                  row.ptsLastPayloadHash = undefined;
                  followUpImmediate = true;
                } else {
                  row.ptsLastPayloadHash = startBaselineHash;
                  // If the user already answered on desktop while /start was in flight, flush the clear right away.
                  const latestSessions = this.options.hub.listSessions({ limit: 200 }).sessions;
                  const latestTerminals = this.options.terminals.list();
                  const latestHash = this.buildDeliveryPayload(
                    computerName,
                    row.computerKey,
                    latestSessions,
                    latestTerminals,
                    undefined,
                    undefined,
                    row.locale,
                  ).payloadHash;
                  if (latestHash !== startBaselineHash) followUpImmediate = true;
                }
              }
            } else {
              this.options.log(`[live-activity] push-to-start HTTP ${response.status} for ${key}; retaining registration`);
              throw new Error("push-to-start delivery unavailable");
            }
          } catch {
            if (this.pushToStart.get(key) !== row || this.stopped) return;
            row.failures = Math.min((row.failures ?? 0) + 1, 5);
            row.retryAfter = Date.now() + Math.min(60_000, 5000 * 2 ** (row.failures - 1));
            this.schedule();
          }
        });

      await Promise.allSettled(startSends);
      if (!this.stopped) {
        if (this.registrations.size || existsSync(this.options.path)) this.save();
        if (pushToStartChanged) this.savePushToStart();
        if (!this.registrations.size && !this.pushToStart.size) this.reconcileWatches([]);
        if (followUpImmediate) this.schedule(0);
        else if (
          [...this.registrations.values()].some((row) => row.notices?.length) ||
          [...this.pushToStart.values()].some((row) => row.ptsNotices?.length)
        ) {
          this.schedule(1000);
        } else if (
          [...this.registrations.values()].some((row) => row.retryAfter) ||
          [...this.pushToStart.values()].some((row) => row.retryAfter && (row.pendingStart || row.ptsActivityActive))
        ) {
          this.schedule();
        }
      }
    } finally { this.flushing = false; }
  }

  stop() {
    this.stopped = true;
    this.abort.abort();
    clearTimeout(this.timer);
    clearInterval(this.heartbeat);
    for (const stop of this.stopListeners) stop();
    for (const [id, subscriber] of this.watched) this.options.hub.unsubscribe(id, subscriber);
    this.watched.clear();
  }
}
