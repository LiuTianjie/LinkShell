import type { SwarmPost, SwarmSnapshot } from "@linkshell/wire";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { useActions, useClient } from "./client";
import {
  isSwarmUnsupportedError,
  mergeSwarmSnapshot,
  SWARM_PROBE_AFTER_SEQ,
} from "./swarm-model";

const LIVE_POLL_MS = 2500;
const PROBE_POLL_MS = 6000;
const MAX_CACHED_SCREENSHOTS = 24;

export interface LoadedSwarmScreenshot {
  mimeType: string;
  dataUrl: string;
}

/**
 * Full Antigravity Swarm Board data hook:
 * - Initial snapshot load via `store.loadSwarm(sessionId)`
 * - Incremental `afterSeq` polling while live & active (pauses in background)
 * - On-demand `postSeq` full-post expansion with `afterSeq` to avoid re-downloading board posts
 * - On-demand `screenshotPath` scoped screenshot loading with `afterSeq` & bounded LRU cache
 * - Session-scope guards so mid-flight completions cannot overwrite state after switching sessions
 * - Graceful silent degradation when connected to an older host without `sessions.swarm`
 */
export function useSwarm(sessionId: string, opts: { active?: boolean } = {}) {
  const active = opts.active ?? true;
  const { loadSwarm } = useActions();
  const online = useClient((state) => state.status === "online");
  const sessionState = useClient((state) => state.sessions[sessionId]?.state);
  const sessionRunning = sessionState === "running" || sessionState === "waiting";

  const [snapshot, setSnapshot] = useState<SwarmSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [expandingSeqs, setExpandingSeqs] = useState<ReadonlySet<number>>(() => new Set());
  const [screenshots, setScreenshots] = useState<Record<string, LoadedSwarmScreenshot>>({});
  const [loadingScreenshots, setLoadingScreenshots] = useState<ReadonlySet<string>>(() => new Set());
  const [failedScreenshots, setFailedScreenshots] = useState<ReadonlySet<string>>(() => new Set());

  const snapshotRef = useRef<SwarmSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  const scopeGenRef = useRef(0);
  const expandedPostsRef = useRef<Map<number, SwarmPost>>(new Map());
  const screenshotOrderRef = useRef<string[]>([]);
  const screenshotsInFlightRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const inFlightPollRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset per-session caches and invalidate any in-flight requests when switching sessions.
  useEffect(() => {
    scopeGenRef.current += 1;
    snapshotRef.current = null;
    inFlightPollRef.current = false;
    expandedPostsRef.current.clear();
    screenshotOrderRef.current = [];
    screenshotsInFlightRef.current.clear();
    setSnapshot(null);
    setLoading(true);
    setRefreshing(false);
    setError(null);
    setUnsupported(false);
    setExpandingSeqs(new Set());
    setScreenshots({});
    setLoadingScreenshots(new Set());
    setFailedScreenshots(new Set());
  }, [sessionId]);

  const fetchSnapshot = useCallback(
    async (mode: "full" | "incremental" | "refresh") => {
      if (!sessionId || !online || unsupported) return;
      if (inFlightPollRef.current && mode === "incremental") return;

      const reqSessionId = sessionId;
      const reqGen = scopeGenRef.current;
      const isCurrent = () =>
        mountedRef.current &&
        activeSessionRef.current === reqSessionId &&
        scopeGenRef.current === reqGen;

      inFlightPollRef.current = true;
      if (mode === "refresh") setRefreshing(true);
      else if (mode === "full" && !snapshotRef.current) setLoading(true);

      try {
        const current = snapshotRef.current;
        const afterSeq = mode === "incremental" && current ? current.head : undefined;
        const res = await loadSwarm(reqSessionId, afterSeq !== undefined ? { afterSeq } : undefined);
        if (!isCurrent()) return;
        setError(null);
        setUnsupported(false);
        setSnapshot((prev) => mergeSwarmSnapshot(mode === "full" ? null : prev, res.swarm, expandedPostsRef.current));
      } catch (reason) {
        if (!isCurrent()) return;
        if (isSwarmUnsupportedError(reason)) {
          setUnsupported(true);
          setError(null);
        } else if (mode !== "incremental" || !snapshotRef.current) {
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      } finally {
        if (isCurrent()) {
          inFlightPollRef.current = false;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [loadSwarm, online, sessionId, unsupported],
  );

  // Initial load on mount / reconnect.
  useEffect(() => {
    if (!active || !online || unsupported) {
      if (!online && !snapshotRef.current) setLoading(false);
      return;
    }
    void fetchSnapshot("full");
  }, [active, online, unsupported, fetchSnapshot]);

  // Incremental live polling via `afterSeq` while swarm is live or session is active.
  const shouldPoll = active && online && !unsupported && Boolean(snapshot?.live || sessionRunning);
  useEffect(() => {
    if (!shouldPoll) return;
    let foreground = AppState.currentState === "active";
    const sub = AppState.addEventListener("change", (next) => {
      const wasBackground = !foreground;
      foreground = next === "active";
      if (foreground && wasBackground) void fetchSnapshot("incremental");
    });
    const timer = setInterval(() => {
      if (foreground) void fetchSnapshot("incremental");
    }, LIVE_POLL_MS);
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [shouldPoll, fetchSnapshot]);

  const refresh = useCallback(() => fetchSnapshot("refresh"), [fetchSnapshot]);

  const expandPost = useCallback(
    async (postSeq: number): Promise<SwarmPost | undefined> => {
      const cached = expandedPostsRef.current.get(postSeq);
      if (cached && !cached.truncated) return cached;
      if (!sessionId || !online || unsupported) return undefined;

      const reqSessionId = sessionId;
      const reqGen = scopeGenRef.current;
      const isCurrent = () =>
        mountedRef.current &&
        activeSessionRef.current === reqSessionId &&
        scopeGenRef.current === reqGen;

      setExpandingSeqs((prev) => new Set(prev).add(postSeq));
      try {
        const afterSeq = snapshotRef.current?.head ?? 0;
        const res = await loadSwarm(reqSessionId, { afterSeq, postSeq });
        if (!isCurrent()) return undefined;
        const fullPost = res.post;
        if (fullPost) {
          expandedPostsRef.current.set(postSeq, { ...fullPost, truncated: false });
          setSnapshot((prev) => {
            const base = res.swarm ? mergeSwarmSnapshot(prev, res.swarm, expandedPostsRef.current) : prev;
            if (!base) return base;
            return {
              ...base,
              posts: base.posts.map((entry) =>
                entry.seq === postSeq ? { ...entry, text: fullPost.text, truncated: false } : entry,
              ),
            };
          });
        }
        return fullPost;
      } catch {
        return undefined;
      } finally {
        if (isCurrent()) {
          setExpandingSeqs((prev) => {
            const next = new Set(prev);
            next.delete(postSeq);
            return next;
          });
        }
      }
    },
    [loadSwarm, online, sessionId, unsupported],
  );

  const loadScreenshot = useCallback(
    async (screenshotPath: string): Promise<LoadedSwarmScreenshot | undefined> => {
      if (!screenshotPath || !sessionId || !online || unsupported) return undefined;
      if (screenshotsInFlightRef.current.has(screenshotPath)) return undefined;

      const reqSessionId = sessionId;
      const reqGen = scopeGenRef.current;
      const isCurrent = () =>
        mountedRef.current &&
        activeSessionRef.current === reqSessionId &&
        scopeGenRef.current === reqGen;

      screenshotsInFlightRef.current.add(screenshotPath);
      setLoadingScreenshots((prev) => new Set(prev).add(screenshotPath));
      setFailedScreenshots((prev) => {
        if (!prev.has(screenshotPath)) return prev;
        const next = new Set(prev);
        next.delete(screenshotPath);
        return next;
      });
      try {
        const afterSeq = snapshotRef.current?.head ?? 0;
        const res = await loadSwarm(reqSessionId, { afterSeq, screenshotPath });
        if (!isCurrent()) return undefined;
        if (!res.screenshot) {
          setFailedScreenshots((prev) => new Set(prev).add(screenshotPath));
          return undefined;
        }
        const loaded = res.screenshot;
        const order = screenshotOrderRef.current.filter((p) => p !== screenshotPath);
        order.push(screenshotPath);
        const evicted = order.length > MAX_CACHED_SCREENSHOTS ? order.splice(0, order.length - MAX_CACHED_SCREENSHOTS) : [];
        screenshotOrderRef.current = order;
        setScreenshots((prev) => {
          const next = { ...prev, [screenshotPath]: loaded };
          for (const old of evicted) delete next[old];
          return next;
        });
        return loaded;
      } catch {
        if (isCurrent()) {
          setFailedScreenshots((prev) => new Set(prev).add(screenshotPath));
        }
        return undefined;
      } finally {
        if (isCurrent()) {
          screenshotsInFlightRef.current.delete(screenshotPath);
          setLoadingScreenshots((prev) => {
            const next = new Set(prev);
            next.delete(screenshotPath);
            return next;
          });
        }
      }
    },
    [loadSwarm, online, sessionId, unsupported],
  );

  return {
    snapshot,
    loading,
    refreshing,
    error,
    unsupported,
    refresh,
    expandPost,
    expandingSeqs,
    screenshots,
    loadingScreenshots,
    failedScreenshots,
    loadScreenshot,
  };
}

/**
 * Lightweight session-level probe used by SessionScreen and SubagentsScreen to detect
 * whether this session has an active or historical Swarm board.
 * - Uses `afterSeq: SWARM_PROBE_AFTER_SEQ` so the host skips transferring board posts
 * - Pauses polling in background (`AppState`) and when the screen loses focus (`enabled: false`)
 * - Avoids duplicate initial RPC when `swarm.live` transitions to `true`
 * - Fails silently on older hosts without `sessions.swarm`
 */
export function useSwarmProbe(
  sessionId: string,
  opts: { enabled: boolean; hintActive?: boolean },
): SwarmSnapshot | null {
  const { enabled, hintActive = false } = opts;
  const { loadSwarm } = useActions();
  const online = useClient((state) => state.status === "online");
  const [swarm, setSwarm] = useState<SwarmSnapshot | null>(null);
  const [unsupported, setUnsupported] = useState(false);

  const mountedRef = useRef(true);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  const scopeGenRef = useRef(0);
  const inFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeGenRef.current += 1;
    inFlightRef.current = false;
    setSwarm(null);
    setUnsupported(false);
  }, [sessionId]);

  const probeOnce = useCallback(() => {
    if (!enabled || !online || unsupported || !sessionId) return;
    if (inFlightRef.current) return;

    const reqSessionId = sessionId;
    const reqGen = scopeGenRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      activeSessionRef.current === reqSessionId &&
      scopeGenRef.current === reqGen;

    inFlightRef.current = true;
    void loadSwarm(reqSessionId, { afterSeq: SWARM_PROBE_AFTER_SEQ })
      .then((res) => {
        if (!isCurrent()) return;
        setSwarm(res.swarm);
      })
      .catch((reason: unknown) => {
        if (!isCurrent()) return;
        if (isSwarmUnsupportedError(reason)) setUnsupported(true);
      })
      .finally(() => {
        if (isCurrent()) inFlightRef.current = false;
      });
  }, [enabled, online, unsupported, sessionId, loadSwarm]);

  // Initial one-shot probe on mount / reconnect / swarm hint activation (no `swarm?.live` dep -> no duplicate RPC).
  useEffect(() => {
    if (!enabled || !online || unsupported || !sessionId) return;
    probeOnce();
  }, [enabled, online, unsupported, sessionId, hintActive, probeOnce]);

  // Foreground-only periodic polling while active hint or live swarm.
  const shouldPoll = enabled && online && !unsupported && Boolean(sessionId) && Boolean(hintActive || swarm?.live);
  useEffect(() => {
    if (!shouldPoll) return;
    let foreground = AppState.currentState === "active";
    const sub = AppState.addEventListener("change", (next) => {
      const wasBackground = !foreground;
      foreground = next === "active";
      if (foreground && wasBackground) probeOnce();
    });
    const timer = setInterval(() => {
      if (foreground) probeOnce();
    }, PROBE_POLL_MS);
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [shouldPoll, probeOnce]);

  return swarm;
}
