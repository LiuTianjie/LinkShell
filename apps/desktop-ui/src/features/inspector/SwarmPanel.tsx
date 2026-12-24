import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
} from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  RPC_METHOD_NOT_FOUND,
  RpcError,
  type MethodResult,
  type SubagentInfo,
  type SwarmMember,
  type SwarmPost,
  type SwarmScreenshot,
  type SwarmSnapshot,
} from "@linkshell/wire";
import type { Connection } from "../../core/connections";
import { DesktopIcon, SubagentGlyph } from "../../icons";
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  Select,
  Skeleton,
  StatusDot,
  Switch,
  Tab,
  TabList,
  Tabs,
  showToast,
  type BadgeTone,
  type StatusDotTone,
} from "../../primitives";
import { getResolvedTheme } from "../../theme";
import {
  ImageLightboxDialog,
  type LightboxImage,
} from "../session/ImageLightboxDialog";
import { MarkdownView } from "../session/MarkdownView";
import { useInspectorI18n } from "./i18n-inspector";
import { openSubagentInInspector } from "./inspector-tabs-store";
import {
  buildSwarmThreadGroups,
  computeHiveLayout,
  computeMentionsLayout,
  deriveSwarmAtSeq,
  extractAllScreenshots,
  extractPostSeqReferences,
  formatMemberWorkspace,
  formatSwarmPostTime,
  generateSwarmGraphSvg,
  mergeSwarmSnapshot,
  swarmMemberToneIndex,
  type DerivedSwarmAtSeq,
  type SwarmGraphMode,
  type SwarmMemberAtSeq,
} from "./swarm-graph";

type SwarmViewKey = "overview" | "board" | "members" | "graph";
type SwarmTagFilter = "all" | "done" | "stall" | "blocked" | "quota";
type PlaybackSpeed = 0.5 | 1 | 2;

const POLL_INTERVAL_MS = 2000;
const LONG_POST_CHAR_THRESHOLD = 340;
const LONG_POST_LINE_THRESHOLD = 5;

export interface SwarmDiscoveryEntry {
  status: "idle" | "loading" | "found" | "none" | "unsupported";
  snapshot: SwarmSnapshot | null;
  probedWithSignal: boolean;
}

interface SwarmDiscoveryState {
  byScope: Record<string, SwarmDiscoveryEntry>;
  unsupportedComputers: Record<string, boolean>;
}

const DEFAULT_DISCOVERY_ENTRY: SwarmDiscoveryEntry = {
  status: "idle",
  snapshot: null,
  probedWithSignal: false,
};

export const swarmDiscoveryStore = createStore<SwarmDiscoveryState>(() => ({
  byScope: {},
  unsupportedComputers: {},
}));

const inFlightProbes = new Map<string, Promise<void>>();

function swarmScopeKey(computerKey: string, sessionId: string): string {
  return `${computerKey || "default"}::${sessionId}`;
}

export function resetSwarmDiscoveryForTests(): void {
  inFlightProbes.clear();
  swarmDiscoveryStore.setState({
    byScope: {},
    unsupportedComputers: {},
  });
}

export function isSwarmUnsupportedError(error: unknown): boolean {
  if (error instanceof RpcError) {
    return (
      error.code === RPC_METHOD_NOT_FOUND ||
      error.appCode === "host_outdated" ||
      error.appCode === "not_supported"
    );
  }
  if (typeof error === "object" && error !== null) {
    const rec = error as { code?: unknown; appCode?: unknown };
    if (rec.code === RPC_METHOD_NOT_FOUND) return true;
    if (rec.appCode === "host_outdated" || rec.appCode === "not_supported") {
      return true;
    }
  }
  return false;
}

export async function callLoadSwarm(
  connection: Connection,
  sessionId: string,
  options?: { afterSeq?: number; postSeq?: number; screenshotPath?: string },
): Promise<MethodResult<"sessions.swarm">> {
  const storeState = connection.store.getState();
  if (typeof storeState.loadSwarm === "function") {
    return await storeState.loadSwarm(sessionId, options);
  }
  const result = await connection.link.call("sessions.swarm", {
    sessionId,
    ...options,
  });
  return result ?? { swarm: null };
}

export function updateSwarmDiscoverySnapshot(
  computerKey: string,
  sessionId: string,
  incoming: SwarmSnapshot | null,
): SwarmSnapshot | null {
  const key = swarmScopeKey(computerKey, sessionId);
  let nextSnapshot: SwarmSnapshot | null = null;
  swarmDiscoveryStore.setState((state) => {
    const existing = state.byScope[key];
    nextSnapshot = incoming
      ? mergeSwarmSnapshot(existing?.snapshot ?? null, incoming)
      : null;
    return {
      byScope: {
        ...state.byScope,
        [key]: {
          status: nextSnapshot ? "found" : "none",
          snapshot: nextSnapshot,
          probedWithSignal: existing?.probedWithSignal ?? false,
        },
      },
    };
  });
  return nextSnapshot;
}

export function markSwarmComputerUnsupported(
  computerKey: string,
  sessionId?: string,
): void {
  const owner = computerKey || "default";
  swarmDiscoveryStore.setState((state) => ({
    unsupportedComputers: {
      ...state.unsupportedComputers,
      [owner]: true,
    },
    ...(sessionId
      ? {
          byScope: {
            ...state.byScope,
            [swarmScopeKey(owner, sessionId)]: {
              status: "unsupported",
              snapshot: null,
              probedWithSignal: true,
            },
          },
        }
      : {}),
  }));
}

export interface UseSwarmDiscoveryParams {
  computerKey: string;
  sessionId?: string;
  connection?: Connection;
  online: boolean;
  sessionAgent?: string;
  viewTurnMode?: string;
  hasSwarmSubagent?: boolean;
}

export function useSwarmDiscovery({
  computerKey,
  sessionId,
  connection,
  online,
  sessionAgent,
  viewTurnMode,
  hasSwarmSubagent = false,
}: UseSwarmDiscoveryParams): SwarmDiscoveryEntry {
  const owner = computerKey || "default";
  const scopeKey = sessionId ? swarmScopeKey(owner, sessionId) : "";

  const entry = useStore(swarmDiscoveryStore, (state) =>
    scopeKey ? (state.byScope[scopeKey] ?? DEFAULT_DISCOVERY_ENTRY) : DEFAULT_DISCOVERY_ENTRY,
  );
  const computerUnsupported = useStore(
    swarmDiscoveryStore,
    (state) => Boolean(state.unsupportedComputers[owner]),
  );

  const hasLiveSignal = Boolean(viewTurnMode === "swarm" || hasSwarmSubagent);
  const shouldProbe = Boolean(
    sessionId &&
      connection &&
      online &&
      !computerUnsupported &&
      (sessionAgent === "antigravity" || hasLiveSignal),
  );

  useEffect(() => {
    if (!shouldProbe || !sessionId || !connection) return undefined;
    const key = swarmScopeKey(owner, sessionId);
    const current = swarmDiscoveryStore.getState().byScope[key];
    if (current?.status === "unsupported" || current?.status === "loading") {
      return undefined;
    }
    if (current?.status === "found") return undefined;
    if (current?.status === "none" && (!hasLiveSignal || current.probedWithSignal)) {
      return undefined;
    }
    if (inFlightProbes.has(key)) return undefined;

    swarmDiscoveryStore.setState((state) => ({
      byScope: {
        ...state.byScope,
        [key]: {
          status: "loading",
          snapshot: state.byScope[key]?.snapshot ?? null,
          probedWithSignal: hasLiveSignal,
        },
      },
    }));

    const task = (async () => {
      try {
        const res = await callLoadSwarm(connection, sessionId, { afterSeq: 0 });
        const incoming = res?.swarm ?? null;
        swarmDiscoveryStore.setState((state) => ({
          byScope: {
            ...state.byScope,
            [key]: {
              status: incoming ? "found" : "none",
              snapshot: incoming
                ? mergeSwarmSnapshot(state.byScope[key]?.snapshot ?? null, incoming)
                : null,
              probedWithSignal: hasLiveSignal,
            },
          },
        }));
      } catch (err) {
        if (isSwarmUnsupportedError(err)) {
          markSwarmComputerUnsupported(owner, sessionId);
        } else {
          swarmDiscoveryStore.setState((state) => ({
            byScope: {
              ...state.byScope,
              [key]: {
                status: "idle",
                snapshot: state.byScope[key]?.snapshot ?? null,
                probedWithSignal: false,
              },
            },
          }));
        }
      } finally {
        inFlightProbes.delete(key);
      }
    })();

    inFlightProbes.set(key, task);
    return undefined;
  }, [connection, hasLiveSignal, owner, sessionId, shouldProbe]);

  if (computerUnsupported) {
    return { status: "unsupported", snapshot: null, probedWithSignal: true };
  }
  return entry;
}

export function countActiveSwarmMembers(swarm: SwarmSnapshot | null | undefined): number {
  if (!swarm) return 0;
  return swarm.members.filter((m) => m.state !== "killed" && !m.killed).length;
}

function statusDotToneForMember(state: SwarmMember["state"]): StatusDotTone {
  switch (state) {
    case "working":
      return "running";
    case "waiting":
      return "ok";
    case "stopped":
      return "waiting";
    case "killed":
      return "neutral";
  }
}

function badgeToneForTag(tag: string): BadgeTone {
  switch (tag.toLowerCase()) {
    case "done":
      return "ok";
    case "blocked":
      return "danger";
    case "stall":
    case "quota":
      return "waiting";
    default:
      return "neutral";
  }
}

function shouldCollapsePost(post: SwarmPost, displayText: string): boolean {
  if (post.truncated) return true;
  if (displayText.length > LONG_POST_CHAR_THRESHOLD) return true;
  let newlines = 0;
  for (let i = 0; i < displayText.length; i += 1) {
    if (displayText.charCodeAt(i) === 10) {
      newlines += 1;
      if (newlines >= LONG_POST_LINE_THRESHOLD) return true;
    }
  }
  return false;
}

function triggerSvgDownload(filename: string, svgText: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  if (typeof URL.createObjectURL !== "function") return;
  const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  if (typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(url);
  }
}

interface ScreenshotCacheEntry {
  status: "loading" | "loaded" | "error";
  dataUrl?: string;
}

function SwarmMemberAvatar({
  sessionId,
  name,
  role,
  dotTone,
  dimmed = false,
  size = "md",
}: {
  sessionId?: string;
  name: string;
  role?: "coordinator" | "worker";
  dotTone?: StatusDotTone;
  dimmed?: boolean;
  size?: "sm" | "md";
}): JSX.Element {
  const toneIndex = swarmMemberToneIndex(name);
  const glyphSize = size === "sm" ? 14 : 18;
  return (
    <span
      className="ls-swarm-avatar"
      data-tone={toneIndex}
      data-size={size}
      data-dimmed={dimmed ? "true" : undefined}
      aria-hidden="true"
    >
      {role === "coordinator" || name === "coordinator" ? (
        <DesktopIcon name="sparkles" size={size === "sm" ? "xs" : "sm"} />
      ) : (
        <SubagentGlyph
          seed={[sessionId ?? "swarm", name]}
          size={glyphSize}
        />
      )}
      {dotTone ? (
        <span className="ls-swarm-avatar__dot">
          <StatusDot tone={dotTone} size="sm" />
        </span>
      ) : null}
    </span>
  );
}

export interface SwarmPanelProps {
  computerKey: string;
  sessionId?: string;
  connection?: Connection;
  online: boolean;
  active: boolean;
  cwd?: string;
  subagents?: readonly SubagentInfo[];
}

export function SwarmPanel({
  computerKey,
  sessionId,
  connection,
  online,
  active,
  cwd,
  subagents = [],
}: SwarmPanelProps): JSX.Element {
  const { ti } = useInspectorI18n();
  const owner = computerKey || "default";
  const scopeKey = sessionId ? swarmScopeKey(owner, sessionId) : "";

  const discoveryEntry = useStore(swarmDiscoveryStore, (state) =>
    scopeKey ? (state.byScope[scopeKey] ?? DEFAULT_DISCOVERY_ENTRY) : DEFAULT_DISCOVERY_ENTRY,
  );
  const computerUnsupported = useStore(
    swarmDiscoveryStore,
    (state) => Boolean(state.unsupportedComputers[owner]),
  );

  const snapshot = discoveryEntry.snapshot;
  const unsupported = computerUnsupported || discoveryEntry.status === "unsupported";

  const [activeView, setActiveView] = useState<SwarmViewKey>("overview");
  const [refreshing, setRefreshing] = useState(false);
  const [initialLoaded, setInitialLoaded] = useState(Boolean(snapshot));

  // Board view state
  const [boardQuery, setBoardQuery] = useState("");
  const [authorFilter, setAuthorFilter] = useState("__all__");
  const [tagFilter, setTagFilter] = useState<SwarmTagFilter>("all");
  const [expandedSeqs, setExpandedSeqs] = useState<Record<number, boolean>>({});
  const [fullPostsBySeq, setFullPostsBySeq] = useState<Record<number, SwarmPost>>({});
  const [loadingPostSeqs, setLoadingPostSeqs] = useState<Record<number, boolean>>({});
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const boardListRef = useRef<HTMLDivElement | null>(null);

  // Members view state
  const [memberQuery, setMemberQuery] = useState("");

  // Screenshot cache & lightbox
  const [screenshotsByPath, setScreenshotsByPath] = useState<
    Record<string, ScreenshotCacheEntry>
  >({});
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);
  const settledShotsRef = useRef<Set<string>>(new Set());
  const inFlightShotsRef = useRef<Set<string>>(new Set());
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;

  // Graph view state
  const [graphMode, setGraphMode] = useState<SwarmGraphMode>("hive");
  const [followLive, setFollowLive] = useState(true);
  const [playbackSeq, setPlaybackSeq] = useState<number>(snapshot?.head ?? 1);
  const [playing, setPlaying] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState<PlaybackSpeed>(1);
  const [hideInactive, setHideInactive] = useState(false);
  const [expandAll, setExpandAll] = useState(false);
  const [hoveredNode, setHoveredNode] = useState<string | null>(null);

  const headRef = useRef<number>(snapshot?.head ?? 0);
  headRef.current = snapshot?.head ?? 0;

  const pollInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  // Keep playbackSeq synced to live head while following live.
  useEffect(() => {
    if (!snapshot) return;
    if (followLive) {
      setPlaybackSeq(Math.max(1, snapshot.head));
    } else if (playbackSeq > Math.max(1, snapshot.head)) {
      setPlaybackSeq(Math.max(1, snapshot.head));
    }
  }, [followLive, playbackSeq, snapshot]);

  const fetchSwarm = useCallback(
    async (opts: { afterSeq: number; markRefreshing?: boolean }) => {
      if (!connection || !sessionId || !online || unsupported) return;
      if (pollInFlightRef.current && opts.afterSeq > 0) return;
      if (opts.afterSeq > 0) pollInFlightRef.current = true;
      if (opts.markRefreshing) setRefreshing(true);
      try {
        const res = await callLoadSwarm(connection, sessionId, {
          afterSeq: opts.afterSeq,
        });
        if (!mountedRef.current) return;
        updateSwarmDiscoverySnapshot(owner, sessionId, res?.swarm ?? null);
        setInitialLoaded(true);
      } catch (err) {
        if (!mountedRef.current) return;
        if (isSwarmUnsupportedError(err)) {
          markSwarmComputerUnsupported(owner, sessionId);
        }
        setInitialLoaded(true);
      } finally {
        if (opts.afterSeq > 0) pollInFlightRef.current = false;
        if (mountedRef.current && opts.markRefreshing) setRefreshing(false);
      }
    },
    [connection, online, owner, sessionId, unsupported],
  );

  // Initial load on mount / scope change when active.
  useEffect(() => {
    if (!active || !online || !connection || !sessionId || unsupported) return undefined;
    void fetchSwarm({ afterSeq: 0, markRefreshing: !snapshot });
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once per scope/activation/online change
  }, [active, connection, online, owner, sessionId, unsupported]);

  // Incremental 2000ms polling ONLY when active, online, visible, and swarm.live.
  const isLive = Boolean(snapshot?.live);
  useEffect(() => {
    if (!active || !online || !connection || !sessionId || !isLive || unsupported) {
      return undefined;
    }

    const tick = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState !== "visible"
      ) {
        return;
      }
      void fetchSwarm({ afterSeq: headRef.current });
    };

    const timer = setInterval(tick, POLL_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        tick();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [active, connection, fetchSwarm, isLive, online, sessionId, unsupported]);

  // Auto-play timer for Graph timeline scrubber.
  const headSeq = Math.max(1, snapshot?.head ?? 1);
  useEffect(() => {
    if (!playing || activeView !== "graph" || !active) return undefined;
    const delayMs = Math.max(180, Math.round(900 / playbackSpeed));
    const timer = setInterval(() => {
      setPlaybackSeq((prev) => {
        if (prev >= headSeq) {
          setPlaying(false);
          setFollowLive(true);
          return headSeq;
        }
        const next = prev + 1;
        if (next >= headSeq) {
          setPlaying(false);
          setFollowLive(true);
        }
        return next;
      });
    }, delayMs);
    return () => clearInterval(timer);
  }, [active, activeView, headSeq, playbackSpeed, playing]);

  // Reset screenshot caches only when actually switching to a different session scope.
  const prevShotScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevShotScopeRef.current === scopeKey) return;
    prevShotScopeRef.current = scopeKey;
    settledShotsRef.current.clear();
    inFlightShotsRef.current.clear();
    setScreenshotsByPath({});
  }, [scopeKey]);

  // All screenshots extracted from board posts.
  const allScreenshots = useMemo<SwarmScreenshot[]>(
    () => (snapshot ? extractAllScreenshots(snapshot.posts) : []),
    [snapshot],
  );
  const screenshotPathsKey = useMemo(
    () => allScreenshots.map((shot) => shot.path).join("\0"),
    [allScreenshots],
  );

  // Lazy-fetch screenshot thumbnails when Overview or Board is visible.
  // Keyed on stable `screenshotPathsKey` and guarded by scope/mounted refs so concurrent
  // `fetchSwarm` updates, 2s polls, StrictMode remounts, or view switches never orphan
  // in-flight fetches on permanent `<Skeleton>` placeholders.
  useEffect(() => {
    if (
      !active ||
      !online ||
      !connection ||
      !sessionId ||
      unsupported ||
      (activeView !== "overview" && activeView !== "board") ||
      !screenshotPathsKey
    ) {
      return undefined;
    }

    const paths = screenshotPathsKey.split("\0").filter(Boolean);
    const missing = paths.filter(
      (path) =>
        !settledShotsRef.current.has(path) &&
        !inFlightShotsRef.current.has(path),
    );
    if (missing.length === 0) return undefined;

    for (const path of missing) {
      inFlightShotsRef.current.add(path);
    }
    setScreenshotsByPath((prev) => {
      const next = { ...prev };
      for (const path of missing) {
        if (!next[path]) next[path] = { status: "loading" };
      }
      return next;
    });

    const targetScope = scopeKey;
    void (async () => {
      for (const path of missing) {
        if (!mountedRef.current || activeScopeRef.current !== targetScope) {
          inFlightShotsRef.current.delete(path);
          continue;
        }
        try {
          const res = await callLoadSwarm(connection, sessionId, {
            afterSeq: headRef.current,
            screenshotPath: path,
          });
          if (!mountedRef.current || activeScopeRef.current !== targetScope) {
            inFlightShotsRef.current.delete(path);
            continue;
          }
          const dataUrl = res?.screenshot?.dataUrl;
          settledShotsRef.current.add(path);
          inFlightShotsRef.current.delete(path);
          setScreenshotsByPath((prev) => ({
            ...prev,
            [path]: dataUrl
              ? { status: "loaded", dataUrl }
              : { status: "error" },
          }));
        } catch {
          inFlightShotsRef.current.delete(path);
          if (!mountedRef.current || activeScopeRef.current !== targetScope) {
            continue;
          }
          settledShotsRef.current.add(path);
          setScreenshotsByPath((prev) => ({
            ...prev,
            [path]: { status: "error" },
          }));
        }
      }
    })();

    return undefined;
  }, [
    active,
    activeView,
    connection,
    online,
    scopeKey,
    screenshotPathsKey,
    sessionId,
    unsupported,
  ]);

  const lightboxGallery = useMemo<LightboxImage[]>(() => {
    const list: LightboxImage[] = [];
    for (const shot of allScreenshots) {
      const entry = screenshotsByPath[shot.path];
      if (entry?.status === "loaded" && entry.dataUrl) {
        list.push({
          src: entry.dataUrl,
          alt: `${shot.caption} (@${shot.agent} #${shot.seq})`,
        });
      }
    }
    return list;
  }, [allScreenshots, screenshotsByPath]);

  // Resolve toolCallId for a member name from member metadata or session subagents list.
  const resolveToolCallId = useCallback(
    (memberName: string, explicitToolCallId?: string): string | undefined => {
      if (explicitToolCallId) return explicitToolCallId;
      const member = snapshot?.members.find((m) => m.name === memberName);
      if (member?.toolCallId) return member.toolCallId;
      if (member?.conversationId) {
        const byConv = subagents.find(
          (s) => s.nativeSessionId === member.conversationId,
        );
        if (byConv) return byConv.toolCallId;
      }
      const byName = subagents.find((s) => s.name === memberName);
      return byName?.toolCallId;
    },
    [snapshot?.members, subagents],
  );

  const handleMemberActivate = useCallback(
    (memberName: string, explicitToolCallId?: string) => {
      const toolCallId = resolveToolCallId(memberName, explicitToolCallId);
      if (toolCallId) {
        openSubagentInInspector(computerKey, sessionId, {
          toolCallId,
          title: `@${memberName}`,
        });
        return;
      }
      setAuthorFilter(memberName);
      setTagFilter("all");
      setBoardQuery("");
      setActiveView("board");
    },
    [computerKey, resolveToolCallId, sessionId],
  );

  const jumpToBoardPost = useCallback((seq: number) => {
    setActiveView("board");
    setBoardQuery("");
    setAuthorFilter("__all__");
    setTagFilter("all");
    setHighlightedSeq(seq);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedSeq(null);
    }, 1500);

    requestAnimationFrame(() => {
      const target = boardListRef.current?.querySelector<HTMLElement>(
        `[data-post-seq="${seq}"]`,
      );
      if (target && typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
  }, []);

  const handleTogglePostExpand = useCallback(
    async (post: SwarmPost) => {
      const currentlyExpanded = Boolean(expandedSeqs[post.seq]);
      if (currentlyExpanded) {
        setExpandedSeqs((prev) => ({ ...prev, [post.seq]: false }));
        return;
      }
      setExpandedSeqs((prev) => ({ ...prev, [post.seq]: true }));
      if (
        post.truncated &&
        !fullPostsBySeq[post.seq] &&
        connection &&
        sessionId &&
        online
      ) {
        setLoadingPostSeqs((prev) => ({ ...prev, [post.seq]: true }));
        try {
          const res = await callLoadSwarm(connection, sessionId, {
            afterSeq: headRef.current,
            postSeq: post.seq,
          });
          if (!mountedRef.current) return;
          if (res?.post) {
            setFullPostsBySeq((prev) => ({ ...prev, [post.seq]: res.post! }));
          }
          if (res?.swarm) {
            updateSwarmDiscoverySnapshot(owner, sessionId, res.swarm);
          }
        } catch {
          // Keep truncated body gracefully if full fetch fails.
        } finally {
          if (mountedRef.current) {
            setLoadingPostSeqs((prev) => ({ ...prev, [post.seq]: false }));
          }
        }
      }
    },
    [connection, expandedSeqs, fullPostsBySeq, online, owner, sessionId],
  );

  // Derived data for views
  const activeMemberCount = useMemo(
    () => countActiveSwarmMembers(snapshot),
    [snapshot],
  );

  const liveDerived = useMemo<DerivedSwarmAtSeq | null>(() => {
    if (!snapshot) return null;
    return deriveSwarmAtSeq(snapshot, snapshot.head, ti("swarmOtherThread"));
  }, [snapshot, ti]);

  const playbackDerived = useMemo<DerivedSwarmAtSeq | null>(() => {
    if (!snapshot) return null;
    return deriveSwarmAtSeq(snapshot, playbackSeq, ti("swarmOtherThread"));
  }, [playbackSeq, snapshot, ti]);

  const validSeqSet = useMemo(() => {
    const set = new Set<number>();
    if (!snapshot) return set;
    for (const post of snapshot.posts) set.add(post.seq);
    return set;
  }, [snapshot]);

  const latestPostByAgent = useMemo(() => {
    const map = new Map<string, SwarmPost>();
    if (!snapshot) return map;
    for (const post of snapshot.posts) {
      map.set(post.agent, post);
    }
    return map;
  }, [snapshot]);

  // Empty / unsupported / offline states
  if (unsupported) {
    return (
      <div className="ls-swarm-panel" data-testid="swarm-panel">
        <EmptyState
          icon="grid"
          title={ti("swarmOldHostTitle")}
          description={ti("swarmOldHostDesc")}
        />
      </div>
    );
  }

  if (!online && !snapshot) {
    return (
      <div className="ls-swarm-panel" data-testid="swarm-panel">
        <EmptyState
          icon="grid"
          title={ti("offlineTitle")}
          description={ti("offlineDesc")}
        />
      </div>
    );
  }

  if (!snapshot) {
    if (!initialLoaded && refreshing) {
      return (
        <div
          className="ls-swarm-panel ls-swarm-panel--loading"
          data-testid="swarm-panel"
        >
          <Skeleton width="55%" height={20} radius="sm" />
          <Skeleton width="100%" height={32} radius="md" />
          <Skeleton width="100%" height={84} radius="md" />
          <Skeleton width="100%" height={120} radius="md" />
        </div>
      );
    }
    return (
      <div className="ls-swarm-panel" data-testid="swarm-panel">
        <EmptyState
          icon="grid"
          title={ti("swarmEmptyTitle")}
          description={ti("swarmEmptyDesc")}
          actions={
            online && connection && sessionId ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void fetchSwarm({ afterSeq: 0, markRefreshing: true })}
              >
                {ti("refresh")}
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  const swarmTitle =
    snapshot.plan?.goal?.title || snapshot.title || ti("tabSwarm");
  const nonCoordinatorWorkers = snapshot.members.filter(
    (m) => m.role !== "coordinator",
  );
  const workingWorkersCount = nonCoordinatorWorkers.filter(
    (m) => m.state === "working",
  ).length;
  const totalWorkers = liveDerived?.totalWorkers ?? nonCoordinatorWorkers.length;
  const doneWorkers = liveDerived?.doneWorkers ?? 0;
  const progressPct =
    totalWorkers > 0
      ? Math.min(100, Math.round((doneWorkers / totalWorkers) * 100))
      : 0;

  // Board filtered posts
  const authorOptions = (() => {
    const names = new Set<string>();
    for (const m of snapshot.members) names.add(m.name);
    for (const p of snapshot.posts) names.add(p.agent);
    const sorted = [...names].sort((a, b) => {
      if (a === "coordinator") return -1;
      if (b === "coordinator") return 1;
      return a.localeCompare(b);
    });
    return [
      { value: "__all__", label: ti("swarmAllAuthors") },
      ...sorted.map((name) => ({ value: name, label: `@${name}` })),
    ];
  })();

  const availableTags: SwarmTagFilter[] = (() => {
    const extras = new Set<SwarmTagFilter>();
    for (const post of snapshot.posts) {
      for (const tag of post.tags ?? []) {
        const lower = tag.toLowerCase();
        if (lower === "blocked" || lower === "quota") {
          extras.add(lower);
        }
      }
    }
    const base: SwarmTagFilter[] = ["all", "done", "stall"];
    if (extras.has("blocked")) base.push("blocked");
    if (extras.has("quota")) base.push("quota");
    return base;
  })();

  const filteredPosts = snapshot.posts.filter((post) => {
    if (authorFilter !== "__all__" && post.agent !== authorFilter) {
      return false;
    }
    if (tagFilter !== "all" && !(post.tags ?? []).includes(tagFilter)) {
      return false;
    }
    const needle = boardQuery.trim().toLowerCase();
    if (needle) {
      const fullText = (fullPostsBySeq[post.seq]?.text ?? post.text).toLowerCase();
      const agentMatch = post.agent.toLowerCase().includes(needle);
      const mentionMatch = (post.mentions ?? []).some((m) =>
        m.toLowerCase().includes(needle),
      );
      const seqMatch = `#${post.seq}` === needle || String(post.seq) === needle;
      if (!fullText.includes(needle) && !agentMatch && !mentionMatch && !seqMatch) {
        return false;
      }
    }
    return true;
  });

  // Members filtered groups
  const memberNeedle = memberQuery.trim().toLowerCase();
  const matchesMemberQuery = (member: SwarmMember): boolean => {
    if (!memberNeedle) return true;
    const latest = latestPostByAgent.get(member.name)?.text ?? "";
    return (
      member.name.toLowerCase().includes(memberNeedle) ||
      (member.task ?? "").toLowerCase().includes(memberNeedle) ||
      (member.model ?? "").toLowerCase().includes(memberNeedle) ||
      (member.workspace ?? "").toLowerCase().includes(memberNeedle) ||
      (member.currentActivity ?? "").toLowerCase().includes(memberNeedle) ||
      latest.toLowerCase().includes(memberNeedle)
    );
  };

  const coordinatorMember = snapshot.members.find(
    (m) => m.role === "coordinator",
  );
  const filteredCoordinator =
    coordinatorMember && matchesMemberQuery(coordinatorMember)
      ? coordinatorMember
      : undefined;
  const activeMembers = nonCoordinatorWorkers.filter(
    (m) => m.state === "working" && matchesMemberQuery(m),
  );
  const standingByMembers = nonCoordinatorWorkers.filter(
    (m) =>
      (m.state === "waiting" || m.state === "stopped") &&
      matchesMemberQuery(m),
  );
  const retiredMembers = nonCoordinatorWorkers.filter(
    (m) => m.state === "killed" && matchesMemberQuery(m),
  );
  const retiredDefaultOpen =
    Boolean(memberNeedle) ||
    (activeMembers.length === 0 && standingByMembers.length === 0);

  const threadGroups = buildSwarmThreadGroups(snapshot, ti("swarmOtherThread"));
  const memberByNameMap = new Map(snapshot.members.map((m) => [m.name, m]));

  const handleExportSvg = () => {
    if (!playbackDerived) return;
    const svgText = generateSwarmGraphSvg(graphMode, playbackDerived, {
      theme: getResolvedTheme(),
      hideInactive,
      expandAll,
      coordinatorLabel: ti("swarmRoleCoordinator"),
      doneRatioText: ti("swarmDoneRatio", {
        done: playbackDerived.doneWorkers,
        total: playbackDerived.totalWorkers,
      }),
    });
    const safeId = snapshot.swarmId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "board";
    triggerSvgDownload(`swarm-${graphMode}-${safeId}.svg`, svgText);
    showToast({ message: ti("swarmExportedSvgToast"), tone: "ok" });
  };

  return (
    <div
      className="ls-swarm-panel"
      data-testid="swarm-panel"
      data-swarm-live={snapshot.live ? "true" : "false"}
      data-swarm-view={activeView}
    >
      {/* Clean Flat Header (zero second browser tab strip) */}
      <div className="ls-swarm-header">
        <div className="ls-swarm-header__top">
          <h2 className="ls-swarm-header__title ls-truncate" title={swarmTitle}>
            {swarmTitle}
          </h2>
          <div className="ls-swarm-header__meta">
            <span
              className="ls-swarm-live-pill"
              data-live={snapshot.live ? "true" : "false"}
              data-testid="swarm-live-pill"
            >
              <StatusDot
                tone={snapshot.live ? "ok" : "neutral"}
                size="sm"
              />
              <span>{snapshot.live ? ti("swarmLive") : ti("swarmDone")}</span>
            </span>
            <IconButton
              icon="refresh"
              size="icon-sm"
              label={ti("refresh")}
              disabled={!online || refreshing}
              onClick={() => void fetchSwarm({ afterSeq: 0, markRefreshing: true })}
            />
          </div>
        </div>

        {/* Anchor-sliding segmented view switcher */}
        <div className="ls-swarm-views">
          <Tabs
            value={activeView}
            onValueChange={(next) => {
              setActiveView(next as SwarmViewKey);
              if (next !== "graph") setPlaying(false);
            }}
            variant="segmented"
            className="ls-swarm-tabs"
          >
            <TabList label={ti("swarmViewsLabel")} className="ls-swarm-tablist">
              <Tab value="overview">{ti("swarmViewOverview")}</Tab>
              <Tab
                value="board"
                count={snapshot.head > 0 ? snapshot.head : undefined}
              >
                {ti("swarmViewBoard")}
              </Tab>
              <Tab
                value="members"
                count={activeMemberCount > 0 ? activeMemberCount : undefined}
              >
                {ti("swarmViewMembers")}
              </Tab>
              <Tab value="graph">{ti("swarmViewGraph")}</Tab>
            </TabList>
          </Tabs>
        </div>
      </div>

      {/* View 1: Overview */}
      {activeView === "overview" ? (
        <div
          className="ls-swarm-body inspector-panel-scroll"
          data-testid="swarm-view-overview"
        >
          {/* Goal Banner */}
          <section className="ls-swarm-goal-card">
            <div className="ls-swarm-goal-card__head">
              <div className="ls-swarm-goal-card__titles">
                <div className="ls-swarm-goal-card__title">{swarmTitle}</div>
                {snapshot.plan?.goal?.line ? (
                  <p className="ls-swarm-goal-card__line">
                    {snapshot.plan.goal.line}
                  </p>
                ) : null}
              </div>
              {totalWorkers > 0 ? (
                <span className="ls-swarm-goal-card__ratio" data-tabular="">
                  {doneWorkers}/{totalWorkers}
                </span>
              ) : null}
            </div>

            {totalWorkers > 0 ? (
              <div className="ls-swarm-progress">
                <div
                  className="ls-swarm-progress__track"
                  role="progressbar"
                  aria-valuenow={progressPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="ls-swarm-progress__fill"
                    data-complete={
                      doneWorkers >= totalWorkers ? "true" : undefined
                    }
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <div className="ls-swarm-progress__meta" data-tabular="">
                  <span>
                    {ti("swarmProgressWorkers", {
                      done: doneWorkers,
                      total: totalWorkers,
                    })}
                  </span>
                  {workingWorkersCount > 0 ? (
                    <span className="ls-swarm-progress__active">
                      <StatusDot tone="running" size="sm" />
                      {ti("swarmActiveWorkersInline", {
                        count: workingWorkersCount,
                      })}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}
          </section>

          {/* Threads Grid */}
          {threadGroups.length > 0 ? (
            <section className="ls-swarm-section">
              <div className="ls-swarm-section__head">
                <span className="ls-swarm-section__title">
                  {ti("swarmThreadsSection")}
                </span>
                <Badge variant="count" tone="neutral">
                  {threadGroups.length}
                </Badge>
              </div>
              <div className="ls-swarm-threads-grid">
                {threadGroups.map((group) => {
                  const derivedThread = liveDerived?.threads.find(
                    (t) => t.id === group.id,
                  );
                  const doneCount = derivedThread?.doneCount ?? 0;
                  const totalCount =
                    derivedThread?.totalCount ?? group.memberNames.length;
                  const isComplete = totalCount > 0 && doneCount === totalCount;

                  return (
                    <div
                      key={group.id}
                      className="ls-swarm-thread-card"
                      data-status={
                        isComplete
                          ? "complete"
                          : derivedThread?.status ?? "pending"
                      }
                    >
                      <div className="ls-swarm-thread-card__head">
                        <span className="ls-swarm-thread-card__title ls-truncate">
                          {group.title}
                        </span>
                        <span
                          className="ls-swarm-thread-card__ratio"
                          data-complete={isComplete ? "true" : undefined}
                          data-tabular=""
                        >
                          {doneCount}/{totalCount}
                        </span>
                      </div>
                      {group.goal ? (
                        <p className="ls-swarm-thread-card__goal">
                          {group.goal}
                        </p>
                      ) : null}
                      <div className="ls-swarm-thread-card__members">
                        {group.memberNames.map((name) => {
                          const member = memberByNameMap.get(name);
                          const state: SwarmMember["state"] =
                            member?.state ?? "waiting";
                          const hasSubagent = Boolean(
                            resolveToolCallId(name, member?.toolCallId),
                          );
                          return (
                            <button
                              key={name}
                              type="button"
                              className="ls-swarm-member-pill"
                              data-state={state}
                              title={
                                hasSubagent
                                  ? ti("swarmOpenSubagentHint")
                                  : ti("swarmFilterBoardByMember", { name })
                              }
                              onClick={() =>
                                handleMemberActivate(name, member?.toolCallId)
                              }
                            >
                              <StatusDot
                                tone={statusDotToneForMember(state)}
                                size="sm"
                              />
                              <span className="ls-truncate">@{name}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* Screenshot Timeline */}
          {allScreenshots.length > 0 ? (
            <section
              className="ls-swarm-section"
              data-testid="swarm-screenshots-section"
            >
              <div className="ls-swarm-section__head">
                <span className="ls-swarm-section__title">
                  {ti("swarmScreenshotsSection")}
                </span>
                <Badge variant="count" tone="neutral">
                  {allScreenshots.length}
                </Badge>
              </div>
              <div className="ls-swarm-shots-grid">
                {allScreenshots.map((shot) => {
                  const cacheEntry = screenshotsByPath[shot.path];
                  const isLoaded =
                    cacheEntry?.status === "loaded" && Boolean(cacheEntry.dataUrl);
                  const isError = cacheEntry?.status === "error";
                  return (
                    <figure
                      key={`${shot.seq}:${shot.path}`}
                      className="ls-swarm-shot-card"
                    >
                      <div className="ls-swarm-shot-card__media">
                        {isLoaded ? (
                          <button
                            type="button"
                            className="ls-swarm-shot-card__thumb-btn"
                            aria-label={shot.caption}
                            onClick={() =>
                              setLightboxImage({
                                src: cacheEntry.dataUrl!,
                                alt: `${shot.caption} (@${shot.agent} #${shot.seq})`,
                              })
                            }
                          >
                            <img
                              src={cacheEntry.dataUrl}
                              alt={shot.caption}
                              className="ls-swarm-shot-card__img"
                            />
                          </button>
                        ) : isError ? (
                          <div className="ls-swarm-shot-card__fallback">
                            <DesktopIcon name="image" size="md" />
                          </div>
                        ) : (
                          <Skeleton
                            width="100%"
                            height={112}
                            radius="sm"
                            className="ls-swarm-shot-card__skeleton"
                          />
                        )}
                      </div>
                      <figcaption className="ls-swarm-shot-card__caption">
                        <span className="ls-swarm-shot-card__text">
                          {shot.caption}
                        </span>
                        <div className="ls-swarm-shot-card__meta" data-tabular="">
                          <span>@{shot.agent}</span>
                          <button
                            type="button"
                            className="ls-swarm-seq-link"
                            onClick={() => jumpToBoardPost(shot.seq)}
                          >
                            #{shot.seq}
                          </button>
                          {shot.time ? (
                            <span>{formatSwarmPostTime(shot.time)}</span>
                          ) : null}
                        </div>
                      </figcaption>
                    </figure>
                  );
                })}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      {/* View 2: Board */}
      {activeView === "board" ? (
        <div className="ls-swarm-board" data-testid="swarm-view-board">
          <div className="ls-swarm-toolbar">
            <div className="ls-swarm-toolbar__row">
              <div className="ls-swarm-search">
                <DesktopIcon
                  name="search"
                  size="xs"
                  className="ls-swarm-search__icon"
                />
                <input
                  type="search"
                  value={boardQuery}
                  onChange={(e) => setBoardQuery(e.target.value)}
                  placeholder={ti("swarmSearchPostsPlaceholder")}
                  aria-label={ti("swarmSearchPostsPlaceholder")}
                  className="ls-swarm-search__input"
                />
                {boardQuery ? (
                  <IconButton
                    icon="close"
                    size="icon-sm"
                    label={ti("clearSearch")}
                    onClick={() => setBoardQuery("")}
                  />
                ) : null}
              </div>
              <Select
                size="sm"
                value={authorFilter}
                onValueChange={setAuthorFilter}
                options={authorOptions}
                ariaLabel={ti("swarmAuthorFilterLabel")}
                className="ls-swarm-author-select"
              />
            </div>

            <div className="ls-swarm-tag-pills" role="group" aria-label={ti("swarmViewBoard")}>
              {availableTags.map((tag) => {
                const labelKey =
                  tag === "all"
                    ? "swarmTagAll"
                    : tag === "done"
                      ? "swarmTagDone"
                      : tag === "stall"
                        ? "swarmTagStall"
                        : tag === "blocked"
                          ? "swarmTagBlocked"
                          : "swarmTagQuota";
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={tagFilter === tag}
                    className="ls-swarm-tag-pill"
                    data-tag={tag}
                    onClick={() => setTagFilter(tag)}
                  >
                    {ti(labelKey)}
                  </button>
                );
              })}
            </div>
          </div>

          <div
            ref={boardListRef}
            className="ls-swarm-post-list inspector-panel-scroll"
          >
            {filteredPosts.length === 0 ? (
              <EmptyState
                compact
                icon="info"
                title={
                  snapshot.posts.length === 0
                    ? ti("swarmNoPostsYet")
                    : ti("swarmNoMatchingPosts")
                }
              />
            ) : (
              filteredPosts.map((post) => {
                const fullPost = fullPostsBySeq[post.seq];
                const displayText = fullPost?.text ?? post.text;
                const isExpanded = Boolean(expandedSeqs[post.seq]);
                const isCollapsible = shouldCollapsePost(post, displayText);
                const isLoadingFull = Boolean(loadingPostSeqs[post.seq]);
                const isHighlighted = highlightedSeq === post.seq;
                const seqRefs = extractPostSeqReferences(
                  displayText,
                  post.seq,
                  validSeqSet,
                );
                const timeLabel = formatSwarmPostTime(post.time);

                return (
                  <article
                    key={post.seq}
                    data-post-seq={post.seq}
                    data-highlighted={isHighlighted ? "true" : undefined}
                    className="ls-swarm-post"
                  >
                    <SwarmMemberAvatar
                      sessionId={sessionId}
                      name={post.agent}
                      role={post.agent === "coordinator" ? "coordinator" : "worker"}
                      size="sm"
                    />
                    <div className="ls-swarm-post__main">
                      <header className="ls-swarm-post__header">
                        <div className="ls-swarm-post__route">
                          <button
                            type="button"
                            className="ls-swarm-handle"
                            onClick={() => setAuthorFilter(post.agent)}
                          >
                            @{post.agent}
                          </button>
                          {post.mentions && post.mentions.length > 0 ? (
                            <>
                              <DesktopIcon
                                name="arrow-right"
                                size="xs"
                                className="ls-swarm-post__arrow"
                              />
                              <span className="ls-swarm-mentions-inline">
                                {post.mentions.map((mention) => (
                                  <button
                                    key={mention}
                                    type="button"
                                    className="ls-swarm-mention-chip"
                                    data-all={mention === "all" ? "true" : undefined}
                                    disabled={mention === "all"}
                                    onClick={() => {
                                      if (mention !== "all") {
                                        setAuthorFilter(mention);
                                      }
                                    }}
                                  >
                                    @{mention}
                                  </button>
                                ))}
                              </span>
                            </>
                          ) : null}
                          {post.tags && post.tags.length > 0 ? (
                            <span className="ls-swarm-post__tags">
                              {post.tags.map((tag) => (
                                <Badge key={tag} tone={badgeToneForTag(tag)}>
                                  [{tag}]
                                </Badge>
                              ))}
                            </span>
                          ) : null}
                        </div>

                        <span className="ls-swarm-post__meta" data-tabular="">
                          <span>#{post.seq}</span>
                          {timeLabel ? <span>· {timeLabel}</span> : null}
                        </span>
                      </header>

                      <div
                        className="ls-swarm-post__body"
                        data-collapsed={
                          isCollapsible && !isExpanded ? "true" : undefined
                        }
                      >
                        <MarkdownView
                          text={displayText}
                          computerKey={computerKey}
                          connection={connection}
                          sessionId={sessionId}
                          cwd={cwd}
                          searchQuery={boardQuery || undefined}
                          onOpenImage={(src, alt) =>
                            setLightboxImage({ src, alt })
                          }
                        />
                      </div>

                      {isCollapsible || seqRefs.length > 0 ? (
                        <div className="ls-swarm-post__footer">
                          {isCollapsible ? (
                            <button
                              type="button"
                              className="ls-swarm-post__expand-btn"
                              disabled={isLoadingFull}
                              onClick={() => void handleTogglePostExpand(post)}
                            >
                              {isLoadingFull
                                ? ti("swarmLoadingFullPost")
                                : isExpanded
                                  ? ti("swarmCollapsePost")
                                  : ti("swarmExpandPost")}
                            </button>
                          ) : null}

                          {seqRefs.length > 0 ? (
                            <span className="ls-swarm-post__refs">
                              {seqRefs.map((refSeq) => (
                                <button
                                  key={refSeq}
                                  type="button"
                                  className="ls-swarm-seq-ref"
                                  data-ref-seq={refSeq}
                                  title={ti("swarmJumpToPost", { seq: refSeq })}
                                  onClick={() => jumpToBoardPost(refSeq)}
                                >
                                  #{refSeq}
                                </button>
                              ))}
                            </span>
                          ) : null}
                        </div>
                      ) : null}

                      {post.screenshots && post.screenshots.length > 0 ? (
                        <div className="ls-swarm-post__shots">
                          {post.screenshots.map((shot) => {
                            const cacheEntry = screenshotsByPath[shot.path];
                            const isLoaded =
                              cacheEntry?.status === "loaded" &&
                              Boolean(cacheEntry.dataUrl);
                            return (
                              <button
                                key={`${shot.seq}:${shot.path}`}
                                type="button"
                                className="ls-swarm-post-shot"
                                disabled={!isLoaded}
                                title={shot.caption}
                                onClick={() => {
                                  if (isLoaded && cacheEntry.dataUrl) {
                                    setLightboxImage({
                                      src: cacheEntry.dataUrl,
                                      alt: `${shot.caption} (@${shot.agent} #${shot.seq})`,
                                    });
                                  }
                                }}
                              >
                                {isLoaded ? (
                                  <img
                                    src={cacheEntry.dataUrl}
                                    alt={shot.caption}
                                    className="ls-swarm-post-shot__img"
                                  />
                                ) : cacheEntry?.status === "error" ? (
                                  <span className="ls-swarm-post-shot__fallback">
                                    <DesktopIcon name="image" size="sm" />
                                  </span>
                                ) : (
                                  <Skeleton width={96} height={60} radius="xs" />
                                )}
                                <span className="ls-swarm-post-shot__caption ls-truncate">
                                  {shot.caption}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </div>
      ) : null}

      {/* View 3: Members */}
      {activeView === "members" ? (
        <div className="ls-swarm-members" data-testid="swarm-view-members">
          <div className="ls-swarm-toolbar">
            <div className="ls-swarm-search">
              <DesktopIcon
                name="search"
                size="xs"
                className="ls-swarm-search__icon"
              />
              <input
                type="search"
                value={memberQuery}
                onChange={(e) => setMemberQuery(e.target.value)}
                placeholder={ti("swarmSearchMembersPlaceholder")}
                aria-label={ti("swarmSearchMembersPlaceholder")}
                className="ls-swarm-search__input"
              />
              {memberQuery ? (
                <IconButton
                  icon="close"
                  size="icon-sm"
                  label={ti("clearSearch")}
                  onClick={() => setMemberQuery("")}
                />
              ) : null}
            </div>
          </div>

          <div className="ls-swarm-members__scroll inspector-panel-scroll">
            {!filteredCoordinator &&
            activeMembers.length === 0 &&
            standingByMembers.length === 0 &&
            retiredMembers.length === 0 ? (
              <EmptyState
                compact
                icon="info"
                title={ti("swarmNoMatchingMembers")}
              />
            ) : (
              <>
                {filteredCoordinator ? (
                  <SwarmMemberCard
                    member={filteredCoordinator}
                    sessionId={sessionId}
                    latestPost={latestPostByAgent.get(filteredCoordinator.name)}
                    roleLabel={ti("swarmRoleCoordinator")}
                    hasSubagent={false}
                    onClick={() =>
                      handleMemberActivate(
                        filteredCoordinator.name,
                        filteredCoordinator.toolCallId,
                      )
                    }
                  />
                ) : null}

                {activeMembers.length > 0 ? (
                  <section
                    className="ls-swarm-member-group"
                    data-group="active"
                  >
                    <div className="ls-swarm-member-group__head">
                      <span>{ti("swarmGroupActive")}</span>
                      <span data-tabular="">{activeMembers.length}</span>
                    </div>
                    <div className="ls-swarm-member-group__list">
                      {activeMembers.map((member) => {
                        const toolId = resolveToolCallId(
                          member.name,
                          member.toolCallId,
                        );
                        return (
                          <SwarmMemberCard
                            key={member.name}
                            member={member}
                            sessionId={sessionId}
                            latestPost={latestPostByAgent.get(member.name)}
                            statusLabel={ti("swarmStatusWorking")}
                            statusBadgeTone="accent"
                            hasSubagent={Boolean(toolId)}
                            onClick={() =>
                              handleMemberActivate(member.name, toolId)
                            }
                          />
                        );
                      })}
                    </div>
                  </section>
                ) : null}

                {standingByMembers.length > 0 ? (
                  <section
                    className="ls-swarm-member-group"
                    data-group="standing-by"
                  >
                    <div className="ls-swarm-member-group__head">
                      <span>{ti("swarmGroupStandingBy")}</span>
                      <span data-tabular="">{standingByMembers.length}</span>
                    </div>
                    <div className="ls-swarm-member-group__list">
                      {standingByMembers.map((member) => {
                        const toolId = resolveToolCallId(
                          member.name,
                          member.toolCallId,
                        );
                        return (
                          <SwarmMemberCard
                            key={member.name}
                            member={member}
                            sessionId={sessionId}
                            latestPost={latestPostByAgent.get(member.name)}
                            statusLabel={
                              member.state === "stopped"
                                ? ti("swarmStatusStopped")
                                : ti("swarmStatusStandingBy")
                            }
                            statusBadgeTone="neutral"
                            hasSubagent={Boolean(toolId)}
                            onClick={() =>
                              handleMemberActivate(member.name, toolId)
                            }
                          />
                        );
                      })}
                    </div>
                  </section>
                ) : null}

                {retiredMembers.length > 0 ? (
                  <details
                    className="ls-swarm-retired"
                    data-group="retired"
                    open={retiredDefaultOpen}
                  >
                    <summary className="ls-swarm-retired__summary">
                      <span className="ls-swarm-member-group__head">
                        <span>{ti("swarmGroupRetired")}</span>
                        <span data-tabular="">{retiredMembers.length}</span>
                      </span>
                      <DesktopIcon
                        name="chevron-down"
                        size="xs"
                        className="ls-swarm-retired__chevron"
                      />
                    </summary>
                    <div className="ls-swarm-member-group__list">
                      {retiredMembers.map((member) => {
                        const toolId = resolveToolCallId(
                          member.name,
                          member.toolCallId,
                        );
                        return (
                          <SwarmMemberCard
                            key={member.name}
                            member={member}
                            sessionId={sessionId}
                            latestPost={latestPostByAgent.get(member.name)}
                            statusLabel={ti("swarmStatusRetired")}
                            statusBadgeTone="neutral"
                            dimmed
                            hasSubagent={Boolean(toolId)}
                            onClick={() =>
                              handleMemberActivate(member.name, toolId)
                            }
                          />
                        );
                      })}
                    </div>
                  </details>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}

      {/* View 4: Graph (Hive & Mentions + Timeline Playback Scrubber) */}
      {activeView === "graph" && playbackDerived ? (
        <div className="ls-swarm-graph" data-testid="swarm-view-graph">
          <div className="ls-swarm-scrubber">
            <div className="ls-swarm-scrubber__transport">
              <div className="ls-swarm-scrubber__btns">
                <button
                  type="button"
                  className="ls-swarm-transport-btn ls-swarm-transport-btn--first"
                  aria-label={ti("swarmPlaybackFirst")}
                  title={ti("swarmPlaybackFirst")}
                  disabled={playbackSeq <= 1}
                  onClick={() => {
                    setPlaying(false);
                    setFollowLive(false);
                    setPlaybackSeq(1);
                  }}
                >
                  <DesktopIcon name="chevron-left" size="xs" />
                </button>
                <button
                  type="button"
                  className="ls-swarm-transport-btn"
                  aria-label={ti("swarmPlaybackPrev")}
                  title={ti("swarmPlaybackPrev")}
                  disabled={playbackSeq <= 1}
                  onClick={() => {
                    setPlaying(false);
                    setFollowLive(false);
                    setPlaybackSeq((prev) => Math.max(1, prev - 1));
                  }}
                >
                  <DesktopIcon name="chevron-left" size="xs" />
                </button>
                <button
                  type="button"
                  className="ls-swarm-transport-btn ls-swarm-transport-btn--play"
                  aria-label={
                    playing ? ti("swarmPlaybackPause") : ti("swarmPlaybackPlay")
                  }
                  title={
                    playing ? ti("swarmPlaybackPause") : ti("swarmPlaybackPlay")
                  }
                  disabled={headSeq <= 1}
                  onClick={() => {
                    if (playing) {
                      setPlaying(false);
                      return;
                    }
                    if (playbackSeq >= headSeq) {
                      setPlaybackSeq(1);
                    }
                    setFollowLive(false);
                    setPlaying(true);
                  }}
                >
                  <DesktopIcon name={playing ? "pause" : "play"} size="xs" />
                </button>
                <button
                  type="button"
                  className="ls-swarm-transport-btn"
                  aria-label={ti("swarmPlaybackNext")}
                  title={ti("swarmPlaybackNext")}
                  disabled={playbackSeq >= headSeq}
                  onClick={() => {
                    setPlaying(false);
                    const next = Math.min(headSeq, playbackSeq + 1);
                    setPlaybackSeq(next);
                    if (next >= headSeq) setFollowLive(true);
                  }}
                >
                  <DesktopIcon name="chevron-right" size="xs" />
                </button>
              </div>

              <input
                type="range"
                min={1}
                max={headSeq}
                value={Math.min(headSeq, Math.max(1, playbackSeq))}
                aria-label={ti("swarmPlaybackSliderLabel")}
                className="ls-swarm-scrubber__range"
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setPlaying(false);
                  setPlaybackSeq(next);
                  setFollowLive(next >= headSeq);
                }}
              />

              <button
                type="button"
                className="ls-swarm-live-snap"
                data-following={followLive && snapshot.live ? "true" : "false"}
                title={ti("swarmPlaybackLiveSnap")}
                onClick={() => {
                  setPlaying(false);
                  setFollowLive(true);
                  setPlaybackSeq(headSeq);
                }}
              >
                <StatusDot
                  tone={followLive && snapshot.live ? "ok" : "neutral"}
                  size="sm"
                />
                <span>{snapshot.live ? ti("swarmLive") : ti("swarmDone")}</span>
              </button>
            </div>

            <div className="ls-swarm-scrubber__controls">
              <span className="ls-swarm-scrubber__meta" data-tabular="">
                {playbackDerived.elapsed
                  ? ti("swarmPostsProgressElapsed", {
                      seq: playbackDerived.seq,
                      head: playbackDerived.head,
                      elapsed: playbackDerived.elapsed,
                    })
                  : ti("swarmPostsProgress", {
                      seq: playbackDerived.seq,
                      head: playbackDerived.head,
                    })}
              </span>

              <div className="ls-swarm-scrubber__right">
                <div
                  className="inspector-segmented ls-swarm-mode-switch"
                  role="group"
                  aria-label={ti("swarmGraphModeLabel")}
                >
                  <button
                    type="button"
                    className="inspector-segmented-btn"
                    aria-pressed={graphMode === "hive"}
                    onClick={() => setGraphMode("hive")}
                  >
                    {ti("swarmGraphHive")}
                  </button>
                  <button
                    type="button"
                    className="inspector-segmented-btn"
                    aria-pressed={graphMode === "mentions"}
                    onClick={() => setGraphMode("mentions")}
                  >
                    {ti("swarmGraphMentions")}
                  </button>
                </div>

                <Select
                  size="sm"
                  value={String(playbackSpeed)}
                  onValueChange={(v) =>
                    setPlaybackSpeed(Number(v) as PlaybackSpeed)
                  }
                  ariaLabel={ti("swarmPlaybackSpeedLabel")}
                  className="ls-swarm-speed-select"
                  options={[
                    { value: "0.5", label: "0.5×" },
                    { value: "1", label: "1×" },
                    { value: "2", label: "2×" },
                  ]}
                />

                <Button
                  size="sm"
                  variant="ghost"
                  leadingIcon="download"
                  onClick={handleExportSvg}
                >
                  {ti("swarmExportSvg")}
                </Button>
              </div>
            </div>

            {graphMode === "mentions" ? (
              <div className="ls-swarm-mentions-switches">
                <label className="ls-swarm-inline-switch">
                  <Switch
                    size="sm"
                    checked={hideInactive}
                    onCheckedChange={setHideInactive}
                    aria-label={ti("swarmHideInactive")}
                  />
                  <span>{ti("swarmHideInactive")}</span>
                </label>
                <label className="ls-swarm-inline-switch">
                  <Switch
                    size="sm"
                    checked={expandAll}
                    onCheckedChange={setExpandAll}
                    aria-label={ti("swarmExpandAll")}
                  />
                  <span>{ti("swarmExpandAll")}</span>
                </label>
              </div>
            ) : null}
          </div>

          <div className="ls-swarm-graph-stage inspector-panel-scroll">
            {graphMode === "hive" ? (
              <SwarmHiveSvg
                derived={playbackDerived}
                coordinatorLabel={ti("swarmRoleCoordinator")}
                doneRatioText={ti("swarmDoneRatio", {
                  done: playbackDerived.doneWorkers,
                  total: playbackDerived.totalWorkers,
                })}
                onSelectMember={(member) =>
                  handleMemberActivate(member.name, member.toolCallId)
                }
              />
            ) : (
              <SwarmMentionsSvg
                derived={playbackDerived}
                hideInactive={hideInactive}
                expandAll={expandAll}
                hoveredNode={hoveredNode}
                onHoverNode={setHoveredNode}
                onSelectMember={(member) =>
                  handleMemberActivate(member.name, member.toolCallId)
                }
                emptyLabel={ti("swarmGraphEmpty")}
                legendMention={ti("swarmLegendMention")}
                legendViaAll={ti("swarmLegendViaAll")}
                legendAllCount={ti("swarmLegendAllCount", {
                  count: playbackDerived.allMentionCount,
                })}
              />
            )}
          </div>
        </div>
      ) : null}

      <ImageLightboxDialog
        image={lightboxImage}
        gallery={lightboxGallery}
        onSelectImage={setLightboxImage}
        onClose={() => setLightboxImage(null)}
      />
    </div>
  );
}

function SwarmMemberCard({
  member,
  sessionId,
  latestPost,
  roleLabel,
  statusLabel,
  statusBadgeTone = "neutral",
  dimmed = false,
  hasSubagent,
  onClick,
}: {
  member: SwarmMember;
  sessionId?: string;
  latestPost?: SwarmPost;
  roleLabel?: string;
  statusLabel?: string;
  statusBadgeTone?: BadgeTone;
  dimmed?: boolean;
  hasSubagent: boolean;
  onClick: () => void;
}): JSX.Element {
  const workspaceText = formatMemberWorkspace(member);
  const previewText = latestPost?.text
    ? latestPost.text.replace(/\s+/g, " ").trim().slice(0, 140)
    : undefined;

  return (
    <button
      type="button"
      className="ls-swarm-member-card"
      data-member-name={member.name}
      data-state={member.state}
      data-dimmed={dimmed ? "true" : undefined}
      onClick={onClick}
    >
      <SwarmMemberAvatar
        sessionId={sessionId}
        name={member.name}
        role={member.role}
        dotTone={
          member.role === "coordinator"
            ? undefined
            : statusDotToneForMember(member.state)
        }
        dimmed={dimmed}
      />

      <div className="ls-swarm-member-card__body">
        <div className="ls-swarm-member-card__head">
          <div className="ls-swarm-member-card__id">
            <span className="ls-swarm-member-card__name">@{member.name}</span>
            {roleLabel ? (
              <span className="ls-swarm-member-card__role">{roleLabel}</span>
            ) : null}
            {statusLabel ? (
              <Badge tone={statusBadgeTone}>{statusLabel}</Badge>
            ) : null}
          </div>
          <div className="ls-swarm-member-card__meta" data-tabular="">
            {member.model ? (
              <span className="ls-swarm-member-card__model ls-truncate">
                {member.model}
              </span>
            ) : null}
            {member.lastPostSeq ? (
              <span className="ls-swarm-member-card__seq">
                #{member.lastPostSeq}
              </span>
            ) : null}
            {hasSubagent ? (
              <DesktopIcon
                name="chevron-right"
                size="xs"
                className="ls-swarm-member-card__chevron"
              />
            ) : null}
          </div>
        </div>

        {member.task ? (
          <div className="ls-swarm-member-card__task">{member.task}</div>
        ) : null}

        {member.currentActivity ? (
          <div className="ls-swarm-member-card__activity ls-truncate">
            {member.currentActivity}
          </div>
        ) : null}

        {workspaceText ? (
          <div className="ls-swarm-member-card__workspace ls-truncate">
            {workspaceText}
          </div>
        ) : null}

        {!member.currentActivity && previewText ? (
          <div className="ls-swarm-member-card__preview ls-truncate">
            {previewText}
          </div>
        ) : null}
      </div>
    </button>
  );
}

function SwarmHiveSvg({
  derived,
  coordinatorLabel,
  doneRatioText,
  onSelectMember,
}: {
  derived: DerivedSwarmAtSeq;
  coordinatorLabel: string;
  doneRatioText: string;
  onSelectMember: (member: SwarmMemberAtSeq) => void;
}): JSX.Element {
  const layout = useMemo(
    () =>
      computeHiveLayout(derived, {
        coordinatorLabel,
        doneRatioText,
      }),
    [coordinatorLabel, derived, doneRatioText],
  );

  return (
    <div className="ls-swarm-svg-wrap">
      <svg
        viewBox={layout.viewBox}
        className="ls-swarm-svg ls-swarm-svg--hive"
        role="img"
        aria-label={derived.title}
        data-testid="swarm-hive-svg"
      >
        {layout.cells.map((cell) => (
          <g
            key={cell.id}
            className="ls-swarm-hex"
            data-status={cell.status}
            data-hex-id={cell.id}
          >
            <polygon points={cell.points} className="ls-swarm-hex__poly" />
            {cell.kind === "coordinator" ? (
              <>
                <circle
                  cx={cell.cx}
                  cy={cell.cy - 22}
                  r={16}
                  className="ls-swarm-hex__coord-badge"
                />
                <text
                  x={cell.cx}
                  y={cell.cy - 17}
                  textAnchor="middle"
                  className="ls-swarm-hex__coord-glyph"
                >
                  C
                </text>
                <text
                  x={cell.cx}
                  y={cell.cy + 14}
                  textAnchor="middle"
                  className="ls-swarm-hex__title"
                >
                  {cell.title}
                </text>
                <text
                  x={cell.cx}
                  y={cell.cy + 31}
                  textAnchor="middle"
                  className="ls-swarm-hex__subtitle"
                >
                  {cell.subtitle}
                </text>
              </>
            ) : (
              <>
                {cell.titleLines.map((line, lineIdx) => (
                  <text
                    key={lineIdx}
                    x={cell.cx}
                    y={cell.cy - cell.radius * 0.55 + lineIdx * 14}
                    textAnchor="middle"
                    className="ls-swarm-hex__title"
                  >
                    {line}
                  </text>
                ))}
                <text
                  x={cell.cx}
                  y={cell.cy - cell.radius * 0.55 + cell.titleLines.length * 14 + 2}
                  textAnchor="middle"
                  className="ls-swarm-hex__subtitle"
                >
                  {cell.subtitle}
                </text>

                {cell.members.map(({ member, x, y, shortLabel }) => {
                  const statusTone = member.retired
                    ? "retired"
                    : member.active
                      ? "working"
                      : member.done
                        ? "done"
                        : "waiting";
                  return (
                    <g
                      key={member.name}
                      role="button"
                      tabIndex={0}
                      className="ls-swarm-hex-member"
                      data-member={member.name}
                      data-status={statusTone}
                      data-dimmed={
                        member.retired || !member.appeared ? "true" : undefined
                      }
                      onClick={() => onSelectMember(member)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectMember(member);
                        }
                      }}
                    >
                      <title>{`@${member.name}${member.task ? ` — ${member.task}` : ""}`}</title>
                      <circle
                        cx={x}
                        cy={y}
                        r={10}
                        className="ls-swarm-hex-member__node"
                      />
                      <text
                        x={x}
                        y={y + 3.5}
                        textAnchor="middle"
                        className="ls-swarm-hex-member__initial"
                      >
                        {member.name.slice(0, 1).toUpperCase()}
                      </text>
                      <circle
                        cx={x + 7.5}
                        cy={y - 7.5}
                        r={3.2}
                        className="ls-swarm-hex-member__dot"
                        data-status={statusTone}
                      />
                      <text
                        x={x}
                        y={y + 20}
                        textAnchor="middle"
                        className="ls-swarm-hex-member__label"
                      >
                        {shortLabel}
                      </text>
                    </g>
                  );
                })}
              </>
            )}
          </g>
        ))}
      </svg>
    </div>
  );
}

function SwarmMentionsSvg({
  derived,
  hideInactive,
  expandAll,
  hoveredNode,
  onHoverNode,
  onSelectMember,
  emptyLabel,
  legendMention,
  legendViaAll,
  legendAllCount,
}: {
  derived: DerivedSwarmAtSeq;
  hideInactive: boolean;
  expandAll: boolean;
  hoveredNode: string | null;
  onHoverNode: (name: string | null) => void;
  onSelectMember: (member: SwarmMemberAtSeq) => void;
  emptyLabel: string;
  legendMention: string;
  legendViaAll: string;
  legendAllCount: string;
}): JSX.Element {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const arrowId = `ls-swarm-arrow-${uid}`;
  const arrowAccentId = `ls-swarm-arrow-accent-${uid}`;

  const layout = useMemo(
    () => computeMentionsLayout(derived, { hideInactive, expandAll }),
    [derived, expandAll, hideInactive],
  );

  if (layout.nodes.length === 0) {
    return <EmptyState compact icon="grid" title={emptyLabel} />;
  }

  return (
    <div className="ls-swarm-mentions-wrap">
      <svg
        viewBox={layout.viewBox}
        className="ls-swarm-svg ls-swarm-svg--mentions"
        role="img"
        aria-label={derived.title}
        data-testid="swarm-mentions-svg"
      >
        <defs>
          <marker
            id={arrowId}
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 9 5 L 0 8.5 z" className="ls-swarm-arrow-head" />
          </marker>
          <marker
            id={arrowAccentId}
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path
              d="M 0 1.5 L 9 5 L 0 8.5 z"
              className="ls-swarm-arrow-head ls-swarm-arrow-head--accent"
            />
          </marker>
        </defs>

        <g className="ls-swarm-edges">
          {layout.edges.map((edge) => {
            const isConnected =
              hoveredNode !== null &&
              (edge.from === hoveredNode || edge.to === hoveredNode);
            const isDimmed = hoveredNode !== null && !isConnected;
            return (
              <g
                key={edge.id}
                className="ls-swarm-edge"
                data-from={edge.from}
                data-to={edge.to}
                data-via-all={edge.viaAll ? "true" : undefined}
                data-highlighted={isConnected ? "true" : undefined}
                data-dimmed={isDimmed ? "true" : undefined}
              >
                <path
                  d={edge.path}
                  fill="none"
                  strokeWidth={edge.strokeWidth}
                  strokeDasharray={edge.viaAll ? "4 4" : undefined}
                  markerEnd={`url(#${isConnected ? arrowAccentId : arrowId})`}
                  className="ls-swarm-edge__path"
                />
                {edge.count >= 2 ? (
                  <g className="ls-swarm-edge__count">
                    <rect
                      x={edge.labelX - 10}
                      y={edge.labelY - 8}
                      width={20}
                      height={16}
                      rx={4}
                      className="ls-swarm-edge__count-bg"
                    />
                    <text
                      x={edge.labelX}
                      y={edge.labelY + 3.5}
                      textAnchor="middle"
                      className="ls-swarm-edge__count-text"
                    >
                      {edge.count}
                    </text>
                  </g>
                ) : null}
              </g>
            );
          })}
        </g>

        <g className="ls-swarm-nodes">
          {layout.nodes.map((node) => {
            const x = node.x - node.width / 2;
            const y = node.y - node.height / 2;
            const isHovered = hoveredNode === node.member.name;
            const dotStatus = node.member.retired
              ? "retired"
              : node.member.active
                ? "working"
                : "ok";
            return (
              <g
                key={node.member.name}
                role="button"
                tabIndex={0}
                className="ls-swarm-node"
                data-node-name={node.member.name}
                data-retired={node.member.retired ? "true" : undefined}
                data-hovered={isHovered ? "true" : undefined}
                onMouseEnter={() => onHoverNode(node.member.name)}
                onMouseLeave={() => onHoverNode(null)}
                onFocus={() => onHoverNode(node.member.name)}
                onBlur={() => onHoverNode(null)}
                onClick={() => onSelectMember(node.member)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectMember(node.member);
                  }
                }}
              >
                <title>{`@${node.member.name} (${node.member.postCount})`}</title>
                <rect
                  x={x}
                  y={y}
                  width={node.width}
                  height={node.height}
                  rx={15}
                  strokeDasharray={node.member.retired ? "3 3" : undefined}
                  className="ls-swarm-node__pill"
                />
                <circle
                  cx={x + 14}
                  cy={node.y}
                  r={3.5}
                  className="ls-swarm-node__dot"
                  data-status={dotStatus}
                />
                <text
                  x={x + 24}
                  y={node.y + 4}
                  className="ls-swarm-node__label"
                >
                  {node.label}
                </text>
              </g>
            );
          })}
        </g>
      </svg>

      <footer className="ls-swarm-mentions-legend">
        <span className="ls-swarm-legend-item">
          <span className="ls-swarm-legend-line" aria-hidden="true" />
          <span>{legendMention}</span>
        </span>
        <span className="ls-swarm-legend-item">
          <span
            className="ls-swarm-legend-line ls-swarm-legend-line--dashed"
            aria-hidden="true"
          />
          <span>{legendViaAll}</span>
        </span>
        {layout.allMentionCount > 0 ? (
          <Badge variant="tag" tone="neutral">
            {legendAllCount}
          </Badge>
        ) : null}
      </footer>
    </div>
  );
}
