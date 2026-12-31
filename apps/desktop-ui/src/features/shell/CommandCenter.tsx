import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import {
  DESKTOP_LOCAL,
  hasDesktopSidecar,
  isElectronRuntime,
  postDesktopMessage,
} from "../../bridge/desktop-bridge";
import {
  canUseFusionMode,
  computerNames,
  connectAndStartComputerFusion,
  engine,
  fusionStore,
  MANAGE_PAGES,
  routerStore,
  saveLocal,
  sessionGroup,
  sessionTitle,
  stripMarkdownNoise,
  stopComputerFusion,
  STORAGE_KEYS,
  useActiveDesktopPlatform,
  useI18n,
  useRouter,
  waitingLabel,
  type Computer,
  type ManagePage,
} from "../../core";
import {
  DESKTOP_SHORTCUTS,
  formatShortcut,
  requestComposerFocus,
} from "../../bridge/shortcuts";
import { openFileTabInInspector } from "../inspector/inspector-tabs-store";
import { sessionKeyOf, sessionUiStore } from "../session/session-helpers";
import { useContentSearch } from "./use-content-search";
import { AgentMark, DesktopIcon, type DesktopIconName } from "../../icons";
import { Dialog, isImeComposing, Kbd, StatusDot } from "../../primitives";
import { applyDesktopAppearance, type ThemeMode } from "../../theme";
import {
  computerPlatformIcon,
  currentFusionCapabilityEnv,
  displayComputerName,
  folderBasename,
  sessionRecency,
  shortenHomePath,
  switchToComputer,
  useConnectionStore,
  useRetainedMetadataConnections,
} from "./shell-helpers";
import type { DesktopPlatform } from "../../bridge/desktop-bridge";
import type { SessionSummary } from "@linkshell/wire";
import "./CommandCenter.css";

const FRECENCY_STORAGE_KEY = "linkshell.desktop.commandFrecency.v1";
const MAX_FRECENCY_ENTRIES = 80;

export interface CommandFrecencyEntry {
  count: number;
  lastUsed: number;
}

export type CommandPaletteMode = "all" | "commands" | "files" | "sessions";

export function parseCommandPaletteQuery(raw: string): {
  mode: CommandPaletteMode;
  search: string;
} {
  const trimmedStart = raw.trimStart();
  if (trimmedStart.startsWith(">")) {
    return { mode: "commands", search: trimmedStart.slice(1).trim() };
  }
  if (trimmedStart.startsWith("@")) {
    return { mode: "files", search: trimmedStart.slice(1).trim() };
  }
  if (trimmedStart.startsWith("#")) {
    return { mode: "sessions", search: trimmedStart.slice(1).trim() };
  }
  return { mode: "all", search: raw.trim() };
}

export function readCommandFrecency(): Record<string, CommandFrecencyEntry> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(FRECENCY_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, CommandFrecencyEntry> = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue;
      const count = (entry as CommandFrecencyEntry).count;
      const lastUsed = (entry as CommandFrecencyEntry).lastUsed;
      if (
        typeof count === "number" &&
        Number.isFinite(count) &&
        count > 0 &&
        typeof lastUsed === "number" &&
        Number.isFinite(lastUsed)
      ) {
        out[id] = { count, lastUsed };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function recordCommandUsage(id: string, now = Date.now()): void {
  if (!id) return;
  try {
    if (typeof localStorage === "undefined") return;
    const map = readCommandFrecency();
    const prev = map[id];
    map[id] = { count: (prev?.count ?? 0) + 1, lastUsed: now };
    const entries = Object.entries(map);
    if (entries.length > MAX_FRECENCY_ENTRIES) {
      entries.sort((a, b) => b[1].lastUsed - a[1].lastUsed);
      const trimmed = Object.fromEntries(entries.slice(0, MAX_FRECENCY_ENTRIES));
      localStorage.setItem(FRECENCY_STORAGE_KEY, JSON.stringify(trimmed));
      return;
    }
    localStorage.setItem(FRECENCY_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Never let storage errors block command execution.
  }
}

export function computeFrecencyBonus(
  entry: CommandFrecencyEntry | undefined,
  now = Date.now(),
): number {
  if (!entry || entry.count <= 0) return 0;
  const ageMs = Math.max(0, now - entry.lastUsed);
  const hourMs = 3_600_000;
  const dayMs = 24 * hourMs;
  const decay =
    ageMs < hourMs
      ? 2.0
      : ageMs < dayMs
        ? 1.4
        : ageMs < 7 * dayMs
          ? 1.0
          : ageMs < 30 * dayMs
            ? 0.6
            : 0.3;
  return Math.min(60, Math.round(Math.log2(entry.count + 1) * 14 * decay));
}

/** A word starts at the beginning, after a separator, or at a camelCase hump. */
function startsWord(raw: string, i: number): boolean {
  if (i === 0) return true;
  if (/[\s/\\._:()[\]{}-]/.test(raw[i - 1]!)) return true;
  return /[a-z0-9]/.test(raw[i - 1]!) && /[A-Z]/.test(raw[i]!);
}

/**
 * The best positions matching `token` in order where every run starts a word ("cc" finds
 * CommandCenter), with its score; null when there are none. Letters scattered through unrelated
 * words don't match, and Chinese matches only as written (it has no word starts).
 */
function humpMatch(token: string, raw: string): (number[] & { score?: number }) | null {
  const text = raw.toLowerCase();
  type Path = { score: number; at: number[] };
  let ends = new Map<number, Path>();
  for (let j = 0; j < token.length; j += 1) {
    const next = new Map<number, Path>();
    // The best path ending at least two before `i`, its score ranked with the gap penalty (2 per skipped letter).
    let jumpFrom: Path | undefined;
    let jumpRank = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < text.length; i += 1) {
      const earlier = j > 0 ? ends.get(i - 2) : undefined;
      if (earlier && earlier.score + 2 * (i - 2) > jumpRank) {
        jumpFrom = earlier;
        jumpRank = earlier.score + 2 * (i - 2);
      }
      if (text[i] !== token[j]) continue;
      const word = startsWord(raw, i);
      let best: Path | undefined;
      if (j === 0) {
        if (word) best = { score: 22 - Math.min(i, 20), at: [i] };
      } else {
        const run = ends.get(i - 1);
        if (run) best = { score: run.score + 16, at: [...run.at, i] };
        if (word && jumpFrom) {
          const jumped = { score: jumpRank - 2 * (i - 1) + 22, at: [...jumpFrom.at, i] };
          if (!best || jumped.score > best.score) best = jumped;
        }
      }
      if (best) next.set(i, best);
    }
    if (next.size === 0) return null;
    ends = next;
  }
  let winner: Path | undefined;
  for (const path of ends.values()) if (!winner || path.score > winner.score) winner = path;
  return winner ? Object.assign(winner.at, { score: winner.score }) : null;
}

function collectMatchIndices(text: string, query: string): boolean[] | null {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed || !text) return null;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const lower = text.toLowerCase();
  const flags = new Array<boolean>(text.length).fill(false);
  let matchedAny = false;

  for (const token of tokens) {
    const exactIdx = lower.indexOf(token);
    if (exactIdx >= 0) {
      for (let i = exactIdx; i < exactIdx + token.length; i += 1) {
        flags[i] = true;
      }
      matchedAny = true;
      continue;
    }
    const positions = humpMatch(token, text);
    if (positions) {
      for (const pos of positions) flags[pos] = true;
      matchedAny = true;
    }
  }

  return matchedAny ? flags : null;
}

/** Highlights matching query substrings/characters inside `<mark className="ls-cmd-match">`. */
export function highlightCommandMatches(text: string, query: string): ReactNode {
  const flags = collectMatchIndices(text, query);
  if (!flags) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const isMatch = flags[cursor] === true;
    let end = cursor + 1;
    while (end < text.length && (flags[end] === true) === isMatch) {
      end += 1;
    }
    const slice = text.slice(cursor, end);
    if (isMatch) {
      parts.push(
        <mark key={cursor} className="ls-cmd-match">
          {slice}
        </mark>,
      );
    } else {
      parts.push(slice);
    }
    cursor = end;
  }
  return parts;
}

function scoreTokenMatch(token: string, text: string, rawText = text): number {
  if (!token) return 0;
  const idx = text.indexOf(token);
  if (idx >= 0) {
    let score = 100 - Math.min(idx, 60);
    const camelBoundary =
      idx > 0 && /[a-z]/.test(rawText[idx - 1]!) && /[A-Z]/.test(rawText[idx]!);
    if (idx === 0) score += 40;
    else if (/[\s/\\._:-]/.test(text[idx - 1]!) || camelBoundary) score += 25;
    return score;
  }
  const humps = humpMatch(token, rawText);
  return humps ? Math.max(1, humps.score ?? 1) : -1;
}

/** Returns `-1` when no match, or a positive relevance score favoring exact prefixes & tight fuzzy runs. */
export function fuzzyMatchScore(
  query: string,
  title: string,
  subtitle = "",
  keywords = "",
  group = "",
): number {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return 0;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const titleLower = title.toLowerCase();
  const subLower = subtitle.toLowerCase();
  const extraRaw = `${keywords} ${group}`;
  const extraLower = extraRaw.toLowerCase();
  const combinedRaw = `${title} ${subtitle} ${extraRaw}`;
  const combined = `${titleLower} ${subLower} ${extraLower}`;
  let total = 0;
  for (const tok of tokens) {
    const tScore = scoreTokenMatch(tok, titleLower, title);
    const sScore = scoreTokenMatch(tok, subLower, subtitle);
    const eScore = scoreTokenMatch(tok, extraLower, extraRaw);
    const best = Math.max(tScore * 2, sScore * 1.3, eScore);
    if (best < 0) {
      const cScore = scoreTokenMatch(tok, combined, combinedRaw);
      if (cScore < 0) return -1;
      total += cScore;
    } else {
      total += best;
    }
  }
  return total;
}

interface CommandCenterProps {
  onRequestNewSession: (computerKey?: string, cwd?: string) => void;
  onOpenLocalPairingQr?: () => void;
  platformOverride?: DesktopPlatform;
}

interface CommandActionItem {
  id: string;
  kind: "command" | "session" | "file";
  group: string;
  /** Which session the item opens, so content matches don't repeat one already listed. */
  sessionKey?: string;
  /** The subtitle is the point (a matched message): it gets a line of its own. */
  multiline?: boolean;
  title: string;
  subtitle?: string;
  keywords: string;
  icon: DesktopIconName | ReactNode;
  shortcut?: string;
  run: () => void;
}

const MANAGE_PAGE_ICONS: Record<ManagePage, DesktopIconName> = {
  overview: "host-daemon",
  devices: "phone-device",
  password: "lock",
  usage: "usage-meter",
  log: "file-text",
  updates: "sparkles",
  settings: "settings",
};

export function CommandCenter({
  onRequestNewSession,
  onOpenLocalPairingQr,
  platformOverride,
}: CommandCenterProps) {
  const { locale, t } = useI18n();
  const activePlatform = useActiveDesktopPlatform(platformOverride);
  const open = useRouter((s) => s.commandCenterOpen);
  const setOpen = useRouter((s) => s.setCommandCenterOpen);
  const navigate = useRouter((s) => s.navigate);
  const openSession = useRouter((s) => s.openSession);
  const openScreen = useRouter((s) => s.openScreen);
  const openFusion = useRouter((s) => s.openFusion);
  const openSystemModal = useRouter((s) => s.openSystemModal);
  const toggleSidebar = useRouter((s) => s.toggleSidebar);
  const toggleInspector = useRouter((s) => s.toggleInspector);
  const toggleBottomDock = useRouter((s) => s.toggleBottomDock);
  const setConnectModalOpen = useRouter((s) => s.setConnectModalOpen);
  const setShortcutSheetOpen = useRouter((s) => s.setShortcutSheetOpen);

  const computers = useStore(engine.state, (s) => s.computers);
  const localComputer = useStore(engine.state, (s) => s.localComputer);
  const activeConnection = useStore(engine.state, (s) => s.connection);
  const names = useStore(computerNames.store);
  const fusionByComputer = useStore(fusionStore, (s) => s.byComputer);
  // The palette is mounted all the time; read the lists only while it is open, or every session
  // summary rebuilds its item list in the background.
  const sessionsMap = useConnectionStore(activeConnection, (s) => (open ? s.sessions : undefined));
  const projectsList = useConnectionStore(activeConnection, (s) => (open ? s.projects : undefined));
  const retainedConnections = useRetainedMetadataConnections(computers, open);

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [frecencyRevision, setFrecencyRevision] = useState(0);
  const [projectFiles, setProjectFiles] = useState<Array<{ path: string; relativePath: string }>>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const activeRoute = useRouter((s) => s.activeRoute);
  const activeRouteKind = activeRoute.kind;
  const inSession = activeRouteKind === "session";
  const linkStatus = useConnectionStore(activeConnection, (s) => (open ? s.status : undefined));

  const parsedQuery = useMemo(() => parseCommandPaletteQuery(query), [query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      setProjectFiles([]);
      setFilesLoading(false);
      setFrecencyRevision((rev) => rev + 1);
      queueMicrotask(() => {
        inputRef.current?.focus({ preventScroll: true });
      });
    }
  }, [open]);

  const activeComputer: Computer | undefined =
    activeConnection?.computer ?? localComputer ?? computers[0];
  const activeComputerKey = activeComputer?.key ?? DESKTOP_LOCAL;

  const activeProjectCwd = useMemo(() => {
    if (activeRoute.kind === "session") {
      return sessionsMap?.[activeRoute.sessionId]?.cwd;
    }
    if (activeRoute.kind === "new-session" && activeRoute.cwd) {
      return activeRoute.cwd;
    }
    if (activeRoute.kind === "files" && activeRoute.path) {
      return activeRoute.path;
    }
    const latestSession = Object.values(sessionsMap ?? {})
      .filter((s) => !s.archived && Boolean(s.cwd))
      .sort((a, b) => sessionRecency(b) - sessionRecency(a))[0];
    return latestSession?.cwd ?? projectsList?.[0]?.cwd;
  }, [activeRoute, projectsList, sessionsMap]);

  // `@` mode: query current project files via `fs.projectFiles`
  useEffect(() => {
    if (!open || parsedQuery.mode !== "files") {
      setFilesLoading(false);
      return undefined;
    }
    if (!activeConnection || linkStatus !== "online" || !activeProjectCwd) {
      setProjectFiles([]);
      setFilesLoading(false);
      return undefined;
    }
    let cancelled = false;
    setFilesLoading(true);
    const timer = setTimeout(() => {
      void activeConnection.link
        .call("fs.projectFiles", {
          cwd: activeProjectCwd,
          query: parsedQuery.search || undefined,
          limit: 30,
        })
        .then((res) => {
          if (cancelled) return;
          const files = Array.isArray(res?.files)
            ? res.files
                .filter((file) => !file.isDir)
                .map((file) => ({
                  path: file.path,
                  relativePath: file.relativePath || file.path,
                }))
            : [];
          setProjectFiles(files);
          setFilesLoading(false);
        })
        .catch(() => {
          if (cancelled) return;
          setProjectFiles([]);
          setFilesLoading(false);
        });
    }, 60);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, parsedQuery.mode, parsedQuery.search, activeConnection, linkStatus, activeProjectCwd]);

  const setTheme = (mode: ThemeMode) => {
    saveLocal(STORAGE_KEYS.appearance, mode);
    applyDesktopAppearance(mode);
    if (isElectronRuntime()) {
      postDesktopMessage({ action: "appearance", value: mode });
    }
  };

  const allItems = useMemo<CommandActionItem[]>(() => {
    const items: CommandActionItem[] = [];
    const groupTriage = t("desktop.timeline.waitingAction");
    const groupFusion = t("desktop.fusion.title");
    const groupQuick = t("desktop.shell.paletteWorkspace");
    const groupSessions = t("desktop.nav.sessions");
    const groupNewInProject = t("desktop.shell.paletteNewInProject");
    const groupComputers = t("desktop.nav.computers");
    const groupSystem = t("desktop.localManagement");

    // Aggregate all sessions and projects across every online computer + activeConnection.
    const computerByKey = new Map<string, Computer>();
    for (const c of computers) computerByKey.set(c.key, c);
    if (localComputer && !computerByKey.has(localComputer.key)) {
      computerByKey.set(localComputer.key, localComputer);
    }
    if (activeConnection && !computerByKey.has(activeConnection.computer.key)) {
      computerByKey.set(activeConnection.computer.key, activeConnection.computer);
    }

    const sessionEntries: Array<{
      computerKey: string;
      computer?: Computer;
      computerLabel: string;
      session: SessionSummary;
    }> = [];
    const seenSessions = new Set<string>();
    const projectEntries: Array<{
      computerKey: string;
      computer?: Computer;
      computerLabel: string;
      path: string;
      name: string;
    }> = [];
    const seenProjects = new Set<string>();

    const collectFromSnapshot = (
      compKey: string,
      comp: Computer | undefined,
      sessRecord: Record<string, SessionSummary> | undefined,
      projs: readonly { cwd: string; name?: string }[] | undefined,
    ) => {
      const compLabel = displayComputerName(comp, names, locale);
      for (const session of Object.values(sessRecord ?? {})) {
        if (session.archived) continue;
        const dedupeKey = `${compKey}\n${session.id}`;
        if (seenSessions.has(dedupeKey)) continue;
        seenSessions.add(dedupeKey);
        sessionEntries.push({
          computerKey: compKey,
          computer: comp,
          computerLabel: compLabel,
          session,
        });
        if (session.cwd) {
          const pKey = `${compKey}\n${session.cwd}`;
          if (!seenProjects.has(pKey)) {
            seenProjects.add(pKey);
            projectEntries.push({
              computerKey: compKey,
              computer: comp,
              computerLabel: compLabel,
              path: session.cwd,
              name: folderBasename(session.cwd),
            });
          }
        }
      }
      for (const proj of projs ?? []) {
        if (!proj.cwd) continue;
        const pKey = `${compKey}\n${proj.cwd}`;
        if (seenProjects.has(pKey)) continue;
        seenProjects.add(pKey);
        projectEntries.push({
          computerKey: compKey,
          computer: comp,
          computerLabel: compLabel,
          path: proj.cwd,
          name: proj.name || folderBasename(proj.cwd),
        });
      }
    };

    if (activeConnection) {
      collectFromSnapshot(
        activeConnection.computer.key,
        activeConnection.computer,
        sessionsMap,
        projectsList,
      );
    }
    for (const [compKey, conn] of Object.entries(retainedConnections)) {
      if (activeConnection && compKey === activeConnection.computer.key) continue;
      const snap = conn.store.getState();
      collectFromSnapshot(
        compKey,
        computerByKey.get(compKey) ?? conn.computer,
        snap.sessions,
        snap.projects,
      );
    }

    sessionEntries.sort((a, b) => sessionRecency(b.session) - sessionRecency(a.session));
    const multiComputer = computerByKey.size > 1;

    // 0. Quick Approval / Triage Navigation — blocked sessions waiting for user approval/answer
    const waitingEntries = sessionEntries.filter(
      ({ session }) => sessionGroup(session) === "waiting",
    );
    for (const entry of waitingEntries) {
      const title = sessionTitle(entry.session);
      const waitText = waitingLabel(entry.session, locale);
      const folder = folderBasename(entry.session.cwd);
      const subParts = [waitText, folder, multiComputer ? entry.computerLabel : ""].filter(Boolean);
      items.push({
        id: `triage-${entry.computerKey}-${entry.session.id}`,
        sessionKey: sessionKeyOf(entry.computerKey, entry.session.id),
        kind: "session",
        group: groupTriage,
        title,
        subtitle: subParts.join(" · "),
        keywords: `triage approval approve waiting question 审批 批准 等待 回答 ${title} ${folder} ${entry.computerLabel} ${entry.session.agent}`,
        icon: <StatusDot tone="waiting" size="sm" />,
        run: () => {
          if (entry.computer) engine.select(entry.computer);
          openSession(entry.computerKey, entry.session.id);
          if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(() => requestComposerFocus());
          } else {
            requestComposerFocus();
          }
        },
      });
    }

    // 1. Global First-Class Fusion Mode Commands — reachable from ANY computer (including desktop:local)!
    const fusionEnv = currentFusionCapabilityEnv(activePlatform);
    for (const computer of computers) {
      if (computer.key === DESKTOP_LOCAL) continue;
      if (!canUseFusionMode(computer.key, computer.machine.platform, fusionEnv)) continue;
      const compName = displayComputerName(computer, names, locale);
      const fusionState = fusionByComputer[computer.key];
      const isConnected = Boolean(fusionState?.connected);

      if (computer.machine.online || isConnected) {
        items.push({
          id: `fusion-open-${computer.key}`,
          kind: "command",
          group: groupFusion,
          title: `${
            isConnected ? t("desktop.fusion.title") : t("desktop.fusion.start")
          } — ${compName}`,
          subtitle: isConnected
            ? t("desktop.fusion.windowCount", {
                count: Object.values(fusionState?.windowCounts ?? {}).reduce(
                  (a, b) => a + b,
                  0,
                ),
              })
            : t("desktop.fusion.subtitle"),
          keywords: `fusion 融合 应用 窗口 remote mac ${compName}`,
          icon: "fusion-mode",
          run: () => {
            engine.select(computer);
            openFusion(computer.key);
            if (!isConnected) {
              void connectAndStartComputerFusion(computer.key);
            }
          },
        });

        if (isConnected) {
          items.push({
            id: `fusion-stop-${computer.key}`,
            kind: "command",
            group: groupFusion,
            title: `${t("desktop.fusion.stop")} — ${compName}`,
            keywords: `stop disconnect fusion 结束 断开 融合 ${compName}`,
            icon: "close",
            run: () => {
              void stopComputerFusion(computer.key, compName);
            },
          });
        }
      }
    }

    // 2. Primary Workspace & Pane Commands
    if (activeComputer || hasDesktopSidecar()) {
      items.push({
        id: "new-session",
        kind: "command",
        group: groupQuick,
        title: t("desktop.newSession"),
        subtitle: activeComputer ? displayComputerName(activeComputer, names, locale) : undefined,
        keywords: "new session create 新建 会话 thread agent",
        icon: "plus",
        shortcut: formatShortcut(DESKTOP_SHORTCUTS.newSession, activePlatform),
        run: () => onRequestNewSession(activeComputerKey),
      });
    }
    items.push(
      {
        id: "connect-computer",
        kind: "command",
        group: groupQuick,
        title: t("desktop.fleet.connectComputer"),
        keywords: "pair connect login account 连接 配对 登录 扫码",
        icon: "gateway-relay",
        run: () => setConnectModalOpen(true),
      },
      ...(onOpenLocalPairingQr && (hasDesktopSidecar() || Boolean(localComputer))
        ? [
            {
              id: "pair-phone",
              kind: "command" as const,
              group: groupQuick,
              title: t("desktop.fleet.pairDevice"),
              keywords: "qr phone mobile 配对 手机 二维码",
              icon: "phone-device" as const,
              run: () => onOpenLocalPairingQr(),
            },
          ]
        : []),
      {
        id: "toggle-sidebar",
        kind: "command",
        group: groupQuick,
        title: t("desktop.toggleSidebar"),
        keywords: "sidebar rail 侧栏 折叠",
        icon: "sidebar-toggle",
        shortcut: formatShortcut(DESKTOP_SHORTCUTS.toggleSidebar, activePlatform),
        run: () => toggleSidebar(),
      },
    );
    // Panels belong to an open session; offering them elsewhere toggled hidden state with no visible effect.
    if (inSession) items.push(
      {
        id: "toggle-terminal",
        kind: "command",
        group: groupQuick,
        title: t("desktop.toggleBottomDock"),
        keywords: "terminal shell console 终端 底部",
        icon: "bottom-dock",
        shortcut: formatShortcut(DESKTOP_SHORTCUTS.terminal, activePlatform),
        run: () => toggleBottomDock(),
      },
      {
        id: "toggle-inspector",
        kind: "command",
        group: groupQuick,
        title: t("desktop.toggleInspector"),
        keywords: "inspector panel diff changes files 右侧面板 检查器 变更 改动",
        icon: "inspector-toggle",
        shortcut: formatShortcut(DESKTOP_SHORTCUTS.toggleInspector, activePlatform),
        run: () => toggleInspector(),
      },
      {
        id: "inspector-changes",
        kind: "command",
        group: groupQuick,
        title: t("desktop.inspector.changes"),
        keywords: "diff git changes 变更 改动 检查器",
        icon: "diff-changes",
        run: () => {
          const r = routerStore.getState();
          r.setInspectorTab("changes");
          r.toggleInspector(true);
        },
      },
      {
        id: "inspector-files",
        kind: "command",
        group: groupQuick,
        title: t("desktop.inspector.files"),
        keywords: "files tree editor 文件 浏览",
        icon: "file-code",
        run: () => {
          const r = routerStore.getState();
          r.setInspectorTab("files");
          r.toggleInspector(true);
        },
      },
      {
        id: "inspector-ports",
        kind: "command",
        group: groupQuick,
        title: t("desktop.inspector.ports"),
        keywords: "ports preview web 端口 预览",
        icon: "port-preview",
        run: () => {
          const r = routerStore.getState();
          r.setInspectorTab("ports");
          r.toggleInspector(true);
        },
      },
    );
    items.push(
      {
        id: "nav-projects",
        kind: "command",
        group: groupQuick,
        title: t("desktop.nav.projects"),
        keywords: "projects folders 项目 目录",
        icon: "folder-open",
        run: () => navigate({ kind: "projects" }),
      },
      {
        id: "nav-computers",
        kind: "command",
        group: groupQuick,
        title: t("desktop.nav.computers"),
        keywords: "computers machines fleet 电脑 设备 连接",
        icon: "computer-pc",
        run: () => navigate({ kind: "computers" }),
      },
      {
        id: "nav-agents",
        kind: "command",
        group: groupQuick,
        title: t("desktop.nav.agents"),
        keywords: "agents acp login sign in providers mcp 智能体 登录 供应商 工具服务",
        icon: "puzzle",
        run: () => navigate({ kind: "agents", computerKey: activeComputerKey }),
      },
      {
        id: "nav-archive",
        kind: "command",
        group: groupQuick,
        title: t("desktop.nav.archive"),
        keywords: "archive history 已归档 历史",
        icon: "archive",
        run: () => navigate({ kind: "archive" }),
      },
    );

    // 3. All Active & Recent Sessions across all computers (no 24-session pre-filter cap)
    for (const entry of sessionEntries) {
      const title = sessionTitle(entry.session);
      const folder = folderBasename(entry.session.cwd);
      const sub =
        multiComputer && entry.computerKey !== activeComputerKey
          ? `${folder} · ${entry.computerLabel}`
          : folder;
      items.push({
        id: `session-${entry.computerKey}-${entry.session.id}`,
        kind: "session",
        group: groupSessions,
        title,
        subtitle: sub,
        keywords: `${title} ${folder} ${entry.session.cwd} ${entry.computerLabel} ${entry.session.agent} session 会话`,
        icon: <AgentMark agent={entry.session.agent} size={16} />,
        run: () => {
          if (entry.computer) engine.select(entry.computer);
          openSession(entry.computerKey, entry.session.id);
          if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(() => requestComposerFocus());
          } else {
            requestComposerFocus();
          }
        },
      });
    }

    // 3b. Quick actions: "在项目中新建会话" across all computers
    for (const proj of projectEntries) {
      const shortPath = shortenHomePath(proj.path);
      const sub = multiComputer ? `${shortPath} · ${proj.computerLabel}` : shortPath;
      items.push({
        id: `project-${proj.computerKey}-${proj.path}`,
        kind: "command",
        group: groupNewInProject,
        title: proj.name,
        subtitle: sub,
        keywords: `project folder dir new session 在项目中新建会话 新建 会话 项目 目录 ${proj.name} ${proj.path} ${shortPath} ${proj.computerLabel}`,
        icon: "folder-open",
        run: () => {
          if (proj.computer) engine.select(proj.computer);
          onRequestNewSession(proj.computerKey, proj.path);
        },
      });
    }

    // 4. Computers & Remote Desktop
    for (const computer of computers) {
      const compName = displayComputerName(computer, names, locale);
      items.push({
        id: `switch-computer-${computer.key}`,
        kind: "command",
        group: groupComputers,
        title: compName,
        subtitle:
          computer.key === activeComputerKey ? t("desktop.shell.selected") : undefined,
        keywords: `computer switch 切换 电脑 ${compName} ${computer.machine.platform ?? ""}`,
        icon: computerPlatformIcon(computer.machine.platform),
        run: () => switchToComputer(computer),
      });

      if (computer.key !== DESKTOP_LOCAL && computer.machine.online) {
        items.push({
          id: `screen-${computer.key}`,
          kind: "command",
          group: groupComputers,
          title: `${t("desktop.nav.screen")} — ${compName}`,
          keywords: `remote screen desktop 远程屏幕 桌面 ${compName}`,
          icon: "remote-screen",
          run: () => {
            engine.select(computer);
            openScreen(computer.key);
          },
        });
      }
    }

    // 5. System, Local Host Management, Appearance & Shortcuts
    const pageI18nMap: Record<ManagePage, Parameters<typeof t>[0]> = {
      overview: "desktop.manage.overview",
      devices: "desktop.manage.devices",
      password: "desktop.manage.password",
      usage: "desktop.manage.usage",
      log: "desktop.manage.log",
      updates: "desktop.manage.updates",
      settings: "desktop.manage.settings",
    };

    if (hasDesktopSidecar() || Boolean(localComputer)) {
      for (const page of MANAGE_PAGES) {
        const label = t(pageI18nMap[page]);
        items.push({
          id: `manage-${page}`,
          kind: "command",
          group: groupSystem,
          title: `${t("desktop.localManagement")} · ${label}`,
          keywords: `manage host system 本机 管理 服务 ${page} ${label}`,
          icon: MANAGE_PAGE_ICONS[page],
          shortcut:
            page === "settings"
              ? formatShortcut(DESKTOP_SHORTCUTS.settings, activePlatform)
              : undefined,
          run: () => openSystemModal(page),
        });
      }
    } else {
      items.push({
        id: "manage-settings",
        kind: "command",
        group: groupSystem,
        title: t("desktop.shell.browserPreferences"),
        keywords: "preferences settings language theme 偏好 设置 语言 主题",
        icon: "settings",
        shortcut: formatShortcut(DESKTOP_SHORTCUTS.settings, activePlatform),
        run: () => openSystemModal("settings"),
      });
    }

    items.push(
      {
        id: "theme-light",
        kind: "command",
        group: groupSystem,
        title: `${t("desktop.manage.appearance")} · ${t("desktop.manage.appearanceLight")}`,
        keywords: "theme light appearance 浅色 亮色 主题 外观",
        icon: "sun",
        run: () => setTheme("light"),
      },
      {
        id: "theme-dark",
        kind: "command",
        group: groupSystem,
        title: `${t("desktop.manage.appearance")} · ${t("desktop.manage.appearanceDark")}`,
        keywords: "theme dark appearance 深色 暗黑 主题 外观",
        icon: "moon",
        run: () => setTheme("dark"),
      },
      {
        id: "theme-system",
        kind: "command",
        group: groupSystem,
        title: `${t("desktop.manage.appearance")} · ${t("desktop.manage.appearanceSystem")}`,
        keywords: "theme system auto 跟随系统 自动 主题 外观",
        icon: "sliders",
        run: () => setTheme("system"),
      },
      {
        id: "shortcuts-sheet",
        kind: "command",
        group: groupSystem,
        title: t("desktop.shortcuts"),
        keywords: "shortcuts keys help 快捷键 帮助",
        icon: "command",
        shortcut: "?",
        run: () => setShortcutSheetOpen(true),
      },
    );

    return items;
  }, [
    activeComputer,
    activeComputerKey,
    activeConnection,
    activePlatform,
    computers,
    inSession,
    fusionByComputer,
    localComputer,
    locale,
    names,
    navigate,
    onOpenLocalPairingQr,
    onRequestNewSession,
    openFusion,
    openScreen,
    openSession,
    openSystemModal,
    projectsList,
    retainedConnections,
    sessionsMap,
    setConnectModalOpen,
    setShortcutSheetOpen,
    t,
    toggleBottomDock,
    toggleInspector,
    toggleSidebar,
  ]);

  const fileItems = useMemo<CommandActionItem[]>(() => {
    if (parsedQuery.mode !== "files") return [];
    const groupFiles = t("desktop.shell.paletteFiles");
    const targetComputerKey =
      activeRoute.kind === "session" ? activeRoute.computerKey : activeComputerKey;
    const targetSessionId =
      activeRoute.kind === "session" ? activeRoute.sessionId : undefined;
    return projectFiles.map((file) => ({
      id: `file-${targetComputerKey}-${file.path}`,
      kind: "file",
      group: groupFiles,
      title: folderBasename(file.path),
      subtitle: file.relativePath,
      keywords: `${file.relativePath} ${file.path}`,
      icon: "file-code",
      run: () => {
        if (targetSessionId) {
          openFileTabInInspector(targetComputerKey, targetSessionId, file.path, {
            openPanel: true,
          });
        } else {
          openFileTabInInspector(targetComputerKey, undefined, file.path, {
            openPanel: true,
          });
          navigate({ kind: "files", computerKey: targetComputerKey, path: file.path });
        }
      },
    }));
  }, [activeComputerKey, activeRoute, navigate, parsedQuery.mode, projectFiles, t]);

  const frecencyMap = useMemo(
    () => (open ? readCommandFrecency() : {}),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open, frecencyRevision],
  );

  // What was said, not only what sessions are named: hosts search their logs.
  const searchableConnections = useMemo(() => {
    const byKey = new Map(activeConnection ? [[activeConnection.computer.key, activeConnection]] : []);
    for (const [key, connection] of Object.entries(retainedConnections)) if (!byKey.has(key)) byKey.set(key, connection);
    return [...byKey.values()];
  }, [activeConnection, retainedConnections]);
  const contentQuery = open && (parsedQuery.mode === "all" || parsedQuery.mode === "sessions") && parsedQuery.search.length >= 2 ? parsedQuery.search : "";
  const contentHits = useContentSearch(searchableConnections, contentQuery);

  const filteredItems = useMemo(() => {
    const { mode, search } = parsedQuery;
    const now = Date.now();
    const source =
      mode === "files"
        ? fileItems
        : mode === "commands"
          ? allItems.filter((item) => item.kind === "command")
          : mode === "sessions"
            ? allItems.filter((item) => item.kind === "session")
            : allItems;

    if (!search) {
      if (mode === "files") return source;
      // Preserve group ordering while letting frequently/recently chosen items rise naturally inside each group.
      const groupOrder = new Map<string, number>();
      source.forEach((item) => {
        if (!groupOrder.has(item.group)) groupOrder.set(item.group, groupOrder.size);
      });
      return source
        .map((item, order) => ({
          item,
          order,
          groupIdx: groupOrder.get(item.group) ?? 0,
          bonus: computeFrecencyBonus(frecencyMap[item.id], now),
        }))
        .sort(
          (a, b) =>
            a.groupIdx - b.groupIdx || b.bonus - a.bonus || a.order - b.order,
        )
        .map((entry) => entry.item);
    }

    const scored: Array<{ item: CommandActionItem; score: number; order: number }> = [];
    for (let i = 0; i < source.length; i++) {
      const item = source[i]!;
      const score = fuzzyMatchScore(
        search,
        item.title,
        item.subtitle ?? "",
        item.keywords,
        item.group,
      );
      if (score >= 0) {
        const bonus = computeFrecencyBonus(frecencyMap[item.id], now);
        scored.push({ item, score: score + bonus, order: i });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.order - b.order);
    const items = scored.map((entry) => entry.item);
    // A session already listed by name isn't listed again for what it says.
    const listed = new Set(items.map((item) => item.sessionKey).filter(Boolean));
    const groupContent = t("desktop.shell.paletteContent");
    for (const { connection, hit } of contentHits) {
      const key = sessionKeyOf(connection.computer.key, hit.sessionId);
      const session = connection.store.getState().sessions[hit.sessionId];
      if (!session || listed.has(key)) continue;
      items.push({
        id: `content-${connection.computer.key}-${hit.sessionId}`,
        kind: "session",
        group: groupContent,
        sessionKey: key,
        title: sessionTitle(session),
        subtitle: stripMarkdownNoise(hit.snippet),
        multiline: true,
        keywords: "",
        icon: <AgentMark agent={session.agent} size={14} />,
        run: () => {
          openSession(connection.computer.key, hit.sessionId);
          // Land with the words highlighted where they were said.
          sessionUiStore.getState().setSearchQuery(key, search);
        },
      });
    }
    return items;
  }, [allItems, contentHits, fileItems, frecencyMap, openSession, parsedQuery, t]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    setActiveIndex((prev) =>
      filteredItems.length === 0 ? 0 : Math.min(prev, filteredItems.length - 1),
    );
  }, [filteredItems.length]);

  const safeActiveIndex =
    filteredItems.length === 0 ? 0 : Math.min(activeIndex, filteredItems.length - 1);

  const activeOptionId = filteredItems[safeActiveIndex]
    ? `ls-command-option-${filteredItems[safeActiveIndex].id.replace(/[^a-zA-Z0-9_-]/g, "_")}`
    : undefined;

  const keyboardNavRef = useRef(false);

  // Arrow keys move the highlight; keep it on screen like any native list (never crawl on mouse hover).
  useEffect(() => {
    if (!open || !activeOptionId || !keyboardNavRef.current) return;
    keyboardNavRef.current = false;
    const option = listRef.current?.querySelector<HTMLElement>(`#${activeOptionId}`);
    option?.scrollIntoView?.({ block: "nearest" });
  }, [activeOptionId, open]);

  const groupedFiltered = useMemo(() => {
    const groups: { name: string; entries: { item: CommandActionItem; flatIndex: number }[] }[] = [];
    const byName = new Map<string, (typeof groups)[number]>();
    filteredItems.forEach((item, flatIndex) => {
      let bucket = byName.get(item.group);
      if (!bucket) {
        bucket = { name: item.group, entries: [] };
        byName.set(item.group, bucket);
        groups.push(bucket);
      }
      bucket.entries.push({ item, flatIndex });
    });
    return groups;
  }, [filteredItems]);

  const executeItem = (item: CommandActionItem | undefined) => {
    if (!item) return;
    recordCommandUsage(item.id);
    setFrecencyRevision((rev) => rev + 1);
    setOpen(false);
    item.run();
  };

  const applyModePrefix = (prefix: ">" | "@" | "#") => {
    setQuery(prefix);
    queueMicrotask(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      size="palette"
      dismissible
      aria-label={t("desktop.commandCenter")}
    >
      <div className="command-center">
        <div className="command-center__search-bar">
          <span className="command-center__search-icon" aria-hidden="true">
            <DesktopIcon name="search" size="md" />
          </span>
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="ls-command-center-results"
            aria-activedescendant={activeOptionId}
            aria-label={t("desktop.commandCenter")}
            value={query}
            placeholder={t("desktop.shell.palettePlaceholder")}
            className="command-center__input"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                if (filteredItems.length > 0) {
                  keyboardNavRef.current = true;
                  setActiveIndex((prev) => (prev + 1) % filteredItems.length);
                }
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                if (filteredItems.length > 0) {
                  keyboardNavRef.current = true;
                  setActiveIndex((prev) =>
                    prev <= 0 ? filteredItems.length - 1 : prev - 1,
                  );
                }
              } else if (event.key === "Enter") {
                event.preventDefault();
                executeItem(filteredItems[safeActiveIndex]);
              }
            }}
          />
          <Kbd platform={activePlatform} shortcut="Esc" />
        </div>

        <div
          id="ls-command-center-results"
          ref={listRef}
          role="listbox"
          aria-label={t("desktop.commandCenter")}
          className="command-center__list"
        >
          {groupedFiltered.length > 0 ? (
            groupedFiltered.map((group) => (
              <div key={group.name} className="command-center__group">
                <div className="command-center__group-label">{group.name}</div>
                {group.entries.map(({ item, flatIndex }) => {
                  const isActive = flatIndex === safeActiveIndex;
                  return (
                    <button
                      key={item.id}
                      id={`ls-command-option-${item.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`}
                      type="button"
                      tabIndex={-1}
                      role="option"
                      aria-selected={isActive}
                      data-active={isActive ? "true" : undefined}
                      className="command-center__item"
                      data-multiline={item.multiline || undefined}
                      onMouseMove={() => {
                        keyboardNavRef.current = false;
                        if (safeActiveIndex !== flatIndex) setActiveIndex(flatIndex);
                      }}
                      onPointerMove={() => {
                        keyboardNavRef.current = false;
                        if (safeActiveIndex !== flatIndex) setActiveIndex(flatIndex);
                      }}
                      onClick={() => executeItem(item)}
                    >
                      <span className="command-center__item-icon" aria-hidden="true">
                        {typeof item.icon === "string" ? (
                          <DesktopIcon name={item.icon as DesktopIconName} size="md" />
                        ) : (
                          item.icon
                        )}
                      </span>
                      <span className="command-center__item-body">
                        <span className="command-center__item-title">
                          {highlightCommandMatches(item.title, parsedQuery.search)}
                        </span>
                        {item.subtitle ? (
                          <span className="command-center__item-sub">
                            {highlightCommandMatches(item.subtitle, parsedQuery.search)}
                          </span>
                        ) : null}
                      </span>
                      {item.shortcut ? <Kbd platform={activePlatform}>{item.shortcut}</Kbd> : null}
                    </button>
                  );
                })}
              </div>
            ))
          ) : (
            <div className="command-center__empty">
              {parsedQuery.mode === "files"
                ? filesLoading
                  ? t("desktop.shell.paletteFilesLoading")
                  : !activeProjectCwd
                    ? t("desktop.shell.paletteFilesNeedProject")
                    : t("desktop.shell.paletteFilesEmpty")
                : t("desktop.shell.paletteEmpty")}
            </div>
          )}
        </div>

        <div className="command-center__footer">
          <div className="command-center__hints">
            <span className="command-center__hint">
              <Kbd platform={activePlatform}>↑↓</Kbd>
              <span>{t("desktop.shell.paletteNavigate")}</span>
            </span>
            <span className="command-center__hint">
              <Kbd platform={activePlatform} shortcut="Enter" />
              <span>{t("desktop.shell.paletteRun")}</span>
            </span>
            <button
              type="button"
              className="command-center__prefix-hint"
              data-active={parsedQuery.mode === "commands" ? "true" : undefined}
              onClick={() => applyModePrefix(">")}
            >
              <Kbd platform={activePlatform}>&gt;</Kbd>
              <span>{t("desktop.shell.paletteHintCommands")}</span>
            </button>
            <button
              type="button"
              className="command-center__prefix-hint"
              data-active={parsedQuery.mode === "files" ? "true" : undefined}
              onClick={() => applyModePrefix("@")}
            >
              <Kbd platform={activePlatform}>@</Kbd>
              <span>{t("desktop.shell.paletteHintFiles")}</span>
            </button>
            <button
              type="button"
              className="command-center__prefix-hint"
              data-active={parsedQuery.mode === "sessions" ? "true" : undefined}
              onClick={() => applyModePrefix("#")}
            >
              <Kbd platform={activePlatform}>#</Kbd>
              <span>{t("desktop.shell.paletteHintSessions")}</span>
            </button>
          </div>
          <span>{filteredItems.length}</span>
        </div>
      </div>
    </Dialog>
  );
}
