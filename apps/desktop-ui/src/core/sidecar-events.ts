import { createStore } from "zustand/vanilla";
import {
  DESKTOP_RESUME_EVENT,
  DESKTOP_VISIBILITY_EVENT,
  desktopFetch,
  getShellVisible,
  hasSidecarTransport,
  isElectronDesktop,
  openDesktopEventStream,
  type DesktopEventStreamHandle,
  type DesktopEventStreamHandlers,
} from "../bridge/desktop-bridge";
import type { DesktopSnapshot } from "./management-store";
import type { BootstrappedComputer, DesktopSidecarAccount } from "./storage";

export interface SidecarLoginEvent {
  state: "pending" | "authorize" | "done" | "cancelled" | "error";
  method?: string;
  url?: string;
  error?: string;
}

export interface SidecarEventListener {
  onSnapshot?: (snapshot: DesktopSnapshot) => void;
  onLocal?: (computer: BootstrappedComputer | undefined) => void;
  onAccount?: (account: DesktopSidecarAccount) => void;
  onLogin?: (event: SidecarLoginEvent) => void;
  onPairingDone?: (device: { id: string; name: string }) => void;
  onConnectionChange?: (connected: boolean) => void;
  onHostMutated?: () => void;
}

export interface SidecarSharedState {
  connected: boolean;
  revision: number;
  snapshotRevision: number;
  localRevision: number;
  accountRevision: number;
  snapshot?: DesktopSnapshot;
  localComputer?: BootstrappedComputer;
  localKnown: boolean;
  account?: DesktopSidecarAccount;
}

export interface SidecarFallbackPollResult {
  snapshot?: DesktopSnapshot;
  localComputer?: BootstrappedComputer;
  hasLocal?: boolean;
  account?: DesktopSidecarAccount;
}

export interface SidecarStateCoordinatorOptions {
  canConnect?: () => boolean;
  isVisible?: () => boolean;
  openStream?: (
    path: string,
    handlers: DesktopEventStreamHandlers,
  ) => DesktopEventStreamHandle;
  pollFallback?: () => Promise<SidecarFallbackPollResult>;
  fastPollMs?: number;
  idlePollMs?: number;
  attachWindowListeners?: boolean;
}

const RECONNECT_DELAYS_MS = [500, 1_000, 2_000, 5_000] as const;
const DEFAULT_FAST_POLL_MS = 5_000;
const DEFAULT_IDLE_POLL_MS = 30_000;

const INITIAL_SIDECAR_STATE: SidecarSharedState = {
  connected: false,
  revision: 0,
  snapshotRevision: 0,
  localRevision: 0,
  accountRevision: 0,
  snapshot: undefined,
  localComputer: undefined,
  localKnown: false,
  account: undefined,
};

function defaultVisible(): boolean {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return false;
  }
  return getShellVisible();
}

function cleanAccount(raw: DesktopSidecarAccount): DesktopSidecarAccount {
  const out: DesktopSidecarAccount = {};
  if (typeof raw.userId === "string" && raw.userId) out.userId = raw.userId;
  if (typeof raw.email === "string" && raw.email) out.email = raw.email;
  if (typeof raw.accessToken === "string" && raw.accessToken) out.accessToken = raw.accessToken;
  return out;
}

async function defaultFallbackPoll(): Promise<SidecarFallbackPollResult> {
  if (!hasSidecarTransport()) return {};
  const [snapRes, localRes, accountRes] = await Promise.allSettled([
    desktopFetch<DesktopSnapshot>("/desktop/snapshot"),
    desktopFetch<{ computer?: BootstrappedComputer }>("/desktop/local"),
    desktopFetch<DesktopSidecarAccount>("/desktop/account"),
  ]);
  return {
    ...(snapRes.status === "fulfilled" ? { snapshot: snapRes.value } : {}),
    ...(localRes.status === "fulfilled"
      ? { localComputer: localRes.value.computer, hasLocal: true }
      : {}),
    ...(accountRes.status === "fulfilled" ? { account: accountRes.value } : {}),
  };
}

/**
 * Single sidecar state coordinator shared by `management-store` and `DesktopEngine`:
 * - Owns ONE `/desktop/events` SSE stream feeding shared `{ revision, snapshot, localComputer, account }`.
 * - Enforces monotonic `revision` ordering so stale responses can never overwrite newer pushes.
 * - Owns ONE adaptive fallback poller that runs ONLY while SSE is disconnected and the window is visible.
 */
export class SidecarStateCoordinator {
  readonly store = createStore<SidecarSharedState>(() => ({ ...INITIAL_SIDECAR_STATE }));

  private readonly listeners = new Set<SidecarEventListener>();
  private readonly canConnectFn: () => boolean;
  private readonly isVisibleFn: () => boolean;
  private readonly openStreamFn: (
    path: string,
    handlers: DesktopEventStreamHandlers,
  ) => DesktopEventStreamHandle;
  private readonly pollFallbackFn: () => Promise<SidecarFallbackPollResult>;
  private readonly fastPollMs: number;
  private readonly idlePollMs: number;
  private readonly shouldAttachWindowListeners: boolean;

  private active = false;
  private attempt = 0;
  private handle?: DesktopEventStreamHandle;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private fallbackTimer?: ReturnType<typeof setTimeout>;
  private fallbackInFlight?: Promise<void>;
  private fastFallbackCount = 0;
  private windowListenersAttached = false;

  constructor(options: SidecarStateCoordinatorOptions = {}) {
    this.canConnectFn =
      options.canConnect ?? (() => isElectronDesktop && hasSidecarTransport());
    this.isVisibleFn = options.isVisible ?? defaultVisible;
    this.openStreamFn = options.openStream ?? openDesktopEventStream;
    this.pollFallbackFn = options.pollFallback ?? defaultFallbackPoll;
    this.fastPollMs = options.fastPollMs ?? DEFAULT_FAST_POLL_MS;
    this.idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
    this.shouldAttachWindowListeners = options.attachWindowListeners !== false;
  }

  get connected(): boolean {
    return this.store.getState().connected;
  }

  start(): void {
    if (this.active) return;
    if (!this.canConnectFn()) return;
    this.active = true;
    this.attempt = 0;
    this.attachWindowListeners();
    this.connectNow();
  }

  stop(): void {
    this.active = false;
    this.clearTimers();
    const current = this.handle;
    this.handle = undefined;
    current?.close();
    this.setConnected(false);
    this.detachWindowListeners();
  }

  resetForTests(): void {
    this.stop();
    this.listeners.clear();
    this.fastFallbackCount = 0;
    this.fallbackInFlight = undefined;
    this.store.setState({ ...INITIAL_SIDECAR_STATE }, true);
  }

  subscribe(listener: SidecarEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Requests faster fallback polling (only used while SSE is disconnected). */
  acquireFastFallback(): () => void {
    this.fastFallbackCount++;
    if (this.active && !this.connected) {
      this.scheduleFallbackPoll(true);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.fastFallbackCount = Math.max(0, this.fastFallbackCount - 1);
      if (this.active && !this.connected) {
        this.scheduleFallbackPoll(false);
      }
    };
  }

  /** Commits a snapshot if its revision is strictly newer than the last applied snapshot revision. */
  applySnapshot(snapshot: DesktopSnapshot): boolean {
    const rev = typeof snapshot.revision === "number" ? snapshot.revision : undefined;
    const current = this.store.getState();
    if (rev !== undefined && rev <= current.snapshotRevision) {
      return false;
    }
    const nextSnapshotRevision = rev ?? current.snapshotRevision;
    const nextRevision = Math.max(current.revision, nextSnapshotRevision);
    this.store.setState({
      revision: nextRevision,
      snapshotRevision: nextSnapshotRevision,
      snapshot,
    });
    for (const listener of this.listeners) {
      listener.onSnapshot?.(snapshot);
    }
    return true;
  }

  applyLocal(computer: BootstrappedComputer | undefined, rev?: number): boolean {
    const current = this.store.getState();
    if (rev !== undefined && rev <= current.localRevision) {
      return false;
    }
    const nextLocalRevision = rev ?? current.localRevision;
    const nextRevision = Math.max(current.revision, nextLocalRevision);
    this.store.setState({
      revision: nextRevision,
      localRevision: nextLocalRevision,
      localComputer: computer,
      localKnown: true,
    });
    for (const listener of this.listeners) {
      listener.onLocal?.(computer);
    }
    return true;
  }

  applyAccount(account: DesktopSidecarAccount, rev?: number): boolean {
    const current = this.store.getState();
    if (rev !== undefined && rev <= current.accountRevision) {
      return false;
    }
    const sanitized = cleanAccount(account);
    const nextAccountRevision = rev ?? current.accountRevision;
    const nextRevision = Math.max(current.revision, nextAccountRevision);
    this.store.setState({
      revision: nextRevision,
      accountRevision: nextAccountRevision,
      account: sanitized,
    });
    for (const listener of this.listeners) {
      listener.onAccount?.(sanitized);
    }
    return true;
  }

  /** Direct host-mutation notification (replaces window `DESKTOP_HOST_EVENT` ping-pong). */
  notifyHostMutated(): void {
    for (const listener of this.listeners) {
      listener.onHostMutated?.();
    }
  }

  /** Triggers one coalesced fallback poll (used when SSE is offline). */
  runFallbackPollNow(): Promise<void> {
    if (!this.active || this.connected) return Promise.resolve();
    if (this.fallbackInFlight) return this.fallbackInFlight;
    const task = this.pollFallbackFn()
      .then((result) => {
        if (!this.active) return;
        if (result.snapshot) this.applySnapshot(result.snapshot);
        if (result.hasLocal) this.applyLocal(result.localComputer);
        if (result.account) this.applyAccount(result.account);
      })
      .catch(() => {
        // Fallback polling stays silent; SSE reconnect continues independently.
      })
      .finally(() => {
        if (this.fallbackInFlight === task) {
          this.fallbackInFlight = undefined;
        }
      });
    this.fallbackInFlight = task;
    return task;
  }

  private clearTimers(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.stopFallbackPoll();
  }

  private stopFallbackPoll(): void {
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = undefined;
    }
  }

  private scheduleFallbackPoll(immediate: boolean): void {
    this.stopFallbackPoll();
    if (!this.active || this.connected || !this.isVisibleFn()) return;
    if (immediate) {
      void this.runFallbackPollNow();
    }
    const interval = this.fastFallbackCount > 0 ? this.fastPollMs : this.idlePollMs;
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = undefined;
      if (!this.active || this.connected) return;
      if (this.isVisibleFn()) {
        void this.runFallbackPollNow().finally(() => {
          if (this.active && !this.connected) {
            this.scheduleFallbackPoll(false);
          }
        });
      }
    }, interval);
  }

  private setConnected(next: boolean): void {
    if (this.store.getState().connected === next) return;
    this.store.setState({ connected: next });
    if (next) {
      this.stopFallbackPoll();
    } else if (this.active) {
      this.scheduleFallbackPoll(false);
    }
    for (const listener of this.listeners) {
      listener.onConnectionChange?.(next);
    }
  }

  private handleEvent(event: string, data: unknown): void {
    if (!data || typeof data !== "object") return;
    switch (event) {
      case "snapshot": {
        this.applySnapshot(data as DesktopSnapshot);
        break;
      }
      case "local": {
        const payload = data as { computer?: BootstrappedComputer | null; revision?: unknown };
        const rev = typeof payload.revision === "number" ? payload.revision : undefined;
        this.applyLocal(payload.computer ?? undefined, rev);
        break;
      }
      case "account": {
        const payload = data as DesktopSidecarAccount & { revision?: unknown };
        const rev = typeof payload.revision === "number" ? payload.revision : undefined;
        this.applyAccount(payload, rev);
        break;
      }
      case "login": {
        const loginEvent = data as SidecarLoginEvent;
        for (const listener of this.listeners) listener.onLogin?.(loginEvent);
        break;
      }
      case "pairing.done": {
        const device = (data as { device?: { id?: unknown; name?: unknown } }).device;
        if (device && typeof device.id === "string" && typeof device.name === "string") {
          for (const listener of this.listeners) {
            listener.onPairingDone?.({ id: device.id, name: device.name });
          }
        }
        break;
      }
    }
  }

  private scheduleReconnect(): void {
    if (!this.active || this.retryTimer) return;
    const delay = RECONNECT_DELAYS_MS[Math.min(this.attempt++, RECONNECT_DELAYS_MS.length - 1)]!;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.connectNow();
    }, delay);
  }

  private connectNow(): void {
    if (!this.active || this.handle) return;
    if (!this.canConnectFn()) return;
    const stream = this.openStreamFn("/desktop/events", {
      onOpen: () => {
        if (this.handle !== stream) return;
        this.attempt = 0;
        this.setConnected(true);
      },
      onEvent: (event, data) => {
        if (this.handle !== stream) return;
        this.handleEvent(event, data);
      },
      onClose: () => {
        if (this.handle !== stream) return;
        this.handle = undefined;
        this.setConnected(false);
        this.scheduleReconnect();
        this.scheduleFallbackPoll(false);
      },
    });
    this.handle = stream;
  }

  private reconnectIfDisconnected(): void {
    if (!this.active) return;
    if (this.connected && this.handle) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.attempt = 0;
    this.connectNow();
    if (!this.connected && this.isVisibleFn()) {
      this.scheduleFallbackPoll(true);
    }
  }

  private readonly onWindowResume = () => {
    this.reconnectIfDisconnected();
  };

  private readonly onWindowOnline = () => {
    this.reconnectIfDisconnected();
  };

  private readonly onWindowVisibility = (event?: Event) => {
    const detail = (event as CustomEvent<{ visible?: boolean }> | undefined)?.detail;
    const visible = detail ? detail.visible !== false : this.isVisibleFn();
    if (visible) {
      this.reconnectIfDisconnected();
    } else {
      this.stopFallbackPoll();
    }
  };

  private attachWindowListeners(): void {
    if (!this.shouldAttachWindowListeners || this.windowListenersAttached || typeof window === "undefined") {
      return;
    }
    this.windowListenersAttached = true;
    window.addEventListener(DESKTOP_RESUME_EVENT, this.onWindowResume);
    window.addEventListener(DESKTOP_VISIBILITY_EVENT, this.onWindowVisibility);
    window.addEventListener("online", this.onWindowOnline);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onWindowVisibility);
    }
  }

  private detachWindowListeners(): void {
    if (!this.windowListenersAttached || typeof window === "undefined") return;
    this.windowListenersAttached = false;
    window.removeEventListener(DESKTOP_RESUME_EVENT, this.onWindowResume);
    window.removeEventListener(DESKTOP_VISIBILITY_EVENT, this.onWindowVisibility);
    window.removeEventListener("online", this.onWindowOnline);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onWindowVisibility);
    }
  }
}

export const sidecarStateCoordinator = new SidecarStateCoordinator();
export const sidecarState = sidecarStateCoordinator.store;

export function startSidecarEvents(): void {
  sidecarStateCoordinator.start();
}

export function stopSidecarEvents(): void {
  sidecarStateCoordinator.stop();
}

export function isSidecarEventsConnected(): boolean {
  return sidecarStateCoordinator.connected;
}

export function subscribeSidecarEvents(listener: SidecarEventListener): () => void {
  return sidecarStateCoordinator.subscribe(listener);
}

export function acquireSidecarFastFallback(): () => void {
  return sidecarStateCoordinator.acquireFastFallback();
}

export function resetSidecarEventsForTests(): void {
  sidecarStateCoordinator.resetForTests();
}
