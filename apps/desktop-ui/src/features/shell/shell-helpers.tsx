import { useEffect, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { sessionDisplayState, sessionStateLabel, sessionStateMarked, sessionStateTone, type ClientStore, type Locale } from "@linkshell/client-core";
import { createStore } from "zustand/vanilla";
import {
  DESKTOP_LOCAL,
  getActiveDesktopPlatform,
  isElectronRuntime,
  type DesktopPlatform,
} from "../../bridge/desktop-bridge";
import type { SessionSummary } from "@linkshell/wire";
import {
  computerName,
  dateLocaleTag,
  engine,
  reportActionError,
  routerStore,
  thisComputerLabel,
  translateDesktop,
  useFusionState,
  useI18n,
  type Computer,
  type ComputerSessionInput,
  type Connection,
  type FusionCapabilityEnv,
  type SessionActionDialogs,
  type WorkspaceRoute,
} from "../../core";
import { useWindowVisible } from "../../core/window-visibility";
import { DesktopIcon, type DesktopIconName } from "../../icons";
import {
  StatusDot,
  type BadgeTone,
  type DialogsController,
  type StatusDotTone,
} from "../../primitives";
import "./shell-helpers.css";

export function asSessionActionDialogs(dialogs: DialogsController): SessionActionDialogs {
  return {
    confirm: (message, options) => dialogs.confirm(message, options),
    prompt: (title, initialValue, submitLabel) => dialogs.prompt(title, initialValue, submitLabel),
    choose: <T extends string>(
      message: string,
      choices: { value: T; label: string; destructive?: boolean }[],
    ) => dialogs.choose(message, choices) as Promise<T | null>,
  };
}

export function currentFusionCapabilityEnv(
  platformOverride?: DesktopPlatform,
): FusionCapabilityEnv {
  return {
    electron: isElectronRuntime(),
    localPlatform: platformOverride ?? getActiveDesktopPlatform(),
  };
}

type FallbackClientSnapshot = ReturnType<ClientStore["getState"]>;

const EMPTY_CLIENT_STORE = createStore<FallbackClientSnapshot>(
  () =>
    ({
      status: "idle",
      sessions: {},
      sessionsLoaded: false,
      notices: {},
      interactions: {},
      projects: [],
      views: {},
      open: {},
      ready: {},
      loadingEarlier: {},
      subagents: {},
      workflows: {},
      tasks: {},
      subagentViews: {},
      outbox: {},
      queueing: {},
      promptProgress: {},
      sides: {},
      archivedNextBefore: undefined,
      archivedNextBeforeId: undefined,
    }) as unknown as FallbackClientSnapshot,
);

/**
 * Safely subscribes to an optional `Connection`'s Zustand store without violating Rules of Hooks
 * when the selected computer connection is null or transitioning.
 */
export function useConnectionStore<T>(
  connection: Connection | undefined,
  selector: (state: FallbackClientSnapshot) => T,
): T {
  const store = (connection?.store ?? EMPTY_CLIENT_STORE) as ClientStore;
  return useStore(store, selector);
}

interface RetainedMetadataEntry {
  connection: Connection;
  release: () => void;
  unsub: () => void;
}

function releaseAllRetained(mapRef: Map<string, RetainedMetadataEntry>): void {
  for (const entry of mapRef.values()) {
    entry.unsub();
    entry.release();
  }
  mapRef.clear();
}

/**
 * Retains metadata-only connections for background computers when cross-computer scope is active.
 * Keeps a persistent `Map<string, RetainedMetadataEntry>` across renders so presence/naming/local
 * `computers` array updates NEVER drop `ComputerConnections` refcounts to 0 mid-flight (#74),
 * while subscribing live to every retained connection's `store` (plus `activeConnection`).
 */
export function useRetainedMetadataConnections(
  computers: readonly Computer[],
  enabled: boolean,
): Record<string, Connection> {
  const activeConnection = useStore(engine.state, (s) => s.connection);
  const retainedByKeyRef = useRef<Map<string, RetainedMetadataEntry>>(new Map());
  const mountedRef = useRef(true);
  const [map, setMap] = useState<Record<string, Connection>>({});

  useEffect(() => {
    mountedRef.current = true;
    const retainedMap = retainedByKeyRef.current;
    return () => {
      mountedRef.current = false;
      releaseAllRetained(retainedMap);
    };
  }, []);

  useEffect(() => {
    const retainedMap = retainedByKeyRef.current;
    if (!enabled || computers.length === 0) {
      if (retainedMap.size > 0) {
        releaseAllRetained(retainedMap);
      }
      // Keep the same empty object: a fresh `{}` each run re-rendered every consumer for nothing.
      setMap((current) => (Object.keys(current).length ? {} : current));
      return;
    }

    const desiredByKey = new Map<string, Computer>();
    for (const computer of computers) {
      if (computer.machine.online || computer.key === DESKTOP_LOCAL) {
        desiredByKey.set(computer.key, computer);
      }
    }

    // 1. Release + unsub only keys that went offline or were forgotten
    for (const [key, existing] of retainedMap.entries()) {
      if (!desiredByKey.has(key)) {
        existing.unsub();
        existing.release();
        retainedMap.delete(key);
      }
    }

    // 2. Acquire + subscribe only newly added online keys
    for (const [key, computer] of desiredByKey.entries()) {
      if (retainedMap.has(key)) continue;
      try {
        const retained = engine.retainComputer(computer, { metadataOnly: true });
        const unsub = retained.connection.store.subscribe((state, prev) => {
          if (!mountedRef.current) return;
          if (
            state.status !== prev.status ||
            state.sessionsLoaded !== prev.sessionsLoaded ||
            state.sessions !== prev.sessions ||
            state.projects !== prev.projects ||
            state.machine?.home !== prev.machine?.home ||
            state.archivedNextBefore !== prev.archivedNextBefore ||
            state.archivedNextBeforeId !== prev.archivedNextBeforeId
          ) {
            setMap((curr) => ({ ...curr }));
          }
        });
        retainedMap.set(key, {
          connection: retained.connection,
          release: retained.release,
          unsub,
        });
      } catch {
        // Engine may still be booting its identity in early lifecycle or standalone tests.
      }
    }

    const next: Record<string, Connection> = {};
    for (const [key, entry] of retainedMap.entries()) {
      next[key] = entry.connection;
    }
    if (activeConnection && !next[activeConnection.computer.key]) {
      next[activeConnection.computer.key] = activeConnection;
    }
    setMap(next);
  }, [computers, enabled, activeConnection]);

  // Also subscribe to activeConnection when it is not already tracked in retainedByKeyRef
  useEffect(() => {
    if (!enabled || !activeConnection) return undefined;
    const retainedEntry = retainedByKeyRef.current.get(activeConnection.computer.key);
    if (retainedEntry && retainedEntry.connection === activeConnection) {
      return undefined;
    }
    return activeConnection.store.subscribe((state, prev) => {
      if (!mountedRef.current) return;
      if (
        state.status !== prev.status ||
        state.sessionsLoaded !== prev.sessionsLoaded ||
        state.sessions !== prev.sessions ||
        state.projects !== prev.projects ||
        state.machine?.home !== prev.machine?.home ||
        state.archivedNextBefore !== prev.archivedNextBefore ||
        state.archivedNextBeforeId !== prev.archivedNextBeforeId
      ) {
        setMap((curr) => ({
          ...curr,
          [activeConnection.computer.key]: activeConnection,
        }));
      }
    });
  }, [enabled, activeConnection]);

  return map;
}

/**
 * Switches the selected computer AND synchronizes any computer-pinned active route (#73 C.1)
 * so switching back to `本机` (or another computer) from `new-session`, `session`, `screen`,
 * `fusion`, or standalone tool routes immediately updates the workspace without snapping back.
 */
export function switchToComputer(computer: Computer): void {
  engine.select(computer);
  const route = routerStore.getState().activeRoute;
  if (route.kind === "new-session") {
    if ((route.computerKey ?? DESKTOP_LOCAL) !== computer.key) {
      routerStore.getState().openNewSession(computer.key);
    }
    return;
  }
  if (
    (route.kind === "session" ||
      route.kind === "screen" ||
      route.kind === "fusion" ||
      route.kind === "terminals" ||
      route.kind === "files" ||
      route.kind === "ports" ||
      route.kind === "worktrees") &&
    route.computerKey !== computer.key
  ) {
    routerStore.getState().navigate({ kind: "home" });
  }
}

/** Opens a session on any computer, selecting that computer first so every pane agrees on it. */
export function openSessionOnComputer(computerKey: string, sessionId: string): void {
  const computer = engine.computerForKey(computerKey);
  if (computer && computer.key !== engine.state.getState().connection?.computer.key) {
    engine.select(computer);
  }
  routerStore.getState().openSession(computerKey, sessionId);
}

/**
 * History entries can outlive what they point at. Only what we can actually know is rejected:
 * a computer that is gone, or a session missing from a computer whose list has loaded.
 */
export function isRouteStillValid(route: WorkspaceRoute): boolean {
  const computerKey = "computerKey" in route ? route.computerKey : undefined;
  if (!computerKey) return true;
  const state = engine.state.getState();
  if (
    computerKey !== DESKTOP_LOCAL &&
    state.computers.length > 0 &&
    !engine.computerForKey(computerKey)
  ) {
    return false;
  }
  if (route.kind === "session") {
    const connection = state.connection;
    if (connection && connection.computer.key === computerKey) {
      const client = connection.store.getState();
      if (client.sessionsLoaded && !client.sessions[route.sessionId]) return false;
    }
  }
  return true;
}

interface SidebarSessionRef {
  computerKey: string;
  sessionId: string;
}

/**
 * The sidebar's visible session order, read from the docked sidebar so ⌘1…9 and ⇧⌘[ / ] follow
 * exactly what the user sees (collapsed groups are `inert` and skipped; pinned duplicates collapse).
 * When the sidebar is collapsed or unmounted (e.g. fullscreen / collapsed rail), falls back to
 * the live session data ordered by active status and recency so keyboard navigation always works.
 */
export function visibleSidebarSessions(root: ParentNode = document): SidebarSessionRef[] {
  const rows = root.querySelectorAll<HTMLElement>(
    ".desktop-sidebar .tree-session[data-row-session-id]",
  );
  const seen = new Set<string>();
  const result: SidebarSessionRef[] = [];
  for (const row of rows) {
    if (row.closest("[inert]")) continue;
    const sessionId = row.dataset.rowSessionId;
    const computerKey = row.dataset.computerKey;
    if (!sessionId || !computerKey) continue;
    const id = `${computerKey}\n${sessionId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    result.push({ computerKey, sessionId });
  }
  if (result.length > 0) return result;

  // Data-driven fallback when the sidebar DOM is collapsed or hidden.
  const conn = engine.state.getState().connection;
  if (!conn) return result;
  const computerKey = conn.computer.key;
  const sessions = Object.values(conn.store.getState().sessions ?? {}).filter((s) => !s.archived);
  sessions.sort((a, b) => {
    const aActive = a.pendingPermissions > 0 ? 2 : a.state === "running" ? 1 : 0;
    const bActive = b.pendingPermissions > 0 ? 2 : b.state === "running" ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return sessionRecency(b) - sessionRecency(a);
  });
  for (const session of sessions) {
    result.push({ computerKey, sessionId: session.id });
  }
  return result;
}

/** Reports a failed user action through the shell's notice host, in words rather than RPC codes. */
export function reportShellError(error: unknown, locale?: Locale): void {
  reportActionError(error, locale);
}

/** Re-renders once a minute so relative times ("3 分钟前") do not freeze. */
export function useMinuteTick(): number {
  const [tick, setTick] = useState(0);
  const windowVisible = useWindowVisible();
  useEffect(() => {
    if (!windowVisible) return undefined;
    setTick((value) => value + 1); // catch up on what changed while hidden
    const timer = setInterval(() => setTick((value) => value + 1), 60_000);
    return () => clearInterval(timer);
  }, [windowVisible]);
  return tick;
}

type SessionActivity =
  | { kind: "waiting"; label: string }
  | { kind: "running"; label: string }
  | { kind: "danger"; label: string }
  | { kind: "neutral"; label: string }
  | undefined;

/**
 * One source for the status dot and pill, so sidebar rows and the home hub never disagree, and
 * the phone's rule (client-core `sessionDisplayState`): waiting, running and failed in colour;
 * offline (gone, unconfirmed, or on a computer that can't be reached) as a grey dot; idle as
 * nothing. The pill is only for the coloured states.
 */
export function sessionActivity(session: SessionSummary, locale: Locale, online = true): SessionActivity {
  const state = sessionDisplayState(session, { reachable: online });
  if (!sessionStateMarked(state)) return undefined;
  return { kind: sessionStateTone(state), label: sessionStateLabel(state, locale) };
}

type SessionListState = "ready" | "loading" | "offline";

/**
 * What an empty session list actually means: still connecting, a computer that is away, or truly
 * nothing yet. Without this the sidebar claims "no sessions" while it is merely connecting.
 */
export function sessionListState(
  computer: Computer | undefined,
  status: string,
  sessionsLoaded: boolean,
): SessionListState {
  if (sessionsLoaded) return "ready";
  if (!computer && status === "idle") return "ready";
  if (computer && computer.key !== DESKTOP_LOCAL && !computer.machine.online) return "offline";
  if (status === "stopped") return "offline";
  return "loading";
}

export function sessionRecency(session: SessionSummary): number {
  return session.updatedAt ?? session.createdAt;
}

export function buildComputerSessionInputs(
  computers: readonly Computer[],
  activeConnection: Connection | undefined,
  retainedMap: Record<string, Connection>,
  names: Record<string, string>,
  locale: Locale,
): ComputerSessionInput[] {
  return computers.map((comp) => {
    const conn =
      comp.key === activeConnection?.computer.key
        ? activeConnection
        : retainedMap[comp.key];
    const state = conn?.store.getState();
    const isLocal = comp.key === DESKTOP_LOCAL;
    const online = Boolean(
      comp.machine.online || isLocal || state?.status === "online",
    );
    const loaded = Boolean(state?.sessionsLoaded);
    return {
      key: comp.key,
      isLocal,
      online,
      loaded,
      orderLabel: displayComputerName(comp, names, locale),
      homeDir: state?.machine?.home,
      projects: state?.projects ?? [],
      sessions: state ? Object.values(state.sessions) : [],
    };
  });
}

export function isLocalComputer(computer: Computer | undefined): boolean {
  return Boolean(computer && computer.key === DESKTOP_LOCAL);
}

export function computerPlatformIcon(platform?: string): DesktopIconName {
  if (!platform) return "computer-pc";
  const lower = platform.toLowerCase();
  if (lower.includes("darwin") || lower.includes("mac")) return "computer-mac";
  if (lower.includes("win")) return "computer-pc";
  if (lower.includes("linux")) return "computer-linux";
  return "computer-pc";
}

export function formatPlatformLabel(platform?: string): string {
  if (!platform) return "";
  const lower = platform.trim().toLowerCase();
  if (!lower || lower === "unknown") return "";
  if (lower.includes("darwin") || lower.includes("mac")) return "macOS";
  if (lower.includes("win")) return "Windows";
  if (lower.includes("linux")) return "Linux";
  return platform;
}

export function shortenHomePath(pathValue: string, homeDir?: string): string {
  if (!pathValue) return "";
  if (homeDir) {
    const cleanHome = homeDir.replace(/[\\/]+$/, "");
    if (cleanHome) {
      const isWin = /^[A-Za-z]:/.test(cleanHome) || cleanHome.startsWith("\\\\");
      const matches = isWin
        ? pathValue.toLowerCase() === cleanHome.toLowerCase() ||
          pathValue.toLowerCase().startsWith(`${cleanHome.toLowerCase()}/`) ||
          pathValue.toLowerCase().startsWith(`${cleanHome.toLowerCase()}\\`)
        : pathValue === cleanHome || pathValue.startsWith(`${cleanHome}/`);
      if (matches) {
        const rest = pathValue.slice(cleanHome.length);
        return rest ? `~${rest}` : "~";
      }
    }
  }
  const unixMatch = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(pathValue);
  if (unixMatch) {
    return `~${unixMatch[1] ?? ""}`;
  }
  const winMatch = /^[A-Za-z]:[\\/]Users[\\/][^\\/]+([\\/].*)?$/i.exec(pathValue);
  if (winMatch) {
    return `~${winMatch[1] ?? ""}`;
  }
  return pathValue;
}

export function relativeSubdirLabel(projectRoot: string, cwd: string): string | undefined {
  const cleanRoot = projectRoot.replace(/[\\/]+$/, "");
  const cleanCwd = cwd.replace(/[\\/]+$/, "");
  if (!cleanCwd || cleanCwd === cleanRoot) return undefined;
  const isWin =
    /^(?:[A-Za-z]:(?:[\\/]|$)|\\\\)/.test(cleanRoot) ||
    /^(?:[A-Za-z]:(?:[\\/]|$)|\\\\)/.test(cleanCwd);
  if (isWin) {
    const normRoot = cleanRoot.replace(/\\/g, "/").toLowerCase();
    const normCwd = cleanCwd.replace(/\\/g, "/").toLowerCase();
    if (normCwd === normRoot) return undefined;
    if (normRoot && normCwd.startsWith(`${normRoot}/`)) {
      return cleanCwd.slice(cleanRoot.length + 1);
    }
    return folderBasename(cleanCwd);
  }
  if (cleanRoot && (cleanCwd.startsWith(`${cleanRoot}/`) || cleanCwd.startsWith(`${cleanRoot}\\`))) {
    return cleanCwd.slice(cleanRoot.length + 1);
  }
  return folderBasename(cleanCwd);
}

export function formatSessionCountLabel(count: number, locale: Locale = "zh"): string {
  return count === 1
    ? translateDesktop(locale, "desktop.shell.sessionCountOne")
    : translateDesktop(locale, "desktop.shell.sessionCount", { count });
}

export function formatProjectCountLabel(count: number, locale: Locale = "zh"): string {
  return count === 1
    ? translateDesktop(locale, "desktop.shell.projectCountOne")
    : translateDesktop(locale, "desktop.shell.projectCount", { count });
}

export function displayComputerName(
  computer: Computer | undefined,
  names: Record<string, string>,
  locale: Locale,
): string {
  if (!computer) return thisComputerLabel(locale);
  if (computer.key === DESKTOP_LOCAL) {
    const custom = computerName(computer, names);
    if (custom && custom !== "本机" && custom !== "This Mac" && custom !== "This PC") {
      return custom;
    }
    return thisComputerLabel(locale);
  }
  return computerName(computer, names);
}

export type ConnectionStatusKind =
  | "online"
  | "connecting"
  | "locked"
  | "offline"
  | "error";

export interface ConnectionStatusPresentation {
  kind: ConnectionStatusKind;
  /** True while connecting, reconnecting, or starting (render spinner + secondary ink, never waiting/running dot). */
  spinning: boolean;
  /** StatusDot tone when not spinning; omitted while spinning so only the spinner renders. */
  dotTone?: StatusDotTone;
  /** Canonical Badge tone (`neutral` while connecting so it uses calm secondary ink). */
  badgeTone: BadgeTone;
  /** Canonical Badge icon (`spinner` while connecting). */
  badgeIcon?: DesktopIconName;
  ink: "ok" | "secondary" | "waiting" | "danger" | "muted";
}

/**
 * Resolves the truthful header/switcher connection status for the active computer so neither
 * ComputerSwitcher nor WorkspaceTopBar ever spins forever when local Host is stopped/unreachable
 * or when a remote computer is offline in gateway presence, and never fakes green "online" before
 * HostLink has actually connected.
 */
export function resolveActiveComputerConnectionStatus(params: {
  activeComputer: Computer | undefined;
  linkStatus: string | undefined;
  locked?: boolean;
  localHost?: {
    status?: string;
    starting?: boolean;
    busy?: boolean;
  };
}): "locked" | "connecting" | "online" | "error" | "offline" {
  const { activeComputer, linkStatus, locked, localHost } = params;
  if (locked || linkStatus === "locked") return "locked";
  if (!activeComputer) return "offline";

  if (activeComputer.key === DESKTOP_LOCAL) {
    if (linkStatus === "online") return "online";
    if (localHost?.starting || localHost?.busy || localHost?.status === "starting") return "connecting";
    if (localHost?.status === "stopped") return "offline";
    if (localHost?.status === "unreachable") return "error";
    if (linkStatus === "connecting" || linkStatus === "reconnecting") return "connecting";
    return "offline";
  }

  if (linkStatus === "online") return "online";
  if (activeComputer.machine.online === false) return "offline";
  if (linkStatus === "connecting" || linkStatus === "reconnecting") return "connecting";
  return "offline";
}

/**
 * Unified connection & local host status semantics shared across LocalHostCapsule,
 * WorkspaceTopBar, ComputerSwitcher, and SystemOverviewPage:
 * - online / running / connected -> ok green dot
 * - connecting / reconnecting / starting -> spinner icon + secondary neutral ink (`--ls-fg-2`)
 * - locked -> waiting amber dot
 * - unreachable / error -> danger dot
 * - offline / stopped / idle -> neutral grey dot
 */
export function connectionStatusPresentation(
  status: string | undefined,
): ConnectionStatusPresentation {
  switch (status) {
    case "online":
    case "running":
    case "connected":
      return {
        kind: "online",
        spinning: false,
        dotTone: "ok",
        badgeTone: "ok",
        ink: "ok",
      };
    case "connecting":
    case "reconnecting":
    case "starting":
      return {
        kind: "connecting",
        spinning: true,
        dotTone: undefined,
        badgeTone: "neutral",
        badgeIcon: "spinner",
        ink: "secondary",
      };
    case "locked":
      return {
        kind: "locked",
        spinning: false,
        dotTone: "waiting",
        badgeTone: "waiting",
        ink: "waiting",
      };
    case "unreachable":
    case "error":
    case "danger":
      return {
        kind: "error",
        spinning: false,
        dotTone: "danger",
        badgeTone: "danger",
        ink: "danger",
      };
    default:
      return {
        kind: "offline",
        spinning: false,
        dotTone: "offline",
        badgeTone: "neutral",
        ink: "muted",
      };
  }
}

export function ConnectionStatusGlyph({
  status,
  size = "sm",
  className,
}: {
  status: string | undefined;
  size?: "sm" | "md";
  className?: string;
}) {
  const pres = connectionStatusPresentation(status);
  if (pres.spinning) {
    return (
      <DesktopIcon
        name="spinner"
        size="xs"
        className={className ? `ls-conn-spinner ${className}` : "ls-conn-spinner"}
      />
    );
  }
  return (
    <StatusDot
      tone={pres.dotTone ?? "offline"}
      size={size}
      className={className}
    />
  );
}

interface RouteBadgeDescriptor {
  label: string;
  icon: DesktopIconName;
  tone: BadgeTone;
}

export function connectionRouteBadge(
  computer: Computer | undefined,
  directState?: string,
  locale: Locale = "zh",
): RouteBadgeDescriptor {
  if (!computer || computer.key === DESKTOP_LOCAL) {
    return {
      label: translateDesktop(locale, "desktop.shell.routeLocal"),
      icon: "host-daemon",
      tone: "neutral",
    };
  }
  if (
    directState === "connected" ||
    directState === "lan" ||
    computer.lanReachable ||
    computer.gateway === "direct" ||
    computer.gateway.startsWith("ws://127.")
  ) {
    return {
      label: translateDesktop(locale, "desktop.shell.routeDirect"),
      icon: "direct-p2p",
      tone: "ok",
    };
  }
  return {
    label: translateDesktop(locale, "desktop.shell.routeRelay"),
    icon: "gateway-relay",
    tone: "neutral",
  };
}

export function formatRelativeTimestamp(timestamp: number | undefined, locale: Locale = "zh"): string {
  if (!timestamp || !Number.isFinite(timestamp)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return translateDesktop(locale, "desktop.shell.justNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return translateDesktop(locale, "desktop.shell.minutesAgo", { count: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return translateDesktop(locale, "desktop.shell.hoursAgo", { count: diffHr });
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return translateDesktop(locale, "desktop.shell.daysAgo", { count: diffDay });
  return new Date(timestamp).toLocaleDateString(dateLocaleTag(locale));
}

export function folderBasename(pathValue: string): string {
  const trimmed = pathValue.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) || trimmed : trimmed;
}

export interface ShellRenderSlots {
  renderSessionWorkspace?: (props: { computerKey: string; sessionId: string }) => ReactNode;
  renderNewSessionWorkspace?: (props: { computerKey: string; initialCwd?: string }) => ReactNode;
  renderSessionHeaderActions?: (props: { computerKey: string; sessionId: string }) => ReactNode;
  renderInspector?: (props: {
    computerKey: string;
    sessionId?: string;
    cwd?: string;
    visible?: boolean;
  }) => ReactNode;
  renderBottomTerminal?: (props: {
    computerKey: string;
    sessionId?: string;
    cwd?: string;
  }) => ReactNode;
  renderStandaloneTool?: (props: {
    mode: "terminals" | "files" | "ports" | "worktrees";
    computerKey: string;
  }) => ReactNode;
  renderFusionWorkspace?: (props: { computerKey: string }) => ReactNode;
  renderRemoteScreenWorkspace?: (props: { computerKey: string }) => ReactNode;
  renderFusionStatusBadge?: (props: { computerKey: string; onClick?: () => void }) => ReactNode;
  renderFusionQuickTrigger?: (props: { computerKey: string; compact?: boolean }) => ReactNode;
  onOpenLocalPairingQr?: () => void;
}

/**
 * Default shell-level Fusion Status Badge used when `renderFusionStatusBadge` slot is not injected
 * (e.g. standalone shell unit tests) — reads live `fusionStore`.
 */
export function DefaultFusionStatusBadge({
  computerKey,
  onClick,
}: {
  computerKey: string;
  onClick?: () => void;
}) {
  const state = useFusionState(computerKey);
  const { t } = useI18n();
  if (state.phase === "idle" && !state.connected) return null;

  const windowTotal = Object.values(state.windowCounts).reduce((sum, count) => sum + count, 0);
  const handleClick = onClick ?? (() => routerStore.getState().openFusion(computerKey));

  return (
    <button
      type="button"
      data-phase={state.phase}
      className="shell-fusion-badge"
      onClick={handleClick}
    >
      {state.phase === "starting" ? (
        <DesktopIcon name="spinner" size="xs" className="ls-conn-spinner" />
      ) : (
        <StatusDot
          tone={
            state.phase === "connected"
              ? "ok"
              : state.phase === "error"
                ? "danger"
                : "neutral"
          }
          size="sm"
        />
      )}
      <DesktopIcon name="fusion-mode" size="xs" />
      <span>
        {state.phase === "starting"
          ? t("desktop.fusion.starting")
          : state.phase === "error"
            ? t("desktop.fusion.title")
            : windowTotal > 0
              ? `${t("desktop.fusion.title")} · ${t("desktop.fusion.windowCount", { count: windowTotal })}`
              : t("desktop.fusion.title")}
      </span>
    </button>
  );
}
