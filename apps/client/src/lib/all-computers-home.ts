import type { Locale } from "@linkshell/client-core";
import type { SessionSummary, TerminalInfo } from "@linkshell/wire";
import { needsAttention } from "./describe";
import { buildHomeProjectGroups, type HomeSortMode } from "./home-sort";
import { pickLocaleText } from "./locale-text";
import { searchWords, sessionMatches, terminalMatches } from "./search";
import { isSessionSnoozed, type HomeFilterMode } from "./session-attention";
import { terminalState } from "./terminals";

export type RowPosition = "first" | "middle" | "last" | "only";

function positionOf(index: number, count: number): RowPosition {
  if (count === 1) return "only";
  if (index === 0) return "first";
  return index === count - 1 ? "last" : "middle";
}

export interface ComputerHomeInput {
  computerKey: string;
  computerName: string;
  online: boolean;
  connecting: boolean;
  locked: boolean;
  loaded: boolean;
  /** True when showing cached offline snapshot data rather than a live connection. */
  cached: boolean;
  error?: string;
  sessions: SessionSummary[];
  terminals: TerminalInfo[];
}

export type HomeItem =
  | {
      type: "header";
      key: string;
      title: string;
      count?: number;
      warn?: boolean;
    }
  | {
      type: "locked-banner";
      key: string;
      computerKey: string;
      computerName: string;
    }
  | {
      type: "computer-header";
      key: string;
      computerKey: string;
      computerName: string;
      online: boolean;
      connecting: boolean;
      locked: boolean;
      cached: boolean;
      count: number;
      waitingCount: number;
      runningCount: number;
      errorCount: number;
      collapsed: boolean;
    }
  | {
      type: "project-header";
      key: string;
      computerKey: string;
      groupKey: string;
      foldKey: string;
      name: string;
      cwd: string;
      generated: boolean;
      count: number;
      runningCount: number;
      errorCount: number;
      collapsed: boolean;
      indented?: boolean;
    }
  | {
      type: "need";
      key: string;
      computerKey: string;
      computerName?: string;
      session: SessionSummary;
      position: RowPosition;
    }
  | {
      type: "row";
      key: string;
      computerKey: string;
      computerName?: string;
      session: SessionSummary;
      position: RowPosition;
      showProject?: boolean;
    }
  | {
      type: "terminal";
      key: string;
      computerKey: string;
      computerName?: string;
      terminal: TerminalInfo;
      position: RowPosition;
      showProject?: boolean;
    };

interface ScopedSession {
  computerKey: string;
  computerName: string;
  computerOnline: boolean;
  session: SessionSummary;
}

interface ScopedTerminal {
  computerKey: string;
  computerName: string;
  computerOnline: boolean;
  terminal: TerminalInfo;
}

type ScopedEntry =
  | { kind: "session"; computerKey: string; computerName: string; session: SessionSummary; at: number }
  | { kind: "terminal"; computerKey: string; computerName: string; terminal: TerminalInfo; at: number };

const DAY = 86_400_000;

function startOfDay(now: number): number {
  const today = new Date(now);
  return new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
}

function dayBucket(ts: number, todayStart: number, locale: Locale): string {
  if (ts >= todayStart) return pickLocaleText(locale, { zh: "今天", en: "Today", ja: "今日" });
  if (ts >= todayStart - DAY) return pickLocaleText(locale, { zh: "昨天", en: "Yesterday", ja: "昨日" });
  if (ts >= todayStart - 6 * DAY) return pickLocaleText(locale, { zh: "近 7 天", en: "Last 7 Days", ja: "直近 7 日間" });
  return pickLocaleText(locale, { zh: "更早", en: "Earlier", ja: "それ以前" });
}

function sectionWords(locale: Locale) {
  return {
    need: pickLocaleText(locale, { zh: "等你处理", en: "Needs Attention", ja: "確認待ち" }),
    fail: pickLocaleText(locale, { zh: "出错", en: "Errors", ja: "エラー" }),
    run: pickLocaleText(locale, { zh: "运行中", en: "Running", ja: "実行中" }),
    pin: pickLocaleText(locale, { zh: "已置顶", en: "Pinned", ja: "ピン留め" }),
    term: pickLocaleText(locale, { zh: "终端", en: "Terminals", ja: "ターミナル" }),
    snooze: pickLocaleText(locale, { zh: "稍后处理", en: "Snoozed", ja: "あとで" }),
    found: pickLocaleText(locale, { zh: "找到", en: "Found", ja: "検索結果" }),
    archived: pickLocaleText(locale, { zh: "已归档", en: "Archived", ja: "アーカイブ済み" }),
  };
}

/**
 * Prevents stale cached sessions on an offline computer from surfacing as live running turns
 * or actionable approval cards while keeping them readable and searchable.
 */
export function normalizeSessionForReachability(session: SessionSummary, reachable: boolean): SessionSummary {
  if (reachable) return session;
  if (
    session.state === "running" ||
    session.state === "waiting" ||
    session.pendingPermissions > 0 ||
    session.permission !== undefined ||
    (session.asyncQuestions?.length ?? 0) > 0
  ) {
    return {
      ...session,
      state: "offline",
      pendingPermissions: 0,
      permission: undefined,
      asyncQuestions: undefined,
    };
  }
  return session;
}

function rowOf(
  entry: ScopedEntry,
  position: RowPosition,
  prefix: string,
  showProject: boolean,
  showComputerBadge: boolean,
): HomeItem {
  const computerName = showComputerBadge ? entry.computerName : undefined;
  return entry.kind === "session"
    ? {
        type: "row",
        key: `${prefix}:${entry.computerKey}:${entry.session.id}`,
        computerKey: entry.computerKey,
        computerName,
        session: entry.session,
        position,
        showProject,
      }
    : {
        type: "terminal",
        key: `${prefix}:t:${entry.computerKey}:${entry.terminal.id}`,
        computerKey: entry.computerKey,
        computerName,
        terminal: entry.terminal,
        position,
        showProject,
      };
}

const newestScoped = (a: ScopedSession, b: ScopedSession) => b.session.updatedAt - a.session.updatedAt;

interface BuildMultiComputerOptions {
  pinnedIds?: string[];
  snoozedMap?: Record<string, number>;
  filter?: HomeFilterMode;
  sortMode?: HomeSortMode;
  foldedGroups?: Readonly<Record<string, boolean>>;
  foldedComputers?: Readonly<Record<string, boolean>>;
  /** True when rendering the unified All-Computers view (shows computer headers & badges). */
  multiComputer: boolean;
}

interface BuildMultiComputerResult {
  items: HomeItem[];
  waiting: number;
  running: number;
  failed: number;
  pinnedCount: number;
  snoozedCount: number;
  totalTerminals: number;
  totalLiveSessions: number;
}

export function buildMultiComputerItems(
  inputs: readonly ComputerHomeInput[],
  now: number,
  locale: Locale,
  options: BuildMultiComputerOptions,
): BuildMultiComputerResult {
  const copy = sectionWords(locale);
  const pinnedSet = new Set(options.pinnedIds ?? []);
  const snoozedMap = options.snoozedMap ?? {};
  const filter = options.filter ?? "all";
  const sortMode = options.sortMode ?? "recent";
  const foldedGroups = options.foldedGroups ?? {};
  const foldedComputers = options.foldedComputers ?? {};
  const multi = options.multiComputer;

  const allLiveSessions: ScopedSession[] = [];
  const allTerminals: ScopedTerminal[] = [];
  const perComputerNormalized = new Map<
    string,
    { input: ComputerHomeInput; live: SessionSummary[]; terminals: TerminalInfo[]; lastActiveAt: number; waitingCount: number; runningCount: number; errorCount: number }
  >();

  for (const input of inputs) {
    // Locked computers never leak cached sessions.
    const rawSessions = input.locked ? [] : input.sessions;
    const rawTerminals = input.locked ? [] : input.terminals;
    const liveForComputer: SessionSummary[] = [];
    let lastActiveAt = 0;
    let waitingCount = 0;
    let runningCount = 0;
    let errorCount = 0;

    for (const raw of rawSessions) {
      if (raw.archived) continue;
      const session = normalizeSessionForReachability(raw, input.online);
      liveForComputer.push(session);
      allLiveSessions.push({
        computerKey: input.computerKey,
        computerName: input.computerName,
        computerOnline: input.online,
        session,
      });
      if (session.updatedAt > lastActiveAt) lastActiveAt = session.updatedAt;
      if (needsAttention(session)) waitingCount += 1;
      else if (session.state === "running") runningCount += 1;
      else if (session.state === "error") errorCount += 1;
    }

    for (const terminal of rawTerminals) {
      allTerminals.push({
        computerKey: input.computerKey,
        computerName: input.computerName,
        computerOnline: input.online,
        terminal,
      });
      if (terminal.activeAt > lastActiveAt) lastActiveAt = terminal.activeAt;
    }

    perComputerNormalized.set(input.computerKey, {
      input,
      live: liveForComputer,
      terminals: rawTerminals,
      lastActiveAt,
      waitingCount,
      runningCount,
      errorCount,
    });
  }

  const snoozedSessions = allLiveSessions
    .filter((entry) => isSessionSnoozed(entry.session, now, snoozedMap))
    .sort(newestScoped);
  const live = allLiveSessions.filter((entry) => !isSessionSnoozed(entry.session, now, snoozedMap));

  const waiting = live.filter((entry) => needsAttention(entry.session)).sort(newestScoped);
  const failed = live
    .filter((entry) => !needsAttention(entry.session) && entry.session.state === "error")
    .sort(newestScoped);

  const busyTerminals = allTerminals.filter((entry) => entry.computerOnline && terminalState(entry.terminal).busy);
  const busyTerminalKeys = new Set(busyTerminals.map((entry) => `${entry.computerKey}\n${entry.terminal.id}`));

  const running: ScopedEntry[] = [
    ...live
      .filter((entry) => entry.session.state === "running" && !needsAttention(entry.session))
      .map(
        (entry): ScopedEntry => ({
          kind: "session",
          computerKey: entry.computerKey,
          computerName: entry.computerName,
          session: entry.session,
          at: entry.session.updatedAt,
        }),
      ),
    ...busyTerminals.map(
      (entry): ScopedEntry => ({
        kind: "terminal",
        computerKey: entry.computerKey,
        computerName: entry.computerName,
        terminal: entry.terminal,
        at: entry.terminal.activeAt,
      }),
    ),
  ].sort((a, b) => b.at - a.at);

  const pinned = live
    .filter(
      (entry) =>
        !needsAttention(entry.session) &&
        entry.session.state !== "running" &&
        entry.session.state !== "error" &&
        pinnedSet.has(entry.session.id),
    )
    .sort(newestScoped);

  const recent: ScopedEntry[] = [
    ...live
      .filter(
        (entry) =>
          !needsAttention(entry.session) &&
          entry.session.state !== "running" &&
          entry.session.state !== "error" &&
          !pinnedSet.has(entry.session.id),
      )
      .map(
        (entry): ScopedEntry => ({
          kind: "session",
          computerKey: entry.computerKey,
          computerName: entry.computerName,
          session: entry.session,
          at: entry.session.updatedAt,
        }),
      ),
    ...allTerminals
      .filter((entry) => !busyTerminalKeys.has(`${entry.computerKey}\n${entry.terminal.id}`))
      .map(
        (entry): ScopedEntry => ({
          kind: "terminal",
          computerKey: entry.computerKey,
          computerName: entry.computerName,
          terminal: entry.terminal,
          at: entry.terminal.activeAt,
        }),
      ),
  ].sort((a, b) => b.at - a.at);

  const items: HomeItem[] = [];

  if (filter === "attention") {
    if (waiting.length) {
      items.push({ type: "header", key: "h-need", title: copy.need, count: waiting.length });
      waiting.forEach((entry, index) => {
        items.push({
          type: "need",
          key: `n:${entry.computerKey}:${entry.session.id}`,
          computerKey: entry.computerKey,
          computerName: multi ? entry.computerName : undefined,
          session: entry.session,
          position: positionOf(index, waiting.length),
        });
      });
    }
    if (failed.length) {
      items.push({ type: "header", key: "h-fail", title: copy.fail, count: failed.length, warn: true });
      failed.forEach((entry, index) =>
        items.push({
          type: "row",
          key: `err:${entry.computerKey}:${entry.session.id}`,
          computerKey: entry.computerKey,
          computerName: multi ? entry.computerName : undefined,
          session: entry.session,
          position: positionOf(index, failed.length),
          showProject: true,
        }),
      );
    }
  } else if (filter === "running") {
    if (running.length) {
      items.push({ type: "header", key: "h-run", title: copy.run, count: running.length });
      running.forEach((entry, index) => items.push(rowOf(entry, positionOf(index, running.length), "r", true, multi)));
    }
  } else if (filter === "pinned") {
    const allPinned = allLiveSessions.filter((entry) => pinnedSet.has(entry.session.id)).sort(newestScoped);
    if (allPinned.length) {
      items.push({ type: "header", key: "h-pin", title: copy.pin, count: allPinned.length });
      allPinned.forEach((entry, index) =>
        items.push({
          type: "row",
          key: `pin:${entry.computerKey}:${entry.session.id}`,
          computerKey: entry.computerKey,
          computerName: multi ? entry.computerName : undefined,
          session: entry.session,
          position: positionOf(index, allPinned.length),
          showProject: true,
        }),
      );
    }
  } else if (filter === "terminals") {
    const sortedTerminals = [...allTerminals].sort((a, b) => b.terminal.activeAt - a.terminal.activeAt);
    if (sortedTerminals.length) {
      items.push({ type: "header", key: "h-term", title: copy.term, count: sortedTerminals.length });
      sortedTerminals.forEach((entry, index) =>
        items.push({
          type: "terminal",
          key: `term:${entry.computerKey}:${entry.terminal.id}`,
          computerKey: entry.computerKey,
          computerName: multi ? entry.computerName : undefined,
          terminal: entry.terminal,
          position: positionOf(index, sortedTerminals.length),
          showProject: true,
        }),
      );
    }
  } else if (filter === "snoozed") {
    if (snoozedSessions.length) {
      items.push({ type: "header", key: "h-snooze", title: copy.snooze, count: snoozedSessions.length });
      snoozedSessions.forEach((entry, index) =>
        items.push({
          type: "row",
          key: `snz:${entry.computerKey}:${entry.session.id}`,
          computerKey: entry.computerKey,
          computerName: multi ? entry.computerName : undefined,
          session: entry.session,
          position: positionOf(index, snoozedSessions.length),
          showProject: true,
        }),
      );
    }
  } else {
    // Locked computers surface clearly in All-Computers mode so users know why their sessions aren't listed.
    if (multi && sortMode === "recent") {
      for (const input of inputs) {
        if (input.locked) {
          items.push({
            type: "locked-banner",
            key: `locked:${input.computerKey}`,
            computerKey: input.computerKey,
            computerName: input.computerName,
          });
        }
      }
    }

    if (waiting.length) {
      items.push({ type: "header", key: "h-need", title: copy.need, count: waiting.length });
      waiting.forEach((entry, index) => {
        items.push({
          type: "need",
          key: `n:${entry.computerKey}:${entry.session.id}`,
          computerKey: entry.computerKey,
          computerName: multi ? entry.computerName : undefined,
          session: entry.session,
          position: positionOf(index, waiting.length),
        });
      });
    }

    if (failed.length) {
      items.push({ type: "header", key: "h-fail", title: copy.fail, count: failed.length, warn: true });
      failed.forEach((entry, index) =>
        items.push({
          type: "row",
          key: `err:${entry.computerKey}:${entry.session.id}`,
          computerKey: entry.computerKey,
          computerName: multi ? entry.computerName : undefined,
          session: entry.session,
          position: positionOf(index, failed.length),
          showProject: true,
        }),
      );
    }

    if (sortMode === "project") {
      if (pinned.length) {
        items.push({ type: "header", key: "h-pin", title: copy.pin, count: pinned.length });
        pinned.forEach((entry, index) =>
          items.push({
            type: "row",
            key: `pin:${entry.computerKey}:${entry.session.id}`,
            computerKey: entry.computerKey,
            computerName: multi ? entry.computerName : undefined,
            session: entry.session,
            position: positionOf(index, pinned.length),
            showProject: true,
          }),
        );
      }

      if (multi) {
        // Group by Computer -> Project -> Session/Terminal (mirroring desktop-ui's All-Computers tree).
        const orderedComputers = [...perComputerNormalized.values()].sort(
          (a, b) =>
            Number(b.input.online) - Number(a.input.online) ||
            Number(b.waitingCount > 0 || b.runningCount > 0) - Number(a.waitingCount > 0 || a.runningCount > 0) ||
            b.lastActiveAt - a.lastActiveAt ||
            a.input.computerName.localeCompare(b.input.computerName),
        );

        for (const comp of orderedComputers) {
          const { input } = comp;
          const compLiveUnsnoozed = comp.live.filter((s) => !isSessionSnoozed(s, now, snoozedMap));
          const totalItems = compLiveUnsnoozed.length + comp.terminals.length;
          const collapsed = Boolean(foldedComputers[input.computerKey]);

          items.push({
            type: "computer-header",
            key: `ch:${input.computerKey}`,
            computerKey: input.computerKey,
            computerName: input.computerName,
            online: input.online,
            connecting: input.connecting,
            locked: input.locked,
            cached: input.cached,
            count: totalItems,
            waitingCount: comp.waitingCount,
            runningCount: comp.runningCount,
            errorCount: comp.errorCount,
            collapsed,
          });

          if (collapsed || input.locked) continue;

          const groups = buildHomeProjectGroups(compLiveUnsnoozed, comp.terminals, pinnedSet);
          for (const group of groups) {
            const foldKey = `${input.computerKey}\n${group.key}`;
            const groupCollapsed = Boolean(foldedGroups[foldKey]);
            items.push({
              type: "project-header",
              key: `pg:${input.computerKey}:${group.key}`,
              computerKey: input.computerKey,
              groupKey: group.key,
              foldKey,
              name: group.name,
              cwd: group.cwd,
              generated: group.generated,
              count: group.entries.length,
              runningCount: group.runningCount,
              errorCount: group.errorCount,
              collapsed: groupCollapsed,
              indented: true,
            });
            if (!groupCollapsed) {
              group.entries.forEach((entry, index) => {
                const scoped: ScopedEntry =
                  entry.kind === "session"
                    ? { kind: "session", computerKey: input.computerKey, computerName: input.computerName, session: entry.session, at: entry.at }
                    : { kind: "terminal", computerKey: input.computerKey, computerName: input.computerName, terminal: entry.terminal, at: entry.at };
                // Inside a computer + project group, neither computer name nor project name needs repeating.
                items.push(rowOf(scoped, positionOf(index, group.entries.length), `p:${group.key}`, false, false));
              });
            }
          }
        }
      } else {
        // Single-computer By Project mode preserves bare fold keys for backward compatibility.
        const single = inputs[0];
        if (single) {
          const singleNorm = perComputerNormalized.get(single.computerKey);
          const singleLive = (singleNorm?.live ?? []).filter((s) => !isSessionSnoozed(s, now, snoozedMap));
          const groups = buildHomeProjectGroups(singleLive, singleNorm?.terminals ?? [], pinnedSet);
          for (const group of groups) {
            const collapsed = Boolean(foldedGroups[group.key]);
            items.push({
              type: "project-header",
              key: `pg:${group.key}`,
              computerKey: single.computerKey,
              groupKey: group.key,
              foldKey: group.key,
              name: group.name,
              cwd: group.cwd,
              generated: group.generated,
              count: group.entries.length,
              runningCount: group.runningCount,
              errorCount: group.errorCount,
              collapsed,
            });
            if (!collapsed) {
              group.entries.forEach((entry, index) => {
                const scoped: ScopedEntry =
                  entry.kind === "session"
                    ? { kind: "session", computerKey: single.computerKey, computerName: single.computerName, session: entry.session, at: entry.at }
                    : { kind: "terminal", computerKey: single.computerKey, computerName: single.computerName, terminal: entry.terminal, at: entry.at };
                items.push(rowOf(scoped, positionOf(index, group.entries.length), `p:${group.key}`, false, false));
              });
            }
          }
        }
      }
    } else {
      if (running.length) {
        items.push({ type: "header", key: "h-run", title: copy.run, count: running.length });
        running.forEach((entry, index) => items.push(rowOf(entry, positionOf(index, running.length), "r", true, multi)));
      }
      if (pinned.length) {
        items.push({ type: "header", key: "h-pin", title: copy.pin, count: pinned.length });
        pinned.forEach((entry, index) =>
          items.push({
            type: "row",
            key: `pin:${entry.computerKey}:${entry.session.id}`,
            computerKey: entry.computerKey,
            computerName: multi ? entry.computerName : undefined,
            session: entry.session,
            position: positionOf(index, pinned.length),
            showProject: true,
          }),
        );
      }
      const todayStart = startOfDay(now);
      const buckets = new Map<string, ScopedEntry[]>();
      for (const entry of recent) {
        const bucket = dayBucket(entry.at, todayStart, locale);
        let list = buckets.get(bucket);
        if (!list) {
          list = [];
          buckets.set(bucket, list);
        }
        list.push(entry);
      }
      for (const [title, group] of buckets) {
        items.push({ type: "header", key: `h-${title}`, title });
        group.forEach((entry, index) => items.push(rowOf(entry, positionOf(index, group.length), "c", true, multi)));
      }
    }
  }

  return {
    items,
    waiting: waiting.length,
    running: running.length,
    failed: failed.length,
    pinnedCount: allLiveSessions.filter((entry) => pinnedSet.has(entry.session.id)).length,
    snoozedCount: snoozedSessions.length,
    totalTerminals: allTerminals.length,
    totalLiveSessions: allLiveSessions.length,
  };
}

export function searchMultiComputerItems(
  inputs: readonly ComputerHomeInput[],
  queryOrWords: string | string[],
  locale: Locale,
  multiComputer: boolean,
): HomeItem[] {
  const words = Array.isArray(queryOrWords) ? queryOrWords : searchWords(queryOrWords);
  if (words.length === 0) return [];
  const copy = sectionWords(locale);
  const current: ScopedEntry[] = [];
  const archived: ScopedSession[] = [];

  for (const input of inputs) {
    if (input.locked) continue;
    const extra = multiComputer ? [input.computerName] : undefined;
    for (const raw of input.sessions) {
      const session = normalizeSessionForReachability(raw, input.online);
      if (!sessionMatches(session, words, extra)) continue;
      if (session.archived) {
        archived.push({
          computerKey: input.computerKey,
          computerName: input.computerName,
          computerOnline: input.online,
          session,
        });
      } else {
        current.push({
          kind: "session",
          computerKey: input.computerKey,
          computerName: input.computerName,
          session,
          at: session.updatedAt,
        });
      }
    }
    for (const terminal of input.terminals) {
      if (!terminalMatches(terminal, words, extra)) continue;
      current.push({
        kind: "terminal",
        computerKey: input.computerKey,
        computerName: input.computerName,
        terminal,
        at: terminal.activeAt,
      });
    }
  }

  current.sort((a, b) => b.at - a.at);
  archived.sort(newestScoped);

  const items: HomeItem[] = [];
  if (current.length) {
    items.push({ type: "header", key: "h-found", title: copy.found, count: current.length });
    current.forEach((entry, index) => items.push(rowOf(entry, positionOf(index, current.length), "f", true, multiComputer)));
  }
  if (archived.length) {
    items.push({ type: "header", key: "h-found-archived", title: copy.archived, count: archived.length });
    archived.forEach((entry, index) =>
      items.push({
        type: "row",
        key: `fa:${entry.computerKey}:${entry.session.id}`,
        computerKey: entry.computerKey,
        computerName: multiComputer ? entry.computerName : undefined,
        session: entry.session,
        position: positionOf(index, archived.length),
        showProject: true,
      }),
    );
  }
  return items;
}

/** Counts live sessions waiting on user approval/input across the supplied computers. */
export function countWaitingSessionsAcrossComputers(inputs: readonly ComputerHomeInput[]): number {
  let count = 0;
  for (const input of inputs) {
    if (!input.online || input.locked) continue;
    for (const session of input.sessions) {
      if (!session.archived && needsAttention(session)) count += 1;
    }
  }
  return count;
}
