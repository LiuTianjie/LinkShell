import {
  RpcError,
  questionReplies,
  questionAnswerError,
  updateAsyncQuestions,
  type AsyncQuestion,
  type GoalChange,
  type BackgroundTask,
  sessionIdFor,
  type AgentAuth,
  type AgentInfo,
  type ContentBlock,
  type SessionEvent,
  type SessionSummary,
  type SessionUpdate,
  type SubagentInfo,
  type QuestionAnswer,
  type GitInfo,
  type ProjectSummary,
  type WorktreeEntry,
  type AcpAgentSettings,
  type AcpRemoteAgent,
  type PendingPermissionSummary,
  type EditorRequest,
  type SideChat,
  type MethodResult,
} from "@linkshell/wire";
import type { AcpSettingsStore } from "./acp-settings.js";
import type {
  AgentDriver,
  DesktopController,
  DesktopLaunchContext,
  DiscoveredSession,
  DriverHost,
  LaunchSpec,
} from "./drivers/types.js";
import { inOrder } from "./drivers/acp/driver.js";
import { canForkNatively } from "./drivers/behavior.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { PAGE, worktreeOf, type HostStore, type SessionPatch, type WorktreeRecord } from "./store.js";
import { createWorktree, gitInfo, gitProjectMeta, probeWorktreeState, removeWorktree, type CreatedWorktree } from "./worktrees.js";
import { conversationDigest, copied, isConversation } from "./carry.js";
import { slimEvent } from "./slim.js";
import { ComputerPreviews } from "./computer-preview.js";
import { MacPreviewCapture } from "./computer-preview-capture.js";
import { SideChats } from "./side.js";
import { DiscoveryWatcher } from "./discovery-watch.js";
import {
  APP_ARCHIVE,
  CARRY,
  CATCH_UP,
  CREATE_DEDUP_LIMIT,
  CREATE_DEDUP_TTL_MS,
  DEFERRED_COMPACT_MS,
  FORKED_FROM,
  IDLE_DETACH_MS,
  LOCAL_ARCHIVE,
  PREVIEW_LENGTH,
  RENAMED,
  toQueuedSummary,
  TITLE_LENGTH,
  applyLiveSummaryDecorations,
  buildSubagentsList,
  collectTaskOutput,
  compact,
  computeStandingBefore,
  computeSummaryPatch,
  isActivity,
  isWorkflowActive,
  mergedArchive,
  promptLabel,
  subagentRunning,
  textOf,
  trackSubagentUpdate,
  worktreeLossMessage,
  worktreeUnknownMessage,
  type LiveSession,
  type Subscriber,
} from "./hub-helpers.js";

const DEFAULT_DRIVER_WARM_TIMEOUT_MS = 25_000;
const DEFAULT_DRIVER_DISCOVERY_TIMEOUT_MS = 20_000;
const DISCOVERY_RETRY_BASE_MS = 30_000;
const DISCOVERY_RETRY_MAX_MS = 5 * 60_000;

function envTimeoutMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

function withBulkheadTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export { mergedArchive, type Subscriber };

/**
 * The host's source of truth for sessions. Drivers push native events in;
 * the hub logs them with a per-session seq, keeps summaries current and fans
 * events out to subscribed clients.
 */
/** Agents LinkShell drove until their makers shut them down. Their sessions stay listed and readable from the host's own log. */
const RETIRED_AGENTS: Record<string, string> = { iflow: "iFlow" };

export class SessionHub {
  private readonly drivers = new Map<string, AgentDriver>();
  private readonly live = new Map<string, LiveSession>();
  private readonly summaryListeners = new Set<(summary: SessionSummary) => void>();
  private readonly removedListeners = new Set<(sessionId: string) => void>();
  private readonly interactionListeners = new Set<(agent: string, request: PendingPermissionSummary | { requestId: string; resolved: true }) => void>();
  private readonly agentListeners = new Set<(agent: AgentInfo) => void>();
  private readonly sideListeners = new Set<(sessionId: string, side: SideChat, closed?: boolean) => void>();
  private readonly workListeners = new Set<() => void>();
  private readonly sides: SideChats;
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly compactionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pacingCancels = new Map<Subscriber, () => void>();
  private readonly createsInFlight = new Map<string, Promise<SessionSummary>>();
  private readonly recentCreates = new Map<string, { sessionId: string; promptDone: boolean; expiresAt: number }>();
  private readonly promptsInFlight = new Map<string, Promise<"started" | "steered" | "queued">>();
  private readonly permissionsInFlight = new Map<string, Promise<void>>();
  private readonly claimedPermissions = new Set<string>();
  private readonly activeGoals = new Set<string>();
  /** Sessions with durable `queued_messages` rows in SQLite that don't need to pin a LiveSession while idle. */
  private readonly persistedQueueIds = new Set<string>();
  /**
   * Time window of an idle read-only `driver.attach()` per session. If an agent's own
   * `session/load` or `thread/resume` touched its metadata timestamp during that exact
   * window without starting any turn, discovery ignores that bump so clicking never reorders.
   */
  private readonly attachIdleWindows = new Map<string, { start: number; end: number }>();
  private readonly auth = new Map<string, { value: AgentAuth; checkedAt: number }>();
  /** Terminals (`linkshell <agent>`) currently driving handoff sessions. */
  private readonly desktops = new Map<string, DesktopController>();
  private discoveryTimer?: ReturnType<typeof setInterval>;
  private readonly discoveryWatch = new DiscoveryWatcher();
  /** Per agent whose discovery fails: said once per message, and tried less often (see discoveryFailed). */
  private readonly discoveryFailures = new Map<string, { message: string; count: number; nextAt: number }>();
  private readonly projectGit = new Map<string, { at: number; meta: Promise<{ root?: string; branch?: string }> }>();
  private worktreeCache?: WorktreeRecord[];
  private authRefreshing?: Promise<void>;
  private installationsRefreshing?: Promise<void>;
  private lastInstallationRefreshAt = 0;
  private readonly knownInstalled = new Set<string>();
  readonly previews: ComputerPreviews;

  readonly driverHost: DriverHost = {
    authChanged: (agent) => {
      const driver = this.drivers.get(agent); if (!driver) return;
      void this.refreshAuth(driver).then(() => this.emitAgentChanged(agent)).catch(() => {});
    },
    statusChanged: (agent) => this.handleDriverStatusChanged(agent),
    agentSettings: (agent) => this.acpServices!.settings.settings(agent),
    loginTerminal: async (agent, launch) => {
      if (!this.acpServices) throw RpcError.app("not_supported", "终端登录不可用");
      return this.acpServices.loginTerminal(agent, launch);
    },
    interaction: (agent, request) => { for (const listener of this.interactionListeners) listener(agent, request); },
    notice: (agent, nativeId, notice) => {
      const live = this.live.get(sessionIdFor(agent, nativeId));
      if (!live || live.importing) return;
      for (const subscriber of live.subscribers) subscriber.notice?.(notice);
    },
    tasks: (agent, nativeId) => {
      const id = sessionIdFor(agent, nativeId);
      return this.store.getSession(id) ? this.tasks(id) : [];
    },
    openToolCalls: (agent, nativeId) => {
      const id = sessionIdFor(agent, nativeId);
      return this.store.getSession(id) ? this.store.openToolCalls(id) : [];
    },
    itemLogged: (agent, nativeId, itemId) => this.store.isItemLogged(sessionIdFor(agent, nativeId), itemId),
    preview: (agent, nativeId, frame) => {
      // Preview is optional: storage or capture failures must not break agent notifications.
      try { void this.previews.put(sessionIdFor(agent, nativeId), frame).catch(() => this.log("[computer-preview] update failed")); }
      catch { this.log("[computer-preview] update failed"); }
    },
    sessionSeen: (agent, session) => this.recordDiscovered(agent, session),
    update: (agent, nativeId, update, itemId, ts) => this.ingest(sessionIdFor(agent, nativeId), update, itemId, ts),
    follow: (agent, nativeId) => {
      const sessionId = sessionIdFor(agent, nativeId);
      if (!this.store.getSession(sessionId)) return Promise.reject(new Error(`unknown session ${sessionId}`));
      return this.ensureAttached(sessionId);
    },
    detached: (agent, nativeId) => {
      const sessionId = sessionIdFor(agent, nativeId);
      const live = this.live.get(sessionId);
      if (!live) return;
      live.attached = false;
      live.driverAttached = false;
      live.driverDetached = true;
      if (live.subscribers.size === 0) this.detachWhenIdle(sessionId);
    },
    queue: (agent, nativeId, items) => {
      const sessionId = sessionIdFor(agent, nativeId);
      const stored = this.store.getSession(sessionId);
      if (!stored) return;
      this.liveFor(sessionId).queue = items.length ? items : undefined;
      this.emitSummary(stored);
    },
    releaseClientMessage: (agent, nativeId, clientMessageId) => {
      this.store.releaseClientMessage(sessionIdFor(agent, nativeId), clientMessageId);
    },
    removed: (agent, nativeId) => this.forget(sessionIdFor(agent, nativeId)),
    // History imported or a turn run here; a status line the host wrote itself doesn't count.
    sessionLogged: (agent, nativeId) => {
      const sessionId = sessionIdFor(agent, nativeId);
      return this.store.getDriverState(sessionId, "imported") === "1" || this.store.hasLoggedItems(sessionId) || this.store.hasTurnEvents(sessionId);
    },
    nativeRecordsChanged: (agent, nativeIds) => {
      for (const nativeId of nativeIds) {
        const stored = this.store.getSession(sessionIdFor(agent, nativeId));
        if (!stored) continue;
        const merged = this.reconcileAppArchive(stored);
        this.emitSummary(merged);
        if (merged.archived !== stored.archived) this.announceRelated(merged.id);
      }
    },
    desktop: (agent, nativeId) => this.desktops.get(sessionIdFor(agent, nativeId)),
    sessionDriver: (agent, nativeId) => this.store.getSession(sessionIdFor(agent, nativeId))?.driver,
    state: (agent, nativeId) => {
      const sessionId = sessionIdFor(agent, nativeId);
      return {
        get: (key) => this.store.getDriverState(sessionId, key),
        set: (key, value) => this.store.setDriverState(sessionId, key, value),
      };
    },
    agentState: (agent) => ({
      get: (key) => this.store.getAgentState(agent, key),
      set: (key, value) => this.store.setAgentState(agent, key, value),
    }),
    log: (message) => this.log(message),
  };

  constructor(
    private readonly store: HostStore,
    drivers: AgentDriver[],
    private readonly log: (message: string) => void = () => {},
    /** Where the host keeps its own files: worktrees go under it. */
    private readonly home: string = join(homedir(), ".linkshell"),
    private readonly acpServices?: { settings: AcpSettingsStore; createDriver(agent: AcpRemoteAgent): AgentDriver; loginTerminal(agent: string, launch: LaunchSpec): Promise<{ terminalId: string; exited: Promise<number | null> }> },
  ) {
    if (!acpServices) this.driverHost.agentSettings = undefined;
    const capture = process.platform === "darwin" ? new MacPreviewCapture(log) : undefined;
    this.previews = new ComputerPreviews({
      load: (id) => store.getDriverState(id, "computer-preview"),
      save: (id, value) => store.setDriverState(id, "computer-preview", value),
      exists: (id) => !!store.getSession(id),
      log,
      capture: capture ? (target, frame, failed) => capture.capture(target, frame, failed) : undefined,
    });
    for (const driver of drivers) this.drivers.set(driver.id, driver);
    this.sides = new SideChats((sessionId, side, closed) => {
      for (const listener of this.sideListeners) listener(sessionId, side, closed);
    }, log);
    for (const id of store.activeGoalSessionIds()) this.activeGoals.add(id);
  }

  private readonly warming = new Map<string, Promise<void>>();
  private discoveryTimeoutMs = DEFAULT_DRIVER_DISCOVERY_TIMEOUT_MS;
  private stopping = false;

  /** A request for Codex must not wait for a different, possibly offline agent. */
  waitForAgent(params: { agent?: unknown; sessionId?: unknown }): Promise<void> | undefined {
    if (!this.warming.size) return;
    const agent = typeof params.agent === "string" ? params.agent
      : typeof params.sessionId === "string" ? this.store.getSession(params.sessionId)?.agent : undefined;
    return agent ? this.warming.get(agent) : undefined;
  }

  async start(options: { discoveryIntervalMs?: number; background?: boolean; warmTimeoutMs?: number; discoveryTimeoutMs?: number } = {}): Promise<void> {
    for (const session of this.store.errorSessions()) {
      const state = this.store.historyFailureRecoveryState(session.id);
      if (state && state !== session.state) this.commit(session.id, { sessionUpdate: "ls_status", state });
    }
    for (const id of this.store.resetLiveSessions()) this.pendingQuestions.delete(id);
    const recovered = this.store.recoverQueuesOnStartup();
    for (const sessionId of recovered.queued.keys()) {
      // Keep recovered queued messages in SQLite until the session is touched instead of
      // pinning LiveSession memory for every idle session across Host restarts.
      this.persistedQueueIds.add(sessionId);
    }
    for (const row of recovered.indeterminate) {
      const preview = compact(textOf(row.content), 80);
      this.store.appendEvent(
        row.sessionId,
        {
          sessionUpdate: "ls_notice",
          level: "warning",
          title: "排队消息在主机重启时正在发送，状态未知",
          detail: preview ? `「${preview}」未自动重发，请确认后手动重试。` : "该消息未自动重发，请确认后手动重试。",
        },
        Date.now(),
        false,
      );
    }
    const warmTimeoutMs = options.warmTimeoutMs ?? envTimeoutMs("LINKSHELL_DRIVER_WARM_TIMEOUT_MS", DEFAULT_DRIVER_WARM_TIMEOUT_MS);
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? envTimeoutMs("LINKSHELL_DRIVER_DISCOVERY_TIMEOUT_MS", DEFAULT_DRIVER_DISCOVERY_TIMEOUT_MS);
    for (const driver of this.drivers.values()) {
      this.mistakenRemovalsBefore(driver);
      const work = (async () => {
        const status = await driver.start(this.driverHost);
        if (this.stopping || !status.installed) return;
        this.knownInstalled.add(driver.id);
        await this.refreshAuth(driver);
        if (this.stopping || status.problem) return;
        const sessions = await driver.listSessions(100);
        if (this.stopping) return;
        for (const session of sessions) this.recordDiscovered(driver.id, session);
        await this.refreshArchives(driver);
      })();
      // Prevent unhandled rejection if a hung driver eventually rejects after its bulkhead timer fires.
      work.catch(() => {});
      const warm = withBulkheadTimeout(work, warmTimeoutMs, `${driver.id} warm-up`)
        .catch((error: unknown) => {
          if (!this.stopping) this.log(`[hub] ${driver.id} failed to start: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          if (this.warming.get(driver.id) === warm) this.warming.delete(driver.id);
          if (this.stopping) return;
          const info = this.agents().find((entry) => entry.id === driver.id);
          if (info) for (const listener of this.agentListeners) listener(info);
        });
      this.warming.set(driver.id, warm);
    }
    // Sessions also start outside LinkShell (a plain `claude`, the Codex app…).
    const interval = options.discoveryIntervalMs ?? 30_000;
    if (interval > 0) {
      this.discoveryTimer = setInterval(() => void this.refreshDiscovery(50, this.discoveryTimeoutMs, true), interval);
      this.discoveryTimer.unref?.();
    }
    if (!options.background) await Promise.all(this.warming.values());
  }

  private readonly discovering = new Map<string, Promise<void>>();

  /**
   * Re-lists recent sessions from every running agent. `periodic`: the timer's
   * pass, which skips an agent whose watched records haven't changed and
   * nothing of which was in a turn (DiscoveryWatcher), and one whose last
   * listings failed until its retry is due.
   */
  async refreshDiscovery(limit = 50, timeoutMs = this.discoveryTimeoutMs, periodic = false): Promise<void> {
    void this.refreshInstallationsIfStale(60_000);
    await Promise.all(
      [...this.drivers.values()].map(async (driver) => {
        if (this.stopping || this.warming.has(driver.id)) return;
        const status = driver.status();
        if (!status.installed || status.problem) return;
        const existing = this.discovering.get(driver.id);
        if (existing) return existing;
        if (periodic && Date.now() < (this.discoveryFailures.get(driver.id)?.nextAt ?? 0)) return;
        if (periodic && !this.discoveryWatch.due(driver.id, driver.discoveryWatch?.())) return;
        this.discoveryWatch.started(driver.id);
        const work = (async () => {
          const sessions = await driver.listSessions(limit);
          if (this.stopping) return;
          for (const session of sessions) this.recordDiscovered(driver.id, session);
          await this.refreshArchives(driver);
          this.discoveryWatch.finished(driver.id, sessions.some((session) => session.state === "running" || session.state === "waiting"));
          this.discoveryWorks(driver.id);
        })();
        work.catch(() => {});
        const refresh = withBulkheadTimeout(work, timeoutMs, `${driver.id} discovery`).catch((error: unknown) => {
          this.discoveryWatch.finished(driver.id, undefined);
          if (!this.stopping) this.discoveryFailed(driver.id, error instanceof Error ? error.message : String(error));
        });
        this.discovering.set(driver.id, refresh);
        try { await refresh; } finally {
          if (this.discovering.get(driver.id) === refresh) this.discovering.delete(driver.id);
        }
      }),
    );
  }

  /**
   * A failing listing (an agent signed out: "Authentication required") fails
   * the same way on every tick. It is logged when its message changes, and
   * tried again after 30 s, 1, 2, 4 and then every 5 minutes, or at once when
   * the agent's login changes (refreshAuth).
   */
  private discoveryFailed(agent: string, message: string): void {
    const previous = this.discoveryFailures.get(agent);
    const count = (previous?.count ?? 0) + 1;
    const delayMs = Math.min(DISCOVERY_RETRY_MAX_MS, DISCOVERY_RETRY_BASE_MS * 2 ** Math.min(count - 1, 8));
    this.discoveryFailures.set(agent, { message, count, nextAt: Date.now() + delayMs });
    if (previous?.message !== message) this.log(`[hub] ${agent} discovery failed: ${message} (logged again only when this changes)`);
  }

  private discoveryWorks(agent: string): void {
    const failure = this.discoveryFailures.get(agent);
    if (!failure) return;
    this.discoveryFailures.delete(agent);
    this.log(`[hub] ${agent} discovery works again (failed ${failure.count} time${failure.count === 1 ? "" : "s"})`);
  }

  private async refreshArchives(driver: AgentDriver): Promise<void> {
    for (const nativeId of await driver.archivedSessions?.() ?? []) {
      const before = this.store.getSession(sessionIdFor(driver.id, nativeId));
      // Only reconcile sessions already known here; never import the entire native archive.
      if (!before || (before.archived && before.state === "idle")) continue;
      this.recordDiscovered(driver.id, {
        nativeId, cwd: before.cwd, createdAt: before.createdAt, updatedAt: before.updatedAt,
        archived: true, state: "idle", asyncQuestions: [],
      });
    }
    if (driver.nativeSessionAvailability) {
      for (const session of this.store.sessionsForAgent(driver.id)) this.reconcileNativeSession(driver, session);
    }
  }

  /**
   * The time this state first ran under a host that only hides a session whose
   * files it can't find. Removals from before it may be an earlier host's
   * mistake; every later one is the user's.
   */
  private mistakenRemovalsBefore(driver: AgentDriver): number | undefined {
    if (!driver.removalMistaken) return undefined;
    const saved = Number(this.store.getAgentState(driver.id, "mistaken-removals-before"));
    if (saved > 0) return saved;
    const now = Date.now();
    this.store.setAgentState(driver.id, "mistaken-removals-before", String(now));
    return now;
  }

  private recoverMistakenRemoval(driver: AgentDriver | undefined, id: string, session: DiscoveredSession): boolean {
    const before = driver && this.mistakenRemovalsBefore(driver);
    const removedAt = this.store.removedAt(id);
    if (!before || removedAt === undefined || removedAt >= before) return false;
    if (!driver.removalMistaken!(session.nativeId, session.cwd)) return false;
    this.store.restoreRemoved(id);
    this.log(`[hub] ${id} is listed again: an earlier version dropped it when the agent's session folder moved`);
    return true;
  }

  /**
   * Acts on what a driver reads from its agent's own records. Where an agent
   * keeps them changes between its versions, so "missing" only ever hides a
   * session: it comes back when the driver finds it again, and nothing of ours
   * is deleted.
   */
  private reconcileNativeSession(driver: AgentDriver, session: SessionSummary): void {
    const live = this.live.get(session.id);
    if (live?.turnActive || live?.held.length || this.persistedQueueIds.has(session.id) || this.desktops.has(session.id)) return;
    // Whether records can be trusted about a session in a turn is the driver's to say, so it is told.
    const active = session.state === "running" || session.state === "waiting";
    const availability = driver.nativeSessionAvailability?.(session.nativeId, session.cwd, active);
    if (availability === "missing") this.hideMissingSession(session);
    else if (availability === "available" && this.store.isNativeMissing(session.id)) {
      this.store.setNativeMissing(session.id, false);
      this.emitSummary(session);
      this.announceRelated(session.id);
    }
  }

  private hideMissingSession(session: SessionSummary): void {
    if (this.store.isNativeMissing(session.id)) return;
    this.store.setNativeMissing(session.id, true);
    this.commit(session.id, { sessionUpdate: "ls_status", state: "offline", turnActive: false });
    this.store.patchSession(session.id, { pendingPermissions: 0 });
    this.store.setDriverState(session.id, "asyncQuestions", "[]");
    this.pendingQuestions.delete(session.id);
    const driver = this.drivers.get(session.agent);
    driver?.watched?.(session.nativeId, false);
    this.live.delete(session.id);
    this.emitRemoved(session.id);
    this.announceRelated(session.id);
    void driver?.detach(session.nativeId).catch((error: unknown) => this.log(`[hub] detach missing ${session.id}: ${String(error)}`));
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.discoveryWatch.close();
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    for (const timer of this.compactionTimers.values()) clearTimeout(timer);
    this.compactionTimers.clear();
    this.createsInFlight.clear();
    this.recentCreates.clear();
    this.promptsInFlight.clear();
    this.permissionsInFlight.clear();
    this.claimedPermissions.clear();
    await this.sides.stop((sessionId) => this.sideTarget(sessionId));
    const warming = [...this.warming];
    await Promise.allSettled([...this.drivers.values()].map((driver) => driver.stop()));
    // A driver already inside start() can finish spawning after the first stop. Drain it briefly
    // before releasing its registry/DB, and stop that driver once more if necessary, without
    // letting a slow 30s warm-up block host restart/shutdown.
    await Promise.allSettled(
      warming.map(async ([id, ready]) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settled = await Promise.race([
          ready.then(() => true, () => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), 2_000);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (settled) await this.drivers.get(id)?.stop();
      }),
    );
    await this.previews.stop();
  }

  onWorkChange(listener: () => void): () => void {
    this.workListeners.add(listener);
    return () => {
      this.workListeners.delete(listener);
    };
  }

  /** Whether any non-archived session is running/waiting or holds an active `/goal`. */
  activeWorkDemand(): { sessionActive: boolean; goalActive: boolean } {
    let sessionActive = false;
    for (const [id, live] of this.live) {
      const stored = this.store.getSession(id);
      if (stored?.archived) continue;
      if (
        live.turnActive ||
        live.permissions.size > 0 ||
        [...(live.tasks?.values() ?? [])].some((task) => task.state === "running") ||
        [...(live.subagents?.values() ?? [])].some((state) => subagentRunning(state))
      ) {
        sessionActive = true;
        break;
      }
    }
    if (!sessionActive) {
      sessionActive = this.store.hasBusySession();
    }
    let goalActive = false;
    for (const id of this.activeGoals) {
      const stored = this.store.getSession(id);
      if (stored && !stored.archived) {
        goalActive = true;
        break;
      }
    }
    return { sessionActive, goalActive };
  }

  /** Sessions attached right now (a client or a driver may be reading their log). */
  liveSessionIds(): Set<string> {
    return new Set(this.live.keys());
  }

  /** Flushes deferred post-turn chunk compaction for sessions without active subscribers. */
  compactIdleSessions(): number {
    let deleted = 0;
    for (const [sessionId, live] of this.live) {
      if (live.pendingCompaction && live.subscribers.size === 0 && !live.turnActive) {
        deleted += this.compactSessionChunks(sessionId);
      }
    }
    return deleted;
  }

  private compactSessionChunks(sessionId: string): number {
    clearTimeout(this.compactionTimers.get(sessionId));
    this.compactionTimers.delete(sessionId);
    const live = this.live.get(sessionId);
    if (live) live.pendingCompaction = false;
    try {
      return this.store.compactTurnChunks(sessionId).removedRows;
    } catch (error) {
      this.log(`[hub] chunk compaction failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    }
  }

  private scheduleDeferredCompaction(sessionId: string, delay = DEFERRED_COMPACT_MS): void {
    clearTimeout(this.compactionTimers.get(sessionId));
    const timer = setTimeout(() => {
      this.compactionTimers.delete(sessionId);
      const live = this.live.get(sessionId);
      if (!live?.pendingCompaction || live.subscribers.size > 0 || live.turnActive) return;
      this.compactSessionChunks(sessionId);
    }, delay);
    timer.unref?.();
    this.compactionTimers.set(sessionId, timer);
  }

  private emitWorkChanged(): void {
    for (const listener of this.workListeners) {
      try {
        listener();
      } catch (error) {
        this.log(`[hub] work listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // ── side conversations ────────────────────────────────────────────

  onSide(listener: (sessionId: string, side: SideChat, closed?: boolean) => void): () => void {
    this.sideListeners.add(listener);
    return () => this.sideListeners.delete(listener);
  }

  side(sessionId: string, sideId: string | undefined, text: string): SideChat {
    const summary = this.getSession(sessionId);
    return this.sides.ask(sessionId, { driver: this.requireDriver(summary.agent), nativeId: summary.nativeId, cwd: summary.cwd }, sideId, text);
  }

  listSides(sessionId: string): SideChat[] {
    this.getSession(sessionId);
    return this.sides.list(sessionId);
  }

  cancelSide(sessionId: string, sideId: string): void {
    this.sides.cancel(sessionId, sideId);
  }

  async closeSide(sessionId: string, sideId: string): Promise<void> {
    const target = this.sideTarget(sessionId);
    await this.sides.close(sessionId, sideId, target?.driver, target?.nativeId ?? "");
  }

  private sideTarget(sessionId: string): { driver: AgentDriver; nativeId: string } | undefined {
    const summary = this.store.getSession(sessionId);
    const driver = summary && this.drivers.get(summary.agent);
    return summary && driver ? { driver, nativeId: summary.nativeId } : undefined;
  }

  agents(): AgentInfo[] {
    return [...this.drivers.values()].map((driver) => {
      const status = driver.status();
      return {
        id: driver.id,
        label: driver.label,
        tier: driver.tier,
        installed: status.installed,
        version: status.version,
        problem: status.problem,
        auth: this.auth.get(driver.id)?.value,
        capabilities: { ...driver.capabilities, ...(driver.mcpApps ? { mcpApps: true } : {}) },
      };
    });
  }

  onInteraction(listener: (agent: string, request: PendingPermissionSummary | { requestId: string; resolved: true }) => void): () => void {
    this.interactionListeners.add(listener);
    return () => { this.interactionListeners.delete(listener); };
  }
  onAgent(listener: (agent: AgentInfo) => void): () => void { this.agentListeners.add(listener); return () => { this.agentListeners.delete(listener); }; }

  searchMessages(query: string, limit?: number) {
    return this.store.searchMessagesAsync(query, limit);
  }

  async acpInfo(agent: string, sessionId?: string) {
    const driver = this.requireDriver(agent);
    if (!driver.acpInfo) throw RpcError.app("not_supported", "这个 AI 不使用 ACP");
    const session = sessionId ? this.getSession(sessionId) : undefined;
    if (session && session.agent !== agent) throw RpcError.app("invalid_params", "会话与 AI 不匹配");
    return driver.acpInfo(session?.nativeId);
  }

  pendingInteractions() { return [...this.drivers.values()].flatMap((driver) => (driver.pendingInteractions?.() ?? []).map((request) => ({ agent: driver.id, request }))); }

  async editor(input: EditorRequest) {
    const driver = this.requireDriver(input.agent);
    if (!driver.editor) throw RpcError.app("not_supported", "这个 AI 不支持编辑建议");
    return driver.editor(input);
  }

  async configureAcp(agent: string, settings: AcpAgentSettings, sessionId?: string): Promise<void> {
    const driver = this.requireDriver(agent);
    if (!driver.configureAcp || !this.acpServices) throw RpcError.app("not_supported", "这个 AI 不支持 ACP 配置");
    const session = sessionId ? this.getSession(sessionId) : undefined;
    if (session && session.agent !== agent) throw RpcError.app("invalid_params", "会话与 AI 不匹配");
    await driver.configureAcp(settings, session?.nativeId);
    if (!session) this.acpServices.settings.setSettings(agent, settings);
  }

  async authenticate(agent: string, methodId?: string, logout?: boolean) {
    const driver = this.requireDriver(agent);
    if (!driver.authenticate) throw RpcError.app("not_supported", "这个 AI 不支持 ACP 登录");
    const result = await driver.authenticate(methodId, logout);
    await this.refreshAuth(driver);
    return result;
  }

  async respondInteraction(agent: string, requestId: string, response: { optionId?: string; answers?: QuestionAnswer[] }): Promise<void> {
    const driver = this.requireDriver(agent);
    if (!driver.respondInteraction) throw RpcError.app("not_supported", "这个 AI 不支持此交互");
    await driver.respondInteraction(requestId, response);
  }

  async providers(agent: string, operation: "list" | "set" | "disable", config?: { providerId: string; apiType?: string; baseUrl?: string; headers?: Record<string, string> }) {
    const driver = this.requireDriver(agent);
    if (!driver.providers) throw RpcError.app("not_supported", "这个 AI 不支持供应商配置");
    return driver.providers(operation, config);
  }

  async customAgents(save?: AcpRemoteAgent, remove?: string): Promise<AcpRemoteAgent[]> {
    const services = this.acpServices;
    if (!services) throw RpcError.app("not_supported", "自定义 ACP 配置不可用");
    if (save && remove) throw RpcError.app("invalid_params", "不能同时保存和移除 Agent");
    const id = save?.id ?? remove;
    if (id) {
      const existing = this.drivers.get(id);
      if (existing && !services.settings.agents().some((agent) => agent.id === id)) throw RpcError.app("invalid_params", "不能覆盖或移除内置 AI");
      const driver = save ? services.createDriver(save) : undefined;
      if (existing) {
        await existing.configureAcp?.(services.settings.settings(id));
        await existing.stop();
        this.drivers.delete(id);
        // What the old definition's agent reported (its models) needn't hold for the new one.
        this.store.clearAgentState(id);
      }
      if (save && driver) { services.settings.saveAgent(save); this.drivers.set(id, driver); await driver.start(this.driverHost); }
      else services.settings.removeAgent(id);
    }
    return services.settings.agents();
  }

  /** Re-checks login state in the background when the cached answer is older than `maxAgeMs`. */
  refreshAuthIfStale(maxAgeMs = 60_000): Promise<void> {
    if (this.authRefreshing) return this.authRefreshing;
    const stale = [...this.drivers.values()].filter(
      (driver) => !this.warming.has(driver.id) && driver.status().installed && Date.now() - (this.auth.get(driver.id)?.checkedAt ?? 0) > maxAgeMs,
    );
    if (stale.length === 0) return Promise.resolve();
    this.authRefreshing = Promise.all(stale.map((driver) => this.refreshAuth(driver))).then(() => {
      this.authRefreshing = undefined;
    });
    return this.authRefreshing;
  }

  /**
   * Re-checks agent binary installations in the background (discovers newly installed agents
   * and triggers quiescent hot-swaps for upgraded binaries without restarting the host).
   */
  refreshInstallationsIfStale(maxAgeMs = 30_000): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.installationsRefreshing) return this.installationsRefreshing;
    if (Date.now() - this.lastInstallationRefreshAt < maxAgeMs) return Promise.resolve();
    const candidates = [...this.drivers.values()].filter((driver) => !this.warming.has(driver.id) && typeof driver.refreshInstallation === "function");
    if (candidates.length === 0) return Promise.resolve();
    this.lastInstallationRefreshAt = Date.now();
    this.installationsRefreshing = Promise.all(
      candidates.map((driver) =>
        withBulkheadTimeout(
          driver.refreshInstallation!(),
          Math.min(this.discoveryTimeoutMs, 20_000),
          `${driver.id} installation check`,
        ).catch((error: unknown) => {
          if (!this.stopping) this.log(`[hub] ${driver.id} installation check failed: ${error instanceof Error ? error.message : String(error)}`);
        }),
      ),
    )
      .then(() => undefined)
      .finally(() => {
        this.installationsRefreshing = undefined;
      });
    return this.installationsRefreshing;
  }

  private emitAgentChanged(agent: string): void {
    const info = this.agents().find((entry) => entry.id === agent);
    if (info) for (const listener of this.agentListeners) listener(info);
  }

  private handleDriverStatusChanged(agent: string): void {
    const driver = this.drivers.get(agent);
    if (!driver || this.stopping) return;
    const status = driver.status();
    const becameInstalled = status.installed && !this.knownInstalled.has(agent);
    if (status.installed) this.knownInstalled.add(agent);
    this.emitAgentChanged(agent);
    if (!becameInstalled) return;
    void (async () => {
      await this.refreshAuth(driver);
      if (this.stopping) return;
      this.emitAgentChanged(agent);
      if (driver.status().problem) return;
      const sessions = await driver.listSessions(100);
      if (this.stopping) return;
      for (const session of sessions) this.recordDiscovered(driver.id, session);
      await this.refreshArchives(driver);
    })().catch((error: unknown) => {
      if (!this.stopping) this.log(`[hub] ${driver.id} post-discovery warm-up failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private async refreshAuth(driver: AgentDriver): Promise<void> {
    if (!driver.authStatus) return;
    const before = JSON.stringify(this.auth.get(driver.id)?.value);
    try {
      this.auth.set(driver.id, { value: await driver.authStatus(), checkedAt: Date.now() });
    } catch {
      this.auth.set(driver.id, { value: { state: "unknown" }, checkedAt: Date.now() });
    }
    // A login that changed may be what a failing listing waited for.
    const failure = this.discoveryFailures.get(driver.id);
    if (failure && JSON.stringify(this.auth.get(driver.id)?.value) !== before) failure.nextAt = 0;
  }

  onSummary(listener: (summary: SessionSummary) => void): () => void {
    this.summaryListeners.add(listener);
    return () => this.summaryListeners.delete(listener);
  }

  listSessions(options: { limit?: number; before?: number; beforeId?: string; includeArchived?: boolean }): {
    sessions: SessionSummary[];
    nextBefore?: number;
    nextBeforeId?: string;
  } {
    const limit = options.limit ?? 50;
    const sessions = this.store.listSessions({ ...options, limit }).map((session) => this.decorate(session));
    const last = sessions[sessions.length - 1];
    const hasMore = sessions.length === limit && !!last;
    return {
      sessions,
      nextBefore: hasMore ? last.updatedAt : undefined,
      nextBeforeId: hasMore ? last.id : undefined,
    };
  }

  /** Projects, each with the branch checked out there now. */
  async listProjects(limit?: number): Promise<ProjectSummary[]> {
    const projects = this.store.listProjects(limit);
    const metas = await Promise.all(projects.map((project) => this.projectGitMetaOf(project.cwd)));
    return projects.map((project, index) => {
      const meta = metas[index];
      if (!meta || (!meta.branch && !meta.root)) return project;
      return {
        ...project,
        ...(meta.branch ? { branch: meta.branch } : {}),
        ...(meta.root ? { gitRoot: meta.root } : {}),
      };
    });
  }

  /** Asked for every project each time the list is: remembered for a moment. */
  private projectGitMetaOf(cwd: string): Promise<{ root?: string; branch?: string }> {
    const known = this.projectGit.get(cwd);
    if (known && Date.now() - known.at < 5000) return known.meta;
    const meta = gitProjectMeta(cwd);
    this.projectGit.set(cwd, { at: Date.now(), meta });
    if (this.projectGit.size > 500) this.projectGit.delete(this.projectGit.keys().next().value!);
    return meta;
  }

  getSession(sessionId: string): SessionSummary {
    const summary = this.store.getSession(sessionId);
    if (!summary) throw RpcError.app("not_found", `找不到会话 ${sessionId}`);
    if (this.store.isNativeMissing(sessionId)) throw RpcError.app("not_found", "这个会话的原始记录已不存在，已从列表隐藏；本地缓存仍保留。");
    return this.decorate(summary);
  }

  findSession(sessionId: string): SessionSummary | undefined {
    const summary = this.store.getSession(sessionId);
    if (!summary || this.store.isNativeMissing(sessionId)) return undefined;
    return this.decorate(summary);
  }

  /** A session and its agent's driver, unchecked: for what one driver offers itself (`mcp.*`), which says what it needs of it. */
  sessionDriver(sessionId: string): { session: SessionSummary; driver: AgentDriver | undefined } {
    const session = this.getSession(sessionId);
    return { session, driver: this.drivers.get(session.agent) };
  }

  /** Adds the live-only fields (current activity, first pending permission) to a stored summary. */
  /** Marks a session that works in one of LinkShell's worktrees. */
  private withWorktree(summary: SessionSummary): SessionSummary {
    const worktree = worktreeOf(summary.cwd, this.worktrees());
    return worktree ? { ...summary, worktree: { branch: worktree.branch, source: worktree.sourceCwd } } : summary;
  }

  /** The worktrees table, read once and again whenever it changes. */
  private worktrees(): WorktreeRecord[] {
    return (this.worktreeCache ??= this.store.listWorktrees());
  }

  private readonly pendingQuestions = new Map<string, AsyncQuestion[]>();

  private parseDriverJson<T>(raw: string | undefined, fallback: T): T {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  private questionsOf(sessionId: string): AsyncQuestion[] {
    let questions = this.pendingQuestions.get(sessionId);
    if (!questions) {
      const parsed = this.parseDriverJson<unknown>(this.store.getDriverState(sessionId, "asyncQuestions"), []);
      questions = Array.isArray(parsed) ? (parsed as AsyncQuestion[]) : [];
      this.pendingQuestions.set(sessionId, questions);
    }
    return questions;
  }

  /** Per session, the session it was forked from (null: none), read from the store once. */
  private readonly forkOrigins = new Map<string, string | null>();
  /** Per session, the sessions whose lineage names it: their rows change when it comes or goes. */
  private readonly related = new Map<string, Set<string>>();

  private forkOrigin(sessionId: string): string | undefined {
    let origin = this.forkOrigins.get(sessionId);
    if (origin === undefined) {
      origin = this.store.getDriverState(sessionId, FORKED_FROM) ?? null;
      this.forkOrigins.set(sessionId, origin);
    }
    return origin ?? undefined;
  }

  /** Where the session came from, naming only sessions this host has: a list can't nest under one it doesn't show. */
  private withLineage(summary: SessionSummary): SessionSummary {
    const native = this.drivers.get(summary.agent)?.lineage?.(summary.nativeId);
    const ids = (nativeIds?: string[]) => nativeIds?.map((nativeId) => sessionIdFor(summary.agent, nativeId)) ?? [];
    const origin = this.forkOrigin(summary.id);
    const parentId = this.firstKnown(summary, ids(native?.parent));
    const forkedFrom = this.firstKnown(summary, [...(origin ? [origin] : []), ...ids(native?.forkedFrom)]);
    const appId = native?.appId;
    if (!parentId && !forkedFrom && !appId) return summary;
    return { ...summary, ...(parentId ? { parentId } : {}), ...(forkedFrom ? { forkedFrom } : {}), ...(appId ? { appId } : {}) };
  }

  /** As the Claude app nests: a session still in use stands alone when the one it came from is archived. */
  private firstKnown(summary: SessionSummary, candidates: string[]): string | undefined {
    let found: string | undefined;
    for (const candidate of candidates) {
      if (candidate === summary.id) continue;
      let children = this.related.get(candidate);
      if (!children) this.related.set(candidate, (children = new Set()));
      children.add(summary.id);
      if (found) continue;
      const other = this.store.getSession(candidate);
      if (other && !(other.archived && !summary.archived) && !this.store.isNativeMissing(candidate)) found = candidate;
    }
    return found;
  }

  /** The session came, went or was (un)archived: the rows that name it as parent or origin say so now. */
  private announceRelated(sessionId: string): void {
    for (const child of this.related.get(sessionId) ?? []) this.announce(child);
  }

  private decorate(summary: SessionSummary): SessionSummary {
    summary = this.withLineage({ ...summary, asyncQuestions: this.questionsOf(summary.id) });
    const live = this.live.get(summary.id);
    if (!live) {
      const base = this.withWorktree(summary);
      if (!this.persistedQueueIds.has(summary.id)) return base;
      const rows = this.store.listQueuedMessages(summary.id);
      if (rows.length === 0) {
        this.persistedQueueIds.delete(summary.id);
        return base;
      }
      return { ...base, queue: rows.map((row) => toQueuedSummary(row.clientMessageId, row.content)) };
    }
    const tasks = this.tasksOf(summary.id, live);
    const subagents = live.attached || live.subagents ? this.subagentsOf(summary.id, live) : undefined;
    return applyLiveSummaryDecorations(this.withWorktree(summary), live, tasks, subagents);
  }

  /** What a new session of `agent` could run on (see `agents.models`): nothing from a driver that can't tell before a session exists. */
  async agentModels(agent: string, cwd?: string, model?: string, refresh?: boolean): Promise<MethodResult<"agents.models">> {
    const driver = await this.requireDriverFresh(agent);
    return (await driver.listModels?.(cwd, model, refresh)) ?? { models: [] };
  }

  private pruneRecentCreates(now = Date.now()): void {
    for (const [key, entry] of this.recentCreates) {
      if (entry.expiresAt <= now) this.recentCreates.delete(key);
    }
    while (this.recentCreates.size > CREATE_DEDUP_LIMIT) {
      this.recentCreates.delete(this.recentCreates.keys().next().value!);
    }
  }

  async createSession(input: {
    agent: string;
    cwd: string;
    model?: string;
    config?: Record<string, string>;
    prompt?: ContentBlock[];
    clientMessageId?: string;
    requestId?: string;
    /** Start in a new git worktree of `cwd`'s repository. */
    worktree?: boolean;
  }): Promise<SessionSummary> {
    const requestId = input.requestId?.trim() || undefined;
    if (!requestId) return this.createSessionOnce(input);
    const inflight = this.createsInFlight.get(requestId);
    if (inflight) return inflight;
    const now = Date.now();
    this.pruneRecentCreates(now);
    const cached = this.recentCreates.get(requestId);
    if (cached && cached.expiresAt > now) {
      const existing = this.findSession(cached.sessionId);
      if (existing && cached.promptDone) return existing;
      if (!existing) this.recentCreates.delete(requestId);
    }
    const creating = this.createSessionOnce(input, requestId).finally(() => {
      if (this.createsInFlight.get(requestId) === creating) this.createsInFlight.delete(requestId);
    });
    this.createsInFlight.set(requestId, creating);
    return creating;
  }

  private async createSessionOnce(
    input: {
      agent: string;
      cwd: string;
      model?: string;
      config?: Record<string, string>;
      prompt?: ContentBlock[];
      clientMessageId?: string;
      worktree?: boolean;
    },
    requestId?: string,
  ): Promise<SessionSummary> {
    const cached = requestId ? this.recentCreates.get(requestId) : undefined;
    let sessionId = cached && this.findSession(cached.sessionId) ? cached.sessionId : undefined;
    if (!sessionId) {
      const driver = await this.requireDriverFresh(input.agent);
      const config = Object.entries(input.config ?? {});
      if (config.length) {
        if (!driver.setConfig) throw RpcError.app("not_supported", `${driver.label} 不支持新会话设置`);
        const available = await this.agentModels(input.agent, input.cwd, input.model);
        for (const [id, value] of config) {
          const option = available.config?.find((entry) => entry.id === id && entry.category !== "model");
          if (!option?.values.some((entry) => entry.value === value)) throw RpcError.app("invalid_params", `新会话设置不可用：${id}=${value}，请刷新后重试`);
        }
      }
      const worktree = input.worktree ? await this.newWorktree(input.cwd, promptLabel(input.prompt)) : undefined;
      const discovered = await driver.createSession({ cwd: worktree?.cwd ?? input.cwd, model: input.model }).catch(async (error: unknown) => {
        // The app shows "not logged in" from the agent list; make it current.
        if (error instanceof RpcError && error.appCode === "not_logged_in") await this.refreshAuth(driver);
        if (worktree) {
          await this.dropWorktree(worktree.path, true).catch((dropError: unknown) =>
            this.log(`[hub] couldn't roll back worktree ${worktree.path}: ${String(dropError)}`),
          );
        }
        throw error;
      });
      this.recordDiscovered(driver.id, discovered);
      sessionId = sessionIdFor(driver.id, discovered.nativeId);
      const live = this.liveFor(sessionId);
      const configuring = Promise.resolve().then(async () => {
        await this.ensureAttached(sessionId!);
        for (const [id, value] of config) await driver.setConfig!(discovered.nativeId, id, value);
      });
      // Discovery can show this session on another device before create returns. Its first
      // prompt must wait for the same initial permissions as the device that created it.
      live.settingsChange = configuring;
      try {
        await configuring;
      } catch (error) {
        // This session has never had a prompt. Retrying should not accumulate empty sessions/worktrees.
        try {
          await this.delete(sessionId, worktree ? "remove" : "keep");
        } catch (cleanupError) {
          this.log(`[hub] cleaning failed new session ${sessionId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
          if (this.store.getSession(sessionId)) {
            const detail = error instanceof Error ? error.message : String(error);
            this.commit(sessionId, { sessionUpdate: "ls_notice", level: "warning", title: "新会话设置失败，任务尚未开始", detail });
            throw RpcError.app("not_ready", `新会话设置失败，首条消息未发送。空会话已保留在会话列表，可打开后重试设置：${detail}`, { sessionId });
          }
          throw error;
        }
        throw error;
      } finally {
        if (live.settingsChange === configuring) live.settingsChange = undefined;
      }
      if (requestId) {
        this.recentCreates.set(requestId, {
          sessionId,
          promptDone: !(input.prompt && input.prompt.length > 0),
          expiresAt: Date.now() + CREATE_DEDUP_TTL_MS,
        });
        this.pruneRecentCreates();
      }
    }
    if (input.prompt && input.prompt.length > 0) {
      await this.prompt(sessionId, input.clientMessageId ?? `create-${sessionId}`, input.prompt);
      if (requestId) {
        this.recentCreates.set(requestId, { sessionId, promptDone: true, expiresAt: Date.now() + CREATE_DEDUP_TTL_MS });
      }
    }
    return this.getSession(sessionId);
  }

  /**
   * A new session that starts with this one's conversation: all of it, or
   * through the turn `itemId` is in. With `worktree` it works in a new git
   * worktree of the project.
   */
  async fork(sessionId: string, options: { itemId?: string; worktree?: boolean } = {}): Promise<SessionSummary> {
    const summary = this.getSession(sessionId);
    const driver = this.requireDriver(summary.agent);
    if (driver.behavior.desktop === "terminal") throw RpcError.app("not_supported", `${driver.label} 不支持从会话分叉`);
    let upTo: { itemId: string; turn: number } | undefined;
    let cut = summary.lastSeq;
    if (options.itemId) {
      const located = this.store.locateItem(sessionId, options.itemId);
      if (!located) throw RpcError.app("not_found", "找不到要分叉的那条消息");
      upTo = { itemId: options.itemId, turn: located.turn };
      cut = this.store.turnEnd(sessionId, located.seq);
    }
    // A fork of a worktree session made into a new worktree branches from the project, like its original did.
    const origin = worktreeOf(summary.cwd, this.store.listWorktrees());
    const worktree = options.worktree ? await this.newWorktree(origin?.sourceCwd ?? summary.cwd, summary.title ?? "fork") : undefined;
    const cwd = worktree?.cwd ?? summary.cwd;
    try {
      let discovered: DiscoveredSession | undefined;
      if (driver.fork && (driver.behavior.fork === "unresolved" || canForkNatively(driver.behavior, Boolean(upTo)))) {
        discovered = await driver.fork(summary.nativeId, { cwd, sourceCwd: summary.cwd, upTo }).catch((error: unknown) => {
          // The agent forks, but not this way (only whole sessions, say): the fork is made by us instead.
          if (error instanceof RpcError && error.appCode === "not_supported") return undefined;
          throw error;
        });
      }
      if (!discovered) return await this.forkByReplay(summary, driver, cwd, cut);
      this.recordDiscovered(driver.id, { ...discovered, title: discovered.title ?? summary.title, forkedFrom: summary.nativeId });
      return this.getSession(sessionIdFor(driver.id, discovered.nativeId));
    } catch (error) {
      if (worktree) {
        await this.dropWorktree(worktree.path, true).catch((dropError: unknown) =>
          this.log(`[hub] couldn't roll back worktree ${worktree.path}: ${String(dropError)}`),
        );
      }
      throw error;
    }
  }

  /**
   * A fork for an agent that can't fork a session itself: a new session that
   * shows the conversation up to `cut` (its latest page, from our log), whose
   * agent is told that conversation with the first message sent to it.
   */
  private async forkByReplay(summary: SessionSummary, driver: AgentDriver, cwd: string, cut: number): Promise<SessionSummary> {
    const start = this.store.pageStart(summary.id, cut);
    const events = this.store.readEvents(summary.id, start, cut - start, cut).filter((event) => isConversation(event.update));
    const discovered = await driver.createSession({ cwd });
    this.recordDiscovered(driver.id, { ...discovered, title: discovered.title ?? summary.title, forkedFrom: summary.nativeId });
    const forkId = sessionIdFor(driver.id, discovered.nativeId);
    await this.ensureAttached(forkId);
    const live = this.liveFor(forkId);
    live.importing = true;
    try {
      // Pictures and long output stay in the original; the fork's own log starts light.
      for (const event of events) this.commit(forkId, copied(slimEvent(event).update), undefined, event.ts);
    } finally {
      live.importing = false;
    }
    this.commit(forkId, {
      sessionUpdate: "ls_notice",
      level: "info",
      title: "分叉的会话",
      detail: `之前的对话以文字交给 ${driver.label}${start > 0 ? "，更早的内容在原会话里" : ""}`,
    });
    const digest = conversationDigest(events);
    if (digest) this.store.setDriverState(forkId, CARRY, digest);
    return this.getSession(forkId);
  }

  /** Hands a message to the agent — with the conversation a forked session still owes it, the first time. */
  private deliver(summary: SessionSummary, driver: AgentDriver, content: ContentBlock[], clientMessageId: string, steer = false): Promise<"started" | "steered" | "queued"> {
    const carry = this.store.getDriverState(summary.id, CARRY);
    if (!carry) return steer ? driver.prompt(summary.nativeId, content, clientMessageId, undefined, true) : driver.prompt(summary.nativeId, content, clientMessageId);
    return driver.prompt(summary.nativeId, content, clientMessageId, carry, steer).then((delivery) => {
      this.store.setDriverState(summary.id, CARRY, "");
      return delivery;
    });
  }

  // ── worktrees ─────────────────────────────────────────────────────

  gitInfo(path: string): Promise<GitInfo | undefined> {
    return gitInfo(path);
  }

  private async newWorktree(cwd: string, label: string): Promise<CreatedWorktree> {
    const created = await createWorktree(cwd, this.home, label);
    this.store.saveWorktree({ path: created.path, branch: created.branch, source: created.source, sourceCwd: cwd, base: created.base, createdAt: Date.now() });
    this.worktreeCache = undefined;
    return created;
  }

  private async dropWorktree(path: string, force = false): Promise<void> {
    const worktree = this.store.listWorktrees().find((entry) => entry.path === path);
    if (!worktree) return;
    await removeWorktree(worktree, { force, home: this.home });
    this.store.deleteWorktree(path);
    this.worktreeCache = undefined;
  }

  async listWorktrees(): Promise<WorktreeEntry[]> {
    return Promise.all(
      this.store.listWorktrees().map(async (worktree) => {
        const probe = await probeWorktreeState(worktree.path, worktree.base);
        return {
          path: worktree.path,
          branch: worktree.branch,
          source: worktree.sourceCwd,
          createdAt: worktree.createdAt,
          sessions: this.store.sessionsUnder(worktree.path),
          dirty: probe.dirty,
          ahead: probe.ahead,
          state: probe.status,
          ...(probe.reason ? { stateReason: probe.reason } : {}),
        };
      }),
    );
  }

  /** Removes a worktree and its branch, unless a session uses it or (without `force`) work in it would be lost. */
  async removeWorktree(path: string, force = false): Promise<void> {
    const worktree = this.store.listWorktrees().find((entry) => entry.path === path);
    if (!worktree) throw RpcError.app("not_found", "没有这个 worktree");
    if (this.store.sessionsUnder(path).length > 0) throw RpcError.app("busy", "还有会话在用这个 worktree：先删除那些会话");
    if (!force) {
      const probe = await probeWorktreeState(path, worktree.base);
      if (probe.status === "unknown") throw RpcError.app("worktree_unknown", worktreeUnknownMessage(probe.reason));
      if (probe.status === "dirty" || probe.dirty || probe.ahead > 0) throw RpcError.app("dirty", worktreeLossMessage(probe));
    }
    await this.dropWorktree(path, force);
  }

  /**
   * Sends the backlog, then streams live events. A fresh subscriber (or one too
   * far behind to catch up) gets the latest turns only, after the standing
   * state from before them; earlier history is read in pages (`history`).
   * The backlog read and the subscriber registration happen in one synchronous
   * step, so no event can fall between them.
   */
  async subscribe(sessionId: string, fromSeq: number, subscriber: Subscriber, options: { latest?: boolean } = {}): Promise<{ session: SessionSummary; startSeq: number }> {
    const summary = this.getSession(sessionId);
    const driver = this.drivers.get(summary.agent);
    const canAttach = Boolean(driver && driver.status().installed);
    if (canAttach) {
      this.reconcileNativeSession(driver!, summary);
      this.getSession(sessionId);
    }
    const live = this.liveFor(sessionId);
    const hadActiveSubscribers = live.subscribers.size > 0;
    const hasMaterializedHistory =
      live.attached ||
      this.store.getDriverState(sessionId, "imported") === "1" ||
      this.store.hasLoggedItems(sessionId) ||
      this.store.hasTurnEvents(sessionId);
    if (canAttach && !hasMaterializedHistory) {
      try {
        await this.ensureAttached(sessionId);
      } catch (error) {
        // Serve the log we have; not_ready sessions attach once they get a turn.
        if (!(error instanceof RpcError && error.appCode === "not_ready")) {
          this.log(`[hub] attach ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
          this.reconcileNativeSession(driver!, summary);
          this.getSession(sessionId);
          subscriber.notice?.({ severity: "warning", title: "暂时无法读取会话历史",
            description: `${error instanceof Error ? error.message : String(error)}\n已缓存的消息仍可查看，重新打开会话可重试。` });
        }
      }
    }
    if (driver?.behavior.desktop === "handoff") this.lendCommands(this.getSession(sessionId));
    // Old clients may still hold the synthetic error cards in memory; replay a clean window.
    if (fromSeq > 0 && this.store.hasHistoryLoadErrors(sessionId)) {
      fromSeq = 0;
      subscriber.window?.(0);
    }
    const lastSeq = this.store.getSession(sessionId)?.lastSeq ?? 0;
    let startSeq = fromSeq;
    const missed = fromSeq > 0 && fromSeq <= lastSeq ? this.store.sizeAfter(sessionId, fromSeq) : undefined;
    const budget = options.latest ? { events: PAGE.minEvents, bytes: PAGE.minBytes } : CATCH_UP;
    if (!missed || missed.events > budget.events || missed.bytes > budget.bytes) {
      const page = this.store.pageStart(sessionId, lastSeq);
      // The latest page reaches back to where the client is anyway: catching up is the same, and smaller.
      if (!missed || !options.latest || page > fromSeq) {
        startSeq = page;
        if (startSeq !== fromSeq) subscriber.window?.(startSeq);
        const standing = this.standingBefore(sessionId, startSeq, live);
        if (subscriber.events) {
          if (standing.length > 0) subscriber.events(standing);
        } else {
          for (const event of standing) subscriber.event(event);
        }
      }
    }
    let cursor = startSeq;
    const batchSize = subscriber.bufferedAmount ? 50 : 200;
    const BACKLOG_HIGH_WATER = 512 * 1024;
    const BACKLOG_LOW_WATER = 128 * 1024;
    let bridge: Subscriber | undefined;
    let liveQueue: SessionEvent[] | undefined;
    let cancelled = false;

    const ensureBridge = () => {
      if (bridge) return;
      liveQueue = [];
      bridge = {
        event: (event) => liveQueue!.push(event),
        notice: (notice) => subscriber.notice?.(notice),
      };
      live.subscribers.add(bridge);
      this.pacingCancels.set(subscriber, () => {
        cancelled = true;
      });
    };

    try {
      for (;;) {
        const batch = this.store.readEvents(sessionId, cursor, batchSize);
        if (batch.length === 0) break;
        if (subscriber.events) {
          const filtered = batch.filter((event) => !this.store.isHistoryLoadEvent(event));
          if (!cancelled && filtered.length > 0) subscriber.events(filtered);
        } else {
          for (const event of batch) {
            if (cancelled) break;
            if (!this.store.isHistoryLoadEvent(event)) subscriber.event(event);
          }
        }
        if (cancelled) break;
        cursor = batch[batch.length - 1]!.seq;
        if (batch.length < batchSize) break;
        if (subscriber.bufferedAmount && subscriber.bufferedAmount() > BACKLOG_HIGH_WATER) {
          ensureBridge();
          // Pace large replays so the gateway WebSocket flushes instead of tripping 1013 backpressure.
          const deadline = Date.now() + 2_000;
          do {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 15);
              t.unref?.();
            });
          } while (!cancelled && subscriber.bufferedAmount() > BACKLOG_LOW_WATER && Date.now() < deadline);
          if (cancelled) break;
        }
      }
    } finally {
      this.pacingCancels.delete(subscriber);
      if (bridge) live.subscribers.delete(bridge);
    }

    if (cancelled) {
      if (live.subscribers.size === 0) this.detachWhenIdle(sessionId);
      return { session: this.getSession(sessionId), startSeq };
    }
    if (liveQueue) {
      const tail = liveQueue.filter((event) => event.seq > cursor && !this.store.isHistoryLoadEvent(event));
      if (subscriber.events) {
        if (tail.length > 0) subscriber.events(tail);
      } else {
        for (const event of tail) subscriber.event(event);
      }
    }
    live.subscribers.add(subscriber);
    clearTimeout(this.idleTimers.get(sessionId));
    this.idleTimers.delete(sessionId);
    clearTimeout(this.compactionTimers.get(sessionId));
    this.compactionTimers.delete(sessionId);
    if (live.subscribers.size === 1) driver?.watched?.(summary.nativeId, true);
    if (canAttach && hasMaterializedHistory && !live.attached) {
      const bgAttach = this.ensureAttached(sessionId).catch((error: unknown) => {
        if (!(error instanceof RpcError && error.appCode === "not_ready")) {
          this.log(`[hub] attach ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
          this.reconcileNativeSession(driver!, summary);
          if (!this.store.isNativeMissing(sessionId) && live.subscribers.has(subscriber)) {
            subscriber.notice?.({
              severity: "warning",
              title: "暂时无法读取会话历史",
              description: `${error instanceof Error ? error.message : String(error)}\n已缓存的消息仍可查看，重新打开会话可重试。`,
            });
          }
        }
      });
      const latestStored = this.store.getSession(sessionId);
      const needsLiveReconcile =
        hadActiveSubscribers ||
        Boolean(live.driverDetached) ||
        driver?.behavior.desktop === "handoff" ||
        latestStored?.state === "running" ||
        latestStored?.state === "waiting" ||
        latestStored?.driver === "desktop";
      if (needsLiveReconcile) {
        await bgAttach;
      } else {
        // Let warm in-memory drivers settle within the current microtask turn without delaying cold spawns (<1ms).
        await Promise.race([
          bgAttach,
          Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve()),
        ]);
      }
    }
    return { session: this.getSession(sessionId), startSeq };
  }

  /**
   * A handoff agent names its commands only once it runs here, so a session
   * still driven at the desk has none to offer. It borrows the list of the
   * agent's latest session in the same folder (or its latest anywhere) until
   * it gets its own: `/compact` typed on the phone works from the first message.
   */
  private lendCommands(summary: SessionSummary): void {
    const kind = "available_commands_update" as const;
    if (this.store.latestOfKind(summary.id, kind, summary.lastSeq).length > 0) return;
    let found: SessionEvent | undefined;
    for (const other of this.store.listSessions({ limit: 80, includeArchived: true })) {
      if (other.agent !== summary.agent || other.id === summary.id) continue;
      const [event] = this.store.latestOfKind(other.id, kind, other.lastSeq);
      if (!event) continue;
      found ??= event;
      if (other.cwd === summary.cwd) {
        found = event;
        break;
      }
    }
    if (found) this.commit(summary.id, found.update);
  }

  /** The page of history before `beforeSeq`, oldest first. */
  history(sessionId: string, beforeSeq: number): { events: SessionEvent[]; startSeq: number } {
    this.getSession(sessionId);
    const upTo = beforeSeq - 1;
    if (upTo < 1) return { events: [], startSeq: 0 };
    const startSeq = this.store.pageStart(sessionId, upTo);
    return { events: this.store.readEvents(sessionId, startSeq, upTo - startSeq, upTo).filter((event) => !this.store.isHistoryLoadEvent(event)), startSeq };
  }

  tasks(sessionId: string): BackgroundTask[] {
    if (!this.store.getSession(sessionId)) throw RpcError.app("not_found", "找不到这个会话");
    const tasks = new Map<string, BackgroundTask>();
    for (const event of this.store.taskEvents(sessionId)) {
      if (event.update.sessionUpdate === "ls_task") tasks.set(event.update.task.id, { ...event.update.task, lastSeq: event.seq });
    }
    return [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  private tasksOf(sessionId: string, live: LiveSession): Map<string, BackgroundTask> {
    return live.tasks ??= new Map(this.tasks(sessionId).map((task) => [task.id, task]));
  }

  taskOutput(sessionId: string, taskId: string, before?: number, limit = 64 * 1024) {
    const summary = this.getSession(sessionId);
    const task = this.tasks(sessionId).find((entry) => entry.id === taskId);
    if (!task) throw RpcError.app("not_found", "这个任务已经不在会话记录里");
    return this.requireDriver(summary.agent).taskOutput?.(summary.nativeId, taskId, before, limit)
      ?? collectTaskOutput(this.store, sessionId, task, before, limit);
  }

  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const summary = this.getSession(sessionId);
    const task = this.tasks(sessionId).find((entry) => entry.id === taskId);
    if (!task) throw RpcError.app("not_found", "这个任务已经不在会话记录里");
    if (task.state !== "running") throw RpcError.app("busy", "这个任务已经结束了");
    const driver = this.requireDriver(summary.agent);
    if (!task.canStop || !driver.stopTask) throw RpcError.app("not_supported", "这个任务不能在 LinkShell 中停止");
    await driver.stopTask(summary.nativeId, taskId);
  }

  /** The sub-agents the session started, newest first. */
  subagents(sessionId: string): SubagentInfo[] {
    this.getSession(sessionId);
    return buildSubagentsList(this.store, sessionId);
  }

  /** Reads an Antigravity Swarm Board snapshot for a session, if its driver supports it. */
  swarm(
    sessionId: string,
    opts: { afterSeq?: number; postSeq?: number; screenshotPath?: string } = {},
  ): MethodResult<"sessions.swarm"> {
    const summary = this.getSession(sessionId);
    const driver = this.drivers.get(summary.agent);
    if (!driver?.readSwarm) return { swarm: null };
    const subagents = this.subagents(sessionId);
    const activeToolByNativeId = new Map<string, string>();
    const live = this.live.get(sessionId);
    if (live?.activity?.title) {
      activeToolByNativeId.set(summary.nativeId, live.activity.title);
    }
    for (const sub of subagents) {
      if (!sub.running || !sub.nativeSessionId) continue;
      const title = this.latestRunningChildToolTitle(sessionId, sub.toolCallId);
      if (title) activeToolByNativeId.set(sub.nativeSessionId, title);
    }
    return driver.readSwarm(summary.nativeId, {
      ...opts,
      subagents,
      activeToolByNativeId,
    });
  }

  private latestRunningChildToolTitle(sessionId: string, toolCallId: string): string | undefined {
    const events = this.store.eventsUnder(sessionId, toolCallId, 20);
    const closed = new Set<string>();
    let fallbackFocus: string | undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      const update = events[i]!.update;
      if (update.sessionUpdate === "tool_call_update") {
        if (update.status === "completed" || update.status === "failed") closed.add(update.toolCallId);
        continue;
      }
      if (update.sessionUpdate !== "tool_call") continue;
      if (update.name === "swarm_wait") continue;
      const title = update.title.trim();
      if (!title) continue;
      if ((update.status === "in_progress" || update.status === "pending") && !closed.has(update.toolCallId)) {
        return title;
      }
      if (!fallbackFocus && update.name === "update_focus") {
        fallbackFocus = title;
      }
    }
    return fallbackFocus;
  }

  async cancelSubagent(sessionId: string, nativeSessionId: string): Promise<void> {
    const session = this.getSession(sessionId), driver = this.requireDriver(session.agent);
    if (!driver.cancelSubagent) throw RpcError.app("not_supported", "这个 AI 不支持单独停止子代理");
    await this.ensureAttached(sessionId);
    await driver.cancelSubagent(session.nativeId, nativeSessionId);
  }

  private subagentsOf(sessionId: string, live: LiveSession): NonNullable<LiveSession["subagents"]> {
    if (!live.subagents) {
      live.subagents = new Map();
      for (const event of this.store.subagentCalls(sessionId)) {
        const call = event.update as Extract<SessionUpdate, { sessionUpdate: "tool_call" }>;
        const { toolCallId } = call;
        const detailEvent = this.store.toolDetail(sessionId, toolCallId);
        const latest = detailEvent?.update as Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }> | undefined;
        const detail =
          latest?.detail?.type === "subagent"
            ? latest.detail
            : call.detail?.type === "subagent"
              ? call.detail
              : undefined;
        const state = this.store.toolState(sessionId, toolCallId);
        const workflow =
          detail?.workflow && !detail.workflow.state && state.status === "failed"
            ? { ...detail.workflow, state: "failed" as const, endedAt: state.ts }
            : detail?.workflow;
        live.subagents.set(toolCallId, {
          callDone: state.status === "completed" || state.status === "failed",
          turnActive: state.turnActive,
          lastChildTs: state.lastChildTs,
          ...(detail?.state !== undefined ? { detailState: detail.state } : {}),
          ...(workflow !== undefined ? { workflowActive: isWorkflowActive(workflow) } : {}),
        });
      }
    }
    return live.subagents;
  }

  /** Keeps the sub-agent tally current; true when it changed. */
  private trackSubagent(sessionId: string, live: LiveSession, update: SessionUpdate): boolean {
    const relevant =
      (update.sessionUpdate === "tool_call" && update.detail?.type === "subagent") ||
      update.sessionUpdate === "tool_call_update" ||
      Boolean((update as { parentToolCallId?: string }).parentToolCallId);
    const known = live.subagents ?? (relevant ? this.subagentsOf(sessionId, live) : undefined);
    return trackSubagentUpdate(known, update);
  }

  /** A sub-agent's conversation: its call, then what happened under it. */
  subagent(sessionId: string, toolCallId: string): SessionEvent[] {
    this.getSession(sessionId);
    const own = this.store.toolEvents(sessionId, toolCallId);
    if (own.length === 0) throw RpcError.app("not_found", "这个子 Agent 已经不在会话记录里");
    return [...own, ...this.store.eventsUnder(sessionId, toolCallId, 2000)].sort((a, b) => a.seq - b.seq);
  }

  readEvent(sessionId: string, seq: number): SessionEvent | undefined {
    this.getSession(sessionId);
    return this.store.readEvent(sessionId, seq);
  }

  readBlob(uri: string): string | undefined {
    return this.store.blobs.getBase64(uri);
  }

  /** What still holds at `seq` from the events before it: settings, an open turn, unanswered approvals. */
  private standingBefore(sessionId: string, seq: number, live: LiveSession): SessionEvent[] {
    return computeStandingBefore(this.store, sessionId, seq, live, this.subagentsOf(sessionId, live));
  }

  unsubscribe(sessionId: string, subscriber: Subscriber): void {
    subscriber.close?.();
    const cancelPacing = this.pacingCancels.get(subscriber);
    if (cancelPacing) {
      this.pacingCancels.delete(subscriber);
      cancelPacing();
    }
    const live = this.live.get(sessionId);
    if (!live?.subscribers.delete(subscriber) || live.subscribers.size > 0) return;
    const summary = this.store.getSession(sessionId);
    if (summary) this.drivers.get(summary.agent)?.watched?.(summary.nativeId, false);
    if (live.pendingCompaction && !live.turnActive) this.scheduleDeferredCompaction(sessionId);
    this.detachWhenIdle(sessionId, summary?.archived ? 0 : IDLE_DETACH_MS);
  }

  /**
   * Detaches a session nobody has open, from a driver that pays to follow it, once it has been
   * left alone a while with nothing under way. Without this every session opened since the host
   * started stays followed for good.
   */
  private detachWhenIdle(sessionId: string, delay = IDLE_DETACH_MS): void {
    const summary = this.store.getSession(sessionId);
    if (!summary) {
      this.live.delete(sessionId);
      return;
    }
    const driver = this.drivers.get(summary.agent);
    const current = this.live.get(sessionId);
    if (!current || ((current.attached || current.driverAttached) && !driver?.detachWhenIdle)) return;
    clearTimeout(this.idleTimers.get(sessionId));
    const timer = setTimeout(() => {
      this.idleTimers.delete(sessionId);
      const live = this.live.get(sessionId);
      if (!live || live.subscribers.size > 0 || live.attaching || live.detaching || live.importing || live.buffer) return;
      const tasks = this.tasksOf(sessionId, live);
      const working = live.turnActive || live.permissions.size > 0 || !!live.queue?.length
        || !!live.sendingHeld || !!live.recheckingHeld || !!live.settingsChange
        || [...tasks.values()].some((task) => task.state === "running")
        || [...(live.subagents?.values() ?? [])].some((state) => subagentRunning(state));
      // Something is under way: looked at again later.
      if (working) return this.detachWhenIdle(sessionId, delay);
      // Archived sessions clear `live.attached` so re-opening re-imports history, yet their driver
      // (e.g. Claude's 400ms transcript poller) is still attached until `driver.detach()` runs.
      const needsDetach = (live.attached || live.driverAttached) && Boolean(driver?.detachWhenIdle);
      if (!needsDetach) {
        if (!live.attached) {
          live.driverAttached = false;
          this.evictIfIdle(sessionId, live);
        }
        return;
      }
      live.attached = false;
      live.driverAttached = false;
      live.detaching = driver!.detach(summary.nativeId)
        .catch((error: unknown) => this.log(`[hub] idle detach ${sessionId}: ${String(error)}`))
        .finally(() => {
          live.detaching = undefined;
          this.evictIfIdle(sessionId, live);
        });
    }, delay);
    timer.unref?.();
    this.idleTimers.set(sessionId, timer);
  }

  private evictIfIdle(sessionId: string, live: LiveSession): void {
    if (this.live.get(sessionId) !== live) return;
    if (live.attached || live.driverAttached || live.attaching || live.detaching || live.importing || live.buffer) return;
    if (live.subscribers.size > 0 || live.turnActive || live.permissions.size > 0) return;
    if (live.queue?.length || live.sendingHeld || live.recheckingHeld || live.settingsChange) return;
    const tasks = this.tasksOf(sessionId, live);
    if ([...tasks.values()].some((task) => task.state === "running")) return;
    if ([...(live.subagents?.values() ?? [])].some((state) => subagentRunning(state))) return;
    if (live.pendingCompaction) this.compactSessionChunks(sessionId);
    if (live.held.length > 0) {
      // Queued entries remain durably stored in SQLite; remember to re-hydrate lazily when needed.
      this.persistedQueueIds.add(sessionId);
      live.held.length = 0;
    } else {
      this.persistedQueueIds.delete(sessionId);
    }
    live.messageText.clear();
    this.pendingQuestions.delete(sessionId);
    for (const key of this.claimedPermissions) {
      if (key.startsWith(`${sessionId}\n`)) this.claimedPermissions.delete(key);
    }
    this.live.delete(sessionId);
  }

  async prompt(
    sessionId: string,
    clientMessageId: string,
    content: ContentBlock[],
    whenBusy?: "queue" | "steer",
  ): Promise<"started" | "steered" | "queued" | "duplicate"> {
    await this.live.get(sessionId)?.settingsChange;
    const summary = this.getSession(sessionId);
    const driver = this.requireDriver(summary.agent);
    const inflightKey = `${sessionId}:${clientMessageId}`;
    const active = this.promptsInFlight.get(inflightKey);
    if (active) return active;
    let joinAfterSend = false;
    try {
      await this.ensureAttached(sessionId);
    } catch (error) {
      // Not joinable until it has a first message — which is what we're sending.
      if (!(error instanceof RpcError && error.appCode === "not_ready")) throw error;
      joinAfterSend = true;
    }
    const afterAttach = this.promptsInFlight.get(inflightKey);
    if (afterAttach) return afterAttach;
    this.attachIdleWindows.delete(sessionId);
    const live = this.liveFor(sessionId);
    const currentSummary = this.getSession(sessionId);
    // An externally locked multi-client session (e.g. Codex desktop app) must not silently queue
    // into LinkShell's local held queue while the external turn runs: let `driver.prompt()` probe
    // the writer lock and either deliver directly, hand off to Codex's official queue (`thread/queue/add`),
    // or fail truthfully with `busy` when external queueing is paused/unavailable.
    const externallyHeldMultiClient =
      driver.behavior.desktop === "multi_client" && currentSummary.driver === "desktop";
    // An answer belongs in the turn that asked it, even from an older client using the normal queue.
    // A Claude on the computer waiting on its question waits for nothing else: anything sent answers it.
    const answersQuestion =
      (summary.agent === "codex" && content.length === 1 && content[0]?.type === "text" && questionReplies(content[0].text)) ||
      (summary.agent === "claude" && this.questionsOf(sessionId).length > 0);
    if (whenBusy === "queue" && !answersQuestion && !externallyHeldMultiClient && (live.turnActive || live.held.length > 0)) {
      const outcome = this.store.enqueueClientMessage(sessionId, clientMessageId, content);
      if (outcome === "duplicate") return "duplicate";
      this.persistedQueueIds.add(sessionId);
      if (!live.held.some((entry) => entry.clientMessageId === clientMessageId)) {
        live.held.push({ clientMessageId, content });
        this.announce(sessionId);
      }
      if (!live.turnActive && !live.sendingHeld && !live.settingsChange) {
        void this.sendHeld(sessionId);
      }
      return "queued";
    }
    if (!this.store.claimClientMessage(sessionId, clientMessageId)) return "duplicate";
    const delivering = (async (): Promise<"started" | "steered" | "queued"> => {
      let delivery: "started" | "steered" | "queued";
      try {
        delivery = await this.deliver(summary, driver, content, clientMessageId, whenBusy === "steer");
      } catch (error) {
        this.store.releaseClientMessage(sessionId, clientMessageId);
        throw error;
      }
      if (joinAfterSend) void this.attachWhenReady(sessionId);
      return delivery;
    })().finally(() => {
      if (this.promptsInFlight.get(inflightKey) === delivering) this.promptsInFlight.delete(inflightKey);
    });
    this.promptsInFlight.set(inflightKey, delivering);
    return delivering;
  }

  /** Retries attaching a session that just became joinable. */
  private async attachWhenReady(sessionId: string, attempts = 40): Promise<void> {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        await this.ensureAttached(sessionId);
        return;
      } catch (error) {
        if (!(error instanceof RpcError && error.appCode === "not_ready")) {
          this.log(`[hub] attach ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100 + attempt * 50));
      }
    }
  }

  unqueue(sessionId: string, clientMessageId: string): boolean {
    return this.unqueueMessage(sessionId, clientMessageId).removed;
  }

  /** Drops a queued message and returns its stored blocks when held durably by the host. */
  unqueueMessage(sessionId: string, clientMessageId: string): { removed: boolean; content?: ContentBlock[] } {
    const summary = this.getSession(sessionId);
    const driver = this.requireDriver(summary.agent);
    const live = this.liveFor(sessionId);
    const heldIndex = live.held.findIndex((entry) => entry.clientMessageId === clientMessageId);
    const heldEntry = heldIndex >= 0 ? live.held[heldIndex] : undefined;
    const persisted = this.store.unqueueClientMessage(sessionId, clientMessageId);
    if (heldIndex >= 0) {
      live.held.splice(heldIndex, 1);
      if (live.held.length === 0) this.persistedQueueIds.delete(sessionId);
      this.announce(sessionId);
    }
    if (heldEntry || persisted.removed) {
      // Release both tables in case the entry only existed in memory.
      this.store.releaseClientMessage(sessionId, clientMessageId);
      const content = persisted.content ?? heldEntry?.content;
      return content ? { removed: true, content } : { removed: true };
    }
    const driverRemoved = driver.unqueue?.(summary.nativeId, clientMessageId) ?? false;
    // Sent again later, it should go through.
    if (driverRemoved) this.store.releaseClientMessage(sessionId, clientMessageId);
    return { removed: driverRemoved };
  }

  reorderQueue(sessionId: string, clientMessageIds: string[]): void {
    const summary = this.getSession(sessionId);
    const live = this.liveFor(sessionId);
    live.held = inOrder(live.held, clientMessageIds);
    this.store.reorderQueuedMessages(sessionId, clientMessageIds);
    this.requireDriver(summary.agent).reorderQueue?.(summary.nativeId, clientMessageIds);
    this.announce(sessionId);
  }

  /**
   * Sends a queued message without waiting for the running turn to end: into
   * that turn if the agent takes input mid-turn, otherwise by stopping it.
   */
  async sendQueuedNow(sessionId: string, clientMessageId?: string): Promise<void> {
    await this.live.get(sessionId)?.settingsChange;
    const summary = this.getSession(sessionId);
    const driver = this.requireDriver(summary.agent);
    const live = this.liveFor(sessionId);
    const index = clientMessageId ? live.held.findIndex((entry) => entry.clientMessageId === clientMessageId) : 0;
    const item = live.held[index];
    if (!item) {
      // Held by the driver (another Claude is mid-turn in the session), or already gone.
      await driver.sendQueuedNow?.(summary.nativeId, clientMessageId);
      return;
    }
    live.held.splice(index, 1);
    if (live.turnActive && driver.behavior.busyInput === "queue") {
      // The turn has to end first: stop it, and this message is next.
      live.held.unshift(item);
      this.store.reorderQueuedMessages(sessionId, live.held.map((entry) => entry.clientMessageId));
      this.announce(sessionId);
      await driver.cancel(summary.nativeId);
      return;
    }
    this.store.markQueuedDispatching(sessionId, item.clientMessageId);
    if (live.held.length === 0) this.persistedQueueIds.delete(sessionId);
    this.announce(sessionId);
    try {
      try {
        await this.ensureAttached(sessionId);
      } catch (attachError) {
        if (!(attachError instanceof RpcError && attachError.appCode === "not_ready")) throw attachError;
      }
      const delivery = await this.deliver(summary, driver, item.content, item.clientMessageId, true);
      this.store.markClientMessageDelivered(sessionId, item.clientMessageId);
      if (delivery === "queued") await driver.sendQueuedNow?.(summary.nativeId, item.clientMessageId);
    } catch (error) {
      this.store.revertQueuedToPending(sessionId, item.clientMessageId);
      this.persistedQueueIds.add(sessionId);
      live.held.unshift(item);
      this.store.reorderQueuedMessages(sessionId, live.held.map((entry) => entry.clientMessageId));
      this.announce(sessionId);
      throw error;
    }
  }

  /** A turn ended: the next held message starts the following one. */
  private async sendHeld(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    const summary = this.store.getSession(sessionId);
    if (!live || !summary || live.held.length === 0 || live.turnActive || live.sendingHeld || live.settingsChange) return;
    const driver = this.drivers.get(summary.agent);
    if (!driver) return;
    live.sendingHeld = true;
    let recheckTurnSeq: number | undefined;
    try {
      while (live.held.length > 0 && !live.turnActive && !live.settingsChange) {
        const currentSummary = this.store.getSession(sessionId);
        if (!currentSummary) break;
        const next = live.held.shift()!;
        const turnSeqBefore = live.turnSeq ?? 0;
        const noticeSeqBefore = live.noticeSeq ?? 0;
        this.store.markQueuedDispatching(sessionId, next.clientMessageId);
        this.announce(sessionId);
        let delivery: "started" | "steered" | "queued";
        try {
          if (!live.attached) {
            try {
              await this.ensureAttached(sessionId);
            } catch (attachError) {
              if (!(attachError instanceof RpcError && attachError.appCode === "not_ready")) throw attachError;
            }
          }
          delivery = await this.deliver(currentSummary, driver, next.content, next.clientMessageId);
          this.store.markClientMessageDelivered(sessionId, next.clientMessageId);
        } catch (error) {
          this.store.releaseClientMessage(sessionId, next.clientMessageId);
          this.commit(sessionId, {
            sessionUpdate: "ls_error",
            code: error instanceof RpcError ? (error.appCode ?? "send_failed") : "send_failed",
            message: `排队的消息没能发出：${error instanceof Error ? error.message : String(error)}`,
          });
          continue;
        }
        if (delivery === "queued" || live.turnActive) break;
        // Local slash commands (/status, /goal, /reload-skills, ...) complete synchronously with a
        // notice and never emit `ls_turn`; keep draining instead of stalling the remaining queue.
        if ((live.turnSeq ?? 0) === turnSeqBefore && (live.noticeSeq ?? 0) > noticeSeqBefore) continue;
        if ((live.turnSeq ?? 0) !== turnSeqBefore) continue;
        // A slash command that neither opened a turn nor emitted a notice might still be starting
        // an async turn (e.g. /compact) or might never emit ls_turn: release `sendingHeld` first
        // and recheck briefly so a no-turn slash command never stalls the held queue.
        if (live.held.length > 0 && textOf(next.content).trimStart().startsWith("/")) {
          recheckTurnSeq = turnSeqBefore;
        }
        break;
      }
    } finally {
      live.sendingHeld = false;
      if (live.held.length === 0) this.persistedQueueIds.delete(sessionId);
    }
    if (recheckTurnSeq !== undefined) {
      const expected = recheckTurnSeq;
      live.recheckingHeld = true;
      const timer = setTimeout(() => {
        const current = this.live.get(sessionId);
        if (current) current.recheckingHeld = false;
        if (!current || current.turnActive || (current.turnSeq ?? 0) !== expected || current.held.length === 0) return;
        void this.sendHeld(sessionId);
      }, 100);
      timer.unref?.();
    }
  }

  onRemoved(listener: (sessionId: string) => void): () => void {
    this.removedListeners.add(listener);
    // A reconnecting client can retain sessions outside the first discovery page.
    for (const id of this.store.nativeMissingSessionIds()) listener(id);
    return () => this.removedListeners.delete(listener);
  }

  async archive(sessionId: string, archived: boolean): Promise<SessionSummary> {
    const summary = this.getSession(sessionId);
    const driver = this.drivers.get(summary.agent);
    if (driver?.archive) await driver.archive(summary.nativeId, archived);
    // Kept apart from the app's, with when: unarchiving here outranks an older archive there.
    if (driver?.appArchive) this.store.setDriverState(sessionId, LOCAL_ARCHIVE, JSON.stringify({ archived, at: Date.now() }));
    const updated = this.reconcileAppArchive(this.store.patchSession(sessionId, { archived }));
    this.emitSummary(updated);
    this.announceRelated(sessionId);
    if (updated.archived) {
      const live = this.live.get(sessionId);
      if (live && live.subscribers.size === 0) this.detachWhenIdle(sessionId, 0);
    }
    return this.decorate(updated);
  }

  /** Folds in the archive state of the agent's app that LinkShell only reads (see `mergedArchive`). */
  private reconcileAppArchive(summary: SessionSummary): SessionSummary {
    const reported = this.drivers.get(summary.agent)?.appArchive?.(summary.nativeId);
    // Not in that app (or not read yet): the flag is LinkShell's alone, or stays as last merged.
    if (!reported) return summary;
    const saved = this.store.getDriverState(summary.id, APP_ARCHIVE);
    const seen = this.parseDriverJson<{ archived: boolean; since: number } | undefined>(saved, undefined);
    if (!seen && !reported.archived) return summary;
    // Only a change counts as the app archiving it: the app rewrites its record for much else.
    const app = seen?.archived === reported.archived ? seen : { archived: reported.archived, since: reported.at };
    if (app !== seen) this.store.setDriverState(summary.id, APP_ARCHIVE, JSON.stringify(app));
    const archived = mergedArchive(this.localArchive(summary), app);
    return archived === summary.archived ? summary : this.store.patchSession(summary.id, { archived });
  }

  private localArchive(summary: SessionSummary): { archived: boolean; at: number } {
    const saved = this.store.getDriverState(summary.id, LOCAL_ARCHIVE);
    const parsed = this.parseDriverJson<{ archived: boolean; at: number } | undefined>(saved, undefined);
    if (parsed) return parsed;
    // Until the app's state is first merged in, the flag is LinkShell's own choice.
    const local = { archived: summary.archived, at: 0 };
    this.store.setDriverState(summary.id, LOCAL_ARCHIVE, JSON.stringify(local));
    return local;
  }

  async rename(sessionId: string, title: string): Promise<SessionSummary> {
    const summary = this.getSession(sessionId);
    const name = compact(title, TITLE_LENGTH);
    const driver = this.drivers.get(summary.agent);
    if (name && driver?.rename) {
      try {
        await driver.rename(summary.nativeId, name);
      } catch (error) {
        // The name still holds in LinkShell.
        this.log(`[hub] ${summary.agent} rename failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // The agent writing its own title record touches the session: for the next
    // few seconds a newer "last updated" from it is the rename, not activity.
    this.store.setDriverState(sessionId, RENAMED, JSON.stringify({ updatedAt: summary.updatedAt, until: Date.now() + 5000 }));
    const updated = this.store.patchSession(sessionId, { customTitle: name || null });
    this.emitSummary(updated);
    return this.decorate(updated);
  }

  /**
   * Deletes a session. A worktree only it used goes too when nothing in it
   * would be lost (or `worktree` says "remove"); "keep" leaves it.
   */
  async delete(sessionId: string, worktree?: "keep" | "remove"): Promise<void> {
    const summary = this.getSession(sessionId);
    const live = this.live.get(sessionId);
    if (live?.turnActive || summary.state === "running") throw RpcError.app("busy", "这个会话正在运行：先停止，再删除");
    if (this.desktops.has(sessionId)) throw RpcError.app("busy", "这个会话正在电脑终端里使用：先在电脑上退出，再删除");
    const driver = this.drivers.get(summary.agent);
    if (driver) {
      await driver.detach(summary.nativeId).catch(() => {});
      if (driver.delete) {
        await driver.delete(summary.nativeId).catch((error: unknown) => {
          // Already gone on the agent's side (deleted there): only our record is left to remove.
          if (!/no rollout|not found|unknown (thread|session)|no conversation found/i.test(error instanceof Error ? error.message : String(error))) throw error;
        });
      }
    }
    this.forget(sessionId);
    const own = worktreeOf(summary.cwd, this.store.listWorktrees());
    if (!own || worktree === "keep" || this.store.sessionsUnder(own.path).length > 0) return;
    if (worktree === "remove") {
      await this.dropWorktree(own.path, true);
      return;
    }
    const probe = await probeWorktreeState(own.path, own.base);
    if (probe.status === "clean") {
      await this.dropWorktree(own.path, false).catch((error: unknown) =>
        this.log(`[hub] couldn't auto-clean worktree ${own.path}: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
  }

  /** Drops a session from LinkShell and tells every client. */
  private forget(sessionId: string): void {
    if (!this.store.getSession(sessionId)) return;
    clearTimeout(this.idleTimers.get(sessionId));
    this.idleTimers.delete(sessionId);
    clearTimeout(this.compactionTimers.get(sessionId));
    this.compactionTimers.delete(sessionId);
    this.activeGoals.delete(sessionId);
    const live = this.live.get(sessionId);
    live?.messageText.clear();
    this.live.delete(sessionId);
    this.persistedQueueIds.delete(sessionId);
    this.pendingQuestions.delete(sessionId);
    for (const [key, entry] of this.recentCreates) {
      if (entry.sessionId === sessionId) this.recentCreates.delete(key);
    }
    for (const key of this.claimedPermissions) {
      if (key.startsWith(`${sessionId}\n`)) this.claimedPermissions.delete(key);
    }
    for (const key of this.permissionsInFlight.keys()) {
      if (key.startsWith(`${sessionId}\n`)) this.permissionsInFlight.delete(key);
    }
    this.previews.forget(sessionId);
    this.sides.forget(sessionId);
    this.store.removeSession(sessionId);
    this.forkOrigins.delete(sessionId);
    this.emitRemoved(sessionId);
    this.announceRelated(sessionId);
    this.related.delete(sessionId);
    for (const [parent, children] of this.related) {
      if (children.delete(sessionId) && children.size === 0) this.related.delete(parent);
    }
  }

  private emitRemoved(sessionId: string): void {
    for (const listener of this.removedListeners) {
      try {
        listener(sessionId);
      } catch (error) {
        this.log(`[hub] removal listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.emitWorkChanged();
  }

  async cancel(sessionId: string): Promise<void> {
    const summary = this.getSession(sessionId);
    // Stopping stops what's waiting too; the apps put queued text back in the composer.
    const live = this.liveFor(sessionId);
    live.stopGeneration = (live.stopGeneration ?? 0) + 1;
    if (live.held.length > 0) {
      for (const entry of live.held) this.store.releaseClientMessage(sessionId, entry.clientMessageId);
      live.held = [];
      this.persistedQueueIds.delete(sessionId);
      this.announce(sessionId);
    }
    await this.requireDriver(summary.agent).cancel(summary.nativeId);
  }

  async respondPermission(sessionId: string, requestId: string, optionId: string): Promise<void> {
    const summary = this.getSession(sessionId);
    const key = `${sessionId}\n${requestId}`;
    const inflight = this.permissionsInFlight.get(key);
    const request = this.live.get(sessionId)?.permissions.get(requestId);
    if (!request) {
      if (inflight) return inflight;
      throw RpcError.app("not_found", "这个请求已经处理过或已失效");
    }
    if (!request.options.some((option) => option.optionId === optionId)) {
      throw RpcError.app("invalid_params", `未知选项 ${optionId}`);
    }
    if (inflight) return inflight;
    if (this.claimedPermissions.has(key)) return;
    const driver = this.requireDriver(summary.agent);
    this.claimedPermissions.add(key);
    const run = driver.respondPermission(summary.nativeId, requestId, optionId)
      .catch((error: unknown) => {
        this.claimedPermissions.delete(key);
        throw error;
      })
      .finally(() => {
        if (this.permissionsInFlight.get(key) === run) this.permissionsInFlight.delete(key);
      });
    this.permissionsInFlight.set(key, run);
    return run;
  }

  /** Answers the questions an agent is waiting on. */
  async answerQuestion(sessionId: string, requestId: string, answers: QuestionAnswer[]): Promise<void> {
    const summary = this.getSession(sessionId);
    const key = `${sessionId}\n${requestId}`;
    const inflight = this.permissionsInFlight.get(key);
    const request = this.live.get(sessionId)?.permissions.get(requestId);
    if (!request?.questions) {
      if (inflight) return inflight;
      throw RpcError.app("not_found", "这个问题已经不在等回答了");
    }
    const driver = this.requireDriver(summary.agent);
    if (!driver.answerQuestion) throw RpcError.app("not_supported", `${driver.label} 不能在这里回答问题`);
    // Only what was asked: answers to its questions, with values the question offers.
    const kept = request.questions.flatMap((question): QuestionAnswer[] => {
      const answer = answers.find((entry) => entry.id === question.id);
      if (!answer) return [];
      const offered = question.options ? new Set(question.options.map((option) => option.value)) : undefined;
      const values = (offered ? answer.values.filter((value) => offered.has(value)) : answer.values).slice(0, question.kind === "choices" ? 50 : 1);
      const other = question.other ? answer.other?.trim() || undefined : undefined;
      return [{ id: question.id, values, other }];
    });
    for (const question of request.questions) {
      const error = questionAnswerError(question, kept.find((answer) => answer.id === question.id));
      if (error) throw RpcError.app("invalid_params", error);
    }
    if (inflight) return inflight;
    if (this.claimedPermissions.has(key)) return;
    this.claimedPermissions.add(key);
    const run = driver.answerQuestion(summary.nativeId, requestId, kept)
      .catch((error: unknown) => {
        this.claimedPermissions.delete(key);
        throw error;
      })
      .finally(() => {
        if (this.permissionsInFlight.get(key) === run) this.permissionsInFlight.delete(key);
      });
    this.permissionsInFlight.set(key, run);
    return run;
  }

  async desktopLaunch(
    agent: string,
    args: string[],
    sessionId: string | undefined,
    context: DesktopLaunchContext,
  ): Promise<LaunchSpec & { sessionId?: string }> {
    const driver = this.requireDriver(agent);
    if (!driver.desktopLaunch) throw RpcError.app("not_supported", `${driver.label} 没有桌面模式`);
    const nativeId = sessionId ? this.getSession(sessionId).nativeId : undefined;
    const launch = await driver.desktopLaunch(args, nativeId, context);
    if (!launch.nativeId) return { command: launch.command, args: launch.args, env: launch.env };
    const id = sessionIdFor(driver.id, launch.nativeId);
    if (!this.store.getSession(id)) {
      const now = Date.now();
      this.recordDiscovered(driver.id, {
        nativeId: launch.nativeId,
        cwd: launch.cwd ?? context.cwd ?? "",
        createdAt: now,
        updatedAt: now,
        state: "idle",
      });
    }
    // Follow it right away: the phone sees desktop activity as it happens.
    this.ensureAttached(id).catch((error: unknown) =>
      this.log(`[hub] attach ${id} failed: ${error instanceof Error ? error.message : String(error)}`),
    );
    return { command: launch.command, args: launch.args, env: launch.env, sessionId: id };
  }

  /** Registers the terminal driving a handoff session; returns the unregister function. */
  registerDesktop(sessionId: string, controller: DesktopController): () => void {
    this.desktops.set(sessionId, controller);
    return () => {
      if (this.desktops.get(sessionId) !== controller) return;
      this.desktops.delete(sessionId);
      const summary = this.store.getSession(sessionId);
      if (summary) this.drivers.get(summary.agent)?.desktopDetached?.(summary.nativeId);
    };
  }

  async takeover(sessionId: string): Promise<SessionSummary> {
    const summary = this.getSession(sessionId);
    const driver = this.requireDriver(summary.agent);
    if (!driver.takeover) throw RpcError.app("not_supported", "此 Agent 不使用会话接管，请直接发送消息或停止当前回合。");
    await driver.takeover(summary.nativeId);
    return this.getSession(sessionId);
  }

  async reclaim(sessionId: string, context: DesktopLaunchContext): Promise<LaunchSpec> {
    const summary = this.getSession(sessionId);
    const driver = this.requireDriver(summary.agent);
    if (!driver.reclaim) throw RpcError.app("not_supported", `${driver.label} 没有桌面模式`);
    return driver.reclaim(summary.nativeId, { cwd: summary.cwd, ...context });
  }

  async goal(sessionId: string, change: GoalChange) {
    const summary = this.getSession(sessionId);
    const driver = this.requireDriver(summary.agent);
    if (!driver.goal) throw RpcError.app("not_supported", "这个 Agent 通过 /goal 命令管理目标");
    await this.ensureAttached(sessionId);
    return { goal: await driver.goal(summary.nativeId, change) };
  }

  async setConfig(sessionId: string, optionId: string, value: string): Promise<void> {
    const summary = this.getSession(sessionId);
    const driver = this.requireDriver(summary.agent);
    if (!driver.setConfig) throw RpcError.app("not_supported", `${driver.label} 的设置暂时不能远程修改`);
    const live = this.liveFor(sessionId);
    const stopGeneration = live.stopGeneration ?? 0;
    const changing = (live.settingsChange ?? Promise.resolve()).catch(() => {}).then(async () => {
      if ((live.stopGeneration ?? 0) !== stopGeneration) throw RpcError.app("busy", "已停止，尚未执行的设置修改已取消。");
      await this.ensureAttached(sessionId);
      if ((live.stopGeneration ?? 0) !== stopGeneration) throw RpcError.app("busy", "已停止，尚未执行的设置修改已取消。");
      await driver.setConfig!(summary.nativeId, optionId, value);
    });
    live.settingsChange = changing;
    let accepted = false;
    try {
      await changing;
      accepted = true;
    } finally {
      if (live.settingsChange === changing) {
        live.settingsChange = undefined;
        // Failed changes leave queued work visible for the user to resume deliberately.
        if (accepted) void this.sendHeld(sessionId);
      }
    }
  }

  // ── internals ──────────────────────────────────────────────────────

  private async requireDriverFresh(agent: string): Promise<AgentDriver> {
    const driver = this.drivers.get(agent);
    if (driver && !driver.status().installed && !this.warming.has(driver.id) && driver.refreshInstallation) {
      await driver.refreshInstallation({ force: true }).catch(() => false);
    }
    return this.requireDriver(agent);
  }

  private requireDriver(agent: string): AgentDriver {
    const driver = this.drivers.get(agent);
    if (!driver) {
      const retired = RETIRED_AGENTS[agent];
      throw RpcError.app("not_found", retired ? `${retired} 已停止服务：这个会话只能查看已有的内容` : `未知的 Agent：${agent}`);
    }
    const status = driver.status();
    if (!status.installed) throw RpcError.app("agent_unavailable", `电脑上没有安装 ${driver.label}`);
    if (status.problem) throw RpcError.app("agent_unavailable", status.problem);
    return driver;
  }

  private liveFor(sessionId: string): LiveSession {
    let live = this.live.get(sessionId);
    if (!live) {
      const held = this.persistedQueueIds.has(sessionId)
        ? this.store.listQueuedMessages(sessionId).map((row) => ({ clientMessageId: row.clientMessageId, content: row.content }))
        : [];
      if (held.length === 0) this.persistedQueueIds.delete(sessionId);
      live = {
        attached: false,
        subscribers: new Set(),
        messageText: new Map(),
        permissions: new Map(),
        turnActive: false,
        held,
      };
      this.live.set(sessionId, live);
    }
    return live;
  }

  /** Never throws synchronously: failures always arrive as a rejected promise. */
  private ensureAttached(sessionId: string): Promise<void> {
    const live = this.liveFor(sessionId);
    if (live.detaching) return live.detaching.then(() => this.ensureAttached(sessionId));
    if (live.attached) return Promise.resolve();
    if (live.attaching) return live.attaching;
    let summary: SessionSummary;
    let driver: AgentDriver;
    try {
      summary = this.getSession(sessionId);
      driver = this.requireDriver(summary.agent);
    } catch (error) {
      return Promise.reject(error);
    }
    live.buffer = [];
    const attachStart = Date.now();
    live.attaching = (async () => {
      let attached = false;
      try {
        const history = await driver.attach(summary.nativeId, { cwd: summary.cwd });
        // Old turns are not live: replay them quietly and announce the result once.
        const turnActive = live.turnActive;
        live.importing = true;
        live.importChanged = false;
        try {
          // Items without a recorded time get the time of the one before, never "now".
          // (An agent that only says when a session last changed gives that as its creation too.)
          let ts = Math.min(summary.createdAt, history.find((item) => item.ts !== undefined)?.ts ?? summary.createdAt);
          // The log only grows at its end. A message before what it already has is one an earlier
          // reading skipped (a reader that now shows more), not something that happened since:
          // added now it would land at the bottom, out of place, so it is only marked as seen.
          this.store.transaction(() => {
            const logged = history.map((item) => this.store.isItemLogged(sessionId, item.itemId));
            const lastLogged = logged.lastIndexOf(true);
            for (const [index, item] of history.entries()) {
              ts = Math.min(Math.max(item.ts ?? ts, ts), summary.updatedAt);
              if (logged[index]) continue;
              if (index < lastLogged && item.updates.every((update) => update.sessionUpdate === "user_message_chunk")) {
                this.store.markItemLogged(sessionId, item.itemId);
                continue;
              }
              for (const update of item.updates) this.commit(sessionId, update, undefined, ts);
              this.store.markItemLogged(sessionId, item.itemId);
            }
            this.store.setDriverState(sessionId, "imported", "1");
          });
        } finally {
          live.importing = false;
          live.turnActive = turnActive;
          const stored = this.store.getSession(sessionId);
          if (live.importChanged && stored) this.emitSummary(stored);
        }
        const archived = Boolean(this.store.getSession(sessionId)?.archived);
        live.attached = !archived;
        live.driverAttached = true;
        live.driverDetached = false;
        attached = true;
        if (live.subscribers.size === 0 && driver.detachWhenIdle && (archived || !this.idleTimers.has(sessionId))) {
          this.detachWhenIdle(sessionId, archived ? 0 : IDLE_DETACH_MS);
        }
      } finally {
        const buffered = live.buffer ?? [];
        live.buffer = undefined;
        let bufferedActivity = false;
        for (const { update, itemId, ts } of buffered) {
          // History already covered this item; skip its completion to avoid a duplicate.
          if (itemId && this.store.isItemLogged(sessionId, itemId)) continue;
          if (isActivity(update)) bufferedActivity = true;
          this.commit(sessionId, update, itemId, ts);
        }
        if (attached) {
          const current = this.store.getSession(sessionId);
          const idleAfterAttach =
            !bufferedActivity &&
            !live.turnActive &&
            live.permissions.size === 0 &&
            current?.state !== "running" &&
            current?.state !== "waiting";
          if (idleAfterAttach) {
            const attachEnd = Date.now();
            this.attachIdleWindows.set(sessionId, {
              start: Math.floor(attachStart / 1000) * 1000,
              end: Math.ceil(attachEnd / 1000) * 1000,
            });
          } else {
            this.attachIdleWindows.delete(sessionId);
          }
        }
        live.attaching = undefined;
      }
    })();
    return live.attaching;
  }

  private recordDiscovered(agent: string, session: DiscoveredSession): void {
    // Deleted in LinkShell: an agent without native delete keeps listing it.
    const id = sessionIdFor(agent, session.nativeId);
    const driver = this.drivers.get(agent);
    if (this.store.isRemoved(id) && !this.recoverMistakenRemoval(driver, id, session)) return;
    const before = this.store.getSession(id);
    const availability = driver?.nativeSessionAvailability?.(session.nativeId, session.cwd);
    if (availability === "missing") {
      if (before) this.reconcileNativeSession(driver!, before);
      return;
    }
    const restored = availability === "available" && !!before && this.store.isNativeMissing(before.id);
    if (restored) this.store.setNativeMissing(before!.id, false);
    const now = Date.now();
    const reportedUpdatedAt = Number.isFinite(session.updatedAt) && session.updatedAt > 0 ? session.updatedAt : undefined;
    const reportedCreatedAt = Number.isFinite(session.createdAt) && session.createdAt > 0 ? session.createdAt : undefined;
    let resolvedUpdatedAt = reportedUpdatedAt ?? before?.updatedAt ?? now;
    const resolvedCreatedAt = reportedCreatedAt ?? before?.createdAt ?? resolvedUpdatedAt;
    if (session.state === "running" || session.state === "waiting") {
      this.attachIdleWindows.delete(id);
    } else if (before && resolvedUpdatedAt > before.updatedAt) {
      const attachWin = this.attachIdleWindows.get(id);
      if (attachWin) {
        if (resolvedUpdatedAt >= attachWin.start && resolvedUpdatedAt <= attachWin.end) {
          resolvedUpdatedAt = before.updatedAt;
        } else if (resolvedUpdatedAt > attachWin.end) {
          this.attachIdleWindows.delete(id);
        }
      }
    }
    if (before && resolvedUpdatedAt > before.updatedAt) {
      // Renamed just now: the session keeps its place in the list.
      const renamed = this.store.getDriverState(before.id, RENAMED);
      const hold = this.parseDriverJson<{ updatedAt: number; until: number } | undefined>(renamed, undefined);
      if (hold && typeof hold.until === "number" && resolvedUpdatedAt <= hold.until) {
        resolvedUpdatedAt = before.updatedAt;
      }
    }
    const stored = this.store.upsertSession({
      id,
      agent,
      nativeId: session.nativeId,
      cwd: session.cwd,
      title: session.title ? compact(session.title, TITLE_LENGTH) : undefined,
      preview: session.preview ? compact(session.preview, PREVIEW_LENGTH) : undefined,
      model: session.model,
      state: session.state,
      createdAt: resolvedCreatedAt,
      updatedAt: resolvedUpdatedAt,
    });
    const { created } = stored;
    const summary = this.reconcileAppArchive(session.archived !== undefined && session.archived !== stored.summary.archived
      ? this.store.patchSession(stored.summary.id, { archived: session.archived })
      : stored.summary);
    const changed =
      !!before &&
      (before.title !== summary.title ||
        before.state !== summary.state ||
        before.archived !== summary.archived ||
        before.updatedAt !== summary.updatedAt ||
        before.cwd !== summary.cwd ||
        before.model !== summary.model);
    let questionsChanged = false;
    if (session.asyncQuestions !== undefined) {
      questionsChanged = JSON.stringify(this.questionsOf(summary.id)) !== JSON.stringify(session.asyncQuestions);
      this.pendingQuestions.set(summary.id, session.asyncQuestions);
      if (questionsChanged) this.store.setDriverState(summary.id, "asyncQuestions", JSON.stringify(session.asyncQuestions));
    }
    const origin = session.forkedFrom === undefined ? undefined : sessionIdFor(agent, session.forkedFrom);
    const forked = origin !== undefined && origin !== summary.id && origin !== this.forkOrigin(summary.id);
    if (forked) {
      this.store.setDriverState(summary.id, FORKED_FROM, origin);
      this.forkOrigins.set(summary.id, origin);
    }
    if (created || changed || questionsChanged || restored || forked) this.emitSummary(summary);
    if (created || restored || before?.archived !== summary.archived) this.announceRelated(summary.id);
  }

  private ingest(sessionId: string, update: SessionUpdate, itemId?: string, ts?: number): void {
    if (this.store.isNativeMissing(sessionId)) return;
    if (!this.store.getSession(sessionId)) {
      this.log(`[hub] dropping update for unknown session ${sessionId}`);
      return;
    }
    const live = this.liveFor(sessionId);
    if (live.buffer) {
      live.buffer.push({ update, itemId, ts });
      return;
    }
    this.commit(sessionId, update, itemId, ts);
  }

  private commit(sessionId: string, update: SessionUpdate, itemId?: string, ts?: number): void {
    const live = this.liveFor(sessionId);
    if (update.sessionUpdate === "ls_permission_resolved" && !live.permissions.has(update.requestId)) return;
    if (update.sessionUpdate === "available_commands_update" || update.sessionUpdate === "ls_config") {
      // Restarts and re-attaches re-emit identical catalogs; skip duplicate SQLite rows.
      const latest = this.store.latestOfKind(sessionId, update.sessionUpdate, Number.MAX_SAFE_INTEGER)[0];
      if (latest && JSON.stringify(latest.update) === JSON.stringify(update)) {
        this.applyToSummary(sessionId, live, update);
        return;
      }
    }
    if (update.sessionUpdate === "ls_turn" && !update.parentToolCallId) {
      live.turnSeq = (live.turnSeq ?? 0) + 1;
    } else if (update.sessionUpdate === "ls_notice") {
      live.noticeSeq = (live.noticeSeq ?? 0) + 1;
    }
    const activity = isActivity(update);
    if (!live.importing && activity) this.attachIdleWindows.delete(sessionId);
    const event = this.store.appendEvent(sessionId, update, ts, activity);
    if (itemId) this.store.markItemLogged(sessionId, itemId);
    this.applyToSummary(sessionId, live, update, ts);
    for (const subscriber of live.subscribers) {
      try {
        subscriber.event(event);
      } catch (error) {
        this.log(`[hub] subscriber failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // A finished turn can't still be waiting on approvals; clear stale cards.
    if (update.sessionUpdate === "ls_turn" && update.state === "ended" && !update.parentToolCallId) {
      const reason = update.stopReason === "cancelled" ? "cancelled" : "expired";
      for (const requestId of [...live.permissions.keys()]) {
        if (live.permissions.get(requestId)?.childSessionId) continue;
        this.commit(sessionId, { sessionUpdate: "ls_permission_resolved", requestId, reason });
      }
      if (!live.importing) {
        if (live.subscribers.size === 0) {
          this.compactSessionChunks(sessionId);
          this.detachWhenIdle(sessionId);
        } else {
          live.pendingCompaction = true;
        }
        void this.sendHeld(sessionId);
      }
    }
  }

  private applyToSummary(sessionId: string, live: LiveSession, update: SessionUpdate, ts?: number): void {
    const before = this.store.getSession(sessionId);
    if (!before) return;
    let activityChanged = this.trackSubagent(sessionId, live, update) && !live.importing;
    const questions = this.questionsOf(sessionId);
    const nextQuestions = updateAsyncQuestions(questions, update);
    if (questions !== nextQuestions && JSON.stringify(questions) !== JSON.stringify(nextQuestions)) {
      this.pendingQuestions.set(sessionId, nextQuestions);
      this.store.setDriverState(sessionId, "asyncQuestions", JSON.stringify(nextQuestions));
      if (live.importing) live.importChanged = true;
      else activityChanged = true;
    }
    if (update.sessionUpdate === "ls_task") {
      this.tasksOf(sessionId, live).set(update.task.id, update.task);
      if (live.importing) live.importChanged = true;
      else activityChanged = true;
    }
    const { patch, activityChanged: patchActivityChanged } = computeSummaryPatch(before, live, update, {
      onPermissionTouch: (requestId) => this.claimedPermissions.delete(`${sessionId}\n${requestId}`),
      onGoalUpdate: (active) => {
        const hadGoal = this.activeGoals.has(sessionId);
        if (active) this.activeGoals.add(sessionId);
        else this.activeGoals.delete(sessionId);
        if (hadGoal !== this.activeGoals.has(sessionId) && !live.importing) this.emitWorkChanged();
      },
    });
    if (patchActivityChanged) activityChanged = true;
    const changed = (Object.keys(patch) as (keyof SessionPatch)[]).filter(
      (key) => patch[key] !== (before as unknown as Record<string, unknown>)[key],
    );
    if (changed.length === 0) {
      if (activityChanged) this.emitSummary(before);
      return;
    }
    if (live.importing) {
      // History keeps its own timestamps; don't make an old session look fresh.
      if (patch.state === "running" || patch.state === "waiting") delete patch.state;
      delete patch.updatedAt;
      if (Object.keys(patch).length > 0) this.store.patchSession(sessionId, patch);
      live.importChanged = true;
      return;
    }
    if (isActivity(update)) {
      const activityTs = ts ?? Date.now();
      if (activityTs > before.updatedAt) patch.updatedAt = activityTs;
    }
    this.emitSummary(this.store.patchSession(sessionId, patch));
  }

  /** Sends the session's current summary to every client (its queue or activity changed). */
  private announce(sessionId: string): void {
    const stored = this.store.getSession(sessionId);
    if (stored) this.emitSummary(stored);
  }

  private emitSummary(stored: SessionSummary): void {
    if (this.store.isNativeMissing(stored.id)) return;
    const summary = this.decorate(stored);
    for (const listener of this.summaryListeners) {
      try {
        listener(summary);
      } catch (error) {
        this.log(`[hub] summary listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.emitWorkChanged();
  }
}
