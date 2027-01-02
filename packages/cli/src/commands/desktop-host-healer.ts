import type { HostDisconnectReason } from "./desktop-host-watcher.js";

export type SelfHealKind = "dead" | "wedged";

export interface HostSelfHealerDeps {
  isConnected(): boolean;
  isHostStarting(): boolean;
  hasUpdateOrTakeoverInProgress(): boolean;
  isHostAlive(): boolean;
  probeHostLive(): Promise<boolean>;
  requestFullDbCheck(): void;
  recoverHost(kind: SelfHealKind): Promise<void>;
  onRecovered(): void;
  log(message: string): void;
  now?: () => number;
  graceMs?: number;
  wedgedGraceMs?: number;
  cooldownsMs?: readonly number[];
  windowMs?: number;
  maxAttemptsInWindow?: number;
  healthyResetMs?: number;
  circuitRetryMs?: number;
}

const DEFAULT_GRACE_MS = 2_000;
// A host that is alive but silent is usually busy (catching up after sleep, a large sync, SQLite maintenance);
// restarting it kills its running agent turns. Only a long silence counts as hung.
const DEFAULT_WEDGED_GRACE_MS = 45_000;
// Past the attempt budget the healer slows down instead of stopping: a paused healer is a spinner forever.
const CIRCUIT_RETRY_MS = 60_000;
const DEFAULT_COOLDOWNS_MS = [0, 4_000, 12_000] as const;
const DEFAULT_WINDOW_MS = 5 * 60_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_HEALTHY_RESET_MS = 60_000;

const STOP_ACTIONS = new Set([
  "stop",
  "prepare-update",
  "stop-update-host",
  "quit-host",
  "quit-all",
  "uninstall-service",
]);

const RESUME_ACTIONS = new Set([
  "startup",
  "start",
  "restart",
  "takeover",
  "recover-update",
  "install-service",
  "set-host-mode",
]);

/**
 * Automatic runtime supervisor for the local Host inside the Desktop Workspace Sidecar.
 *
 * When a previously-online Host unexpectedly crashes (`dead`) or stalls past the heartbeat
 * timeout (`wedged`) while no user stop/update/takeover is in progress, `HostSelfHealer`
 * waits a brief grace period, double-checks live RPC reachability, escalates repeated crashes
 * to a full SQLite `PRAGMA integrity_check(1)` on next startup, and recovers the Host with a
 * strict circuit breaker (max 3 recoveries per 5 minutes) to prevent infinite crash loops.
 */
export class HostSelfHealer {
  private readonly now: () => number;
  private readonly graceMs: number;
  private readonly wedgedGraceMs: number;
  private readonly circuitRetryMs: number;
  private readonly cooldownsMs: readonly number[];
  private readonly windowMs: number;
  private readonly maxAttemptsInWindow: number;
  private readonly healthyResetMs: number;

  private intentionallyStopped = false;
  private actionsInFlight = 0;
  private stopped = false;
  private healingInFlight = false;
  private timer?: ReturnType<typeof setTimeout>;
  private lastOnlineSince?: number;
  private attemptTimestamps: number[] = [];
  private circuitOpen = false;

  constructor(private readonly deps: HostSelfHealerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
    this.wedgedGraceMs = deps.wedgedGraceMs ?? DEFAULT_WEDGED_GRACE_MS;
    this.cooldownsMs = deps.cooldownsMs ?? DEFAULT_COOLDOWNS_MS;
    this.windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxAttemptsInWindow = deps.maxAttemptsInWindow ?? DEFAULT_MAX_ATTEMPTS;
    this.healthyResetMs = deps.healthyResetMs ?? DEFAULT_HEALTHY_RESET_MS;
    this.circuitRetryMs = deps.circuitRetryMs ?? CIRCUIT_RETRY_MS;
  }

  /** Called before an explicit Desktop management action runs. */
  beginAction(name: string): void {
    this.actionsInFlight += 1;
    this.cancelTimer();
    if (STOP_ACTIONS.has(name)) {
      this.intentionallyStopped = true;
    }
  }

  /** Called after an explicit Desktop management action finishes (whether it succeeded or failed). */
  endAction(name: string): void {
    this.actionsInFlight = Math.max(0, this.actionsInFlight - 1);
    if (STOP_ACTIONS.has(name)) {
      this.intentionallyStopped = true;
    } else if (RESUME_ACTIONS.has(name)) {
      this.intentionallyStopped = false;
      this.circuitOpen = false;
    }
  }

  /** Called whenever the HostControlWatcher transitions to a live, healthy connection. */
  onHostOnline(): void {
    this.intentionallyStopped = false;
    this.circuitOpen = false;
    this.cancelTimer();
    if (this.lastOnlineSince === undefined) {
      this.lastOnlineSince = this.now();
    }
  }

  /** Called when a previously-online Host drops unexpectedly. */
  onUnexpectedDisconnect(reason: HostDisconnectReason): void {
    const now = this.now();
    if (this.lastOnlineSince !== undefined && now - this.lastOnlineSince >= this.healthyResetMs) {
      this.attemptTimestamps = [];
      this.circuitOpen = false;
    }
    this.lastOnlineSince = undefined;

    if (this.stopped || this.intentionallyStopped || this.actionsInFlight > 0 || this.healingInFlight || this.timer) {
      return;
    }

    this.pruneAttempts(now);
    if (this.attemptTimestamps.length >= this.maxAttemptsInWindow) {
      if (!this.circuitOpen) {
        this.circuitOpen = true;
        this.deps.log(
          `[self-heal] ${this.maxAttemptsInWindow} recovery attempts within ${Math.round(this.windowMs / 60_000)}m; retrying once a minute`,
        );
      }
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.attemptTimestamps.shift();
        void this.runHealAttempt(reason);
      }, this.circuitRetryMs);
      this.timer.unref?.();
      return;
    }

    const baseGrace = reason === "heartbeat-timeout" ? this.wedgedGraceMs : this.graceMs;
    const cooldown = this.cooldownsMs[Math.min(this.attemptTimestamps.length, this.cooldownsMs.length - 1)] ?? 0;
    const delayMs = baseGrace + cooldown;

    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runHealAttempt(reason);
    }, delayMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.intentionallyStopped = true;
    this.cancelTimer();
  }

  private cancelTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private pruneAttempts(now: number): void {
    const cutoff = now - this.windowMs;
    this.attemptTimestamps = this.attemptTimestamps.filter((ts) => ts >= cutoff);
  }

  private async runHealAttempt(reason: HostDisconnectReason): Promise<void> {
    if (this.stopped || this.intentionallyStopped || this.actionsInFlight > 0 || this.healingInFlight) return;
    if (this.deps.isConnected() || this.deps.isHostStarting() || this.deps.hasUpdateOrTakeoverInProgress()) return;

    this.healingInFlight = true;
    try {
      const alive = this.deps.isHostAlive();
      if (alive) {
        // Double-check live RPC reachability before treating an alive PID as wedged.
        const reachable = await this.deps.probeHostLive().catch(() => false);
        if (reachable || this.deps.isConnected()) {
          this.deps.onRecovered();
          return;
        }
      }

      if (this.stopped || this.intentionallyStopped || this.actionsInFlight > 0) return;
      if (this.deps.isConnected() || this.deps.isHostStarting() || this.deps.hasUpdateOrTakeoverInProgress()) return;

      const now = this.now();
      this.pruneAttempts(now);
      if (this.attemptTimestamps.length >= this.maxAttemptsInWindow) {
        if (!this.circuitOpen) {
          this.circuitOpen = true;
          this.deps.log(
            `[self-heal] ${this.maxAttemptsInWindow} recovery attempts within ${Math.round(this.windowMs / 60_000)}m; retrying once a minute`,
          );
        }
        this.healingInFlight = false;
        this.onUnexpectedDisconnect(reason);
        return;
      }

      const attemptNumber = this.attemptTimestamps.length + 1;
      this.attemptTimestamps.push(now);

      const kind: SelfHealKind = alive ? "wedged" : "dead";
      if (attemptNumber >= 2) {
        // Repeated unexpected failure: request a full SQLite integrity_check on next startup
        // so subtle index/page corruption that quick_check skips is automatically quarantined.
        this.deps.requestFullDbCheck();
      }
      this.deps.log(
        `[self-heal] local host ${kind === "wedged" ? "unresponsive (alive PID)" : "exited unexpectedly"} (reason=${reason}, attempt ${attemptNumber}/${this.maxAttemptsInWindow}); recovering automatically`,
      );
      await this.deps.recoverHost(kind);
      if (!this.stopped) {
        this.deps.log(`[self-heal] local host recovered automatically (attempt ${attemptNumber}/${this.maxAttemptsInWindow})`);
        this.deps.onRecovered();
      }
    } catch (error) {
      this.deps.log(
        `[self-heal] automatic recovery failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.healingInFlight = false;
    }
  }
}
