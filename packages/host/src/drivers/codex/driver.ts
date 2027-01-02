import { rolloutAttention, type CodexAttention } from "./attention.js";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { archivedThreadIds } from "./archives.js";
import { CodexImports, hasOwnTurns } from "./imports.js";
import { readRolloutTail, resolveRollout, rolloutStamp, type RolloutFile } from "./rollout-file.js";
import { codexPreview } from "./computer-preview.js";
import { ABANDON, RpcError, questionReplies, type ToolDetail, updateAsyncQuestions, type AsyncQuestion, sessionGoalSchema, type GoalChange, type SessionGoal, type ContentBlock, type QuestionAnswer, type RpcId, type SessionState, type SessionUpdate } from "@linkshell/wire";
import { RPC_METHOD_NOT_FOUND, type AgentAuth, type BackgroundTask } from "@linkshell/wire";
import { parseCodexAccountStatus, parseCodexLoginStatus, runStatusCommand } from "../auth.js";
import type { DiscoveryWatch } from "../../discovery-watch.js";
import type { AgentDriver, DiscoveredSession, DriverHost, DriverStatus, ForkOptions, HistoryItem, LaunchSpec, NativeSessionAvailability, SideOutput, SideRequest } from "../types.js";
import { behaviorCapabilities, type DriverBehavior } from "../behavior.js";
import { CodexAppServer, CodexSharedServer, findCodex, sharedServerSocket } from "./app-server.js";
import { macAppCodexCandidates, windowsDesktopCodexCandidates } from "./installation.js";
import { binaryFingerprint, candidateSignature, envWithLiveUserPaths, installRecheckDue } from "../binary-fingerprint.js";
import { codexConfigFingerprint, configEpochHash, mergeRefreshedShellEnv, refreshLoginShellEnvOnChange, shellProfileFingerprint } from "../provider-config.js";
import {
  APPROVAL_METHODS,
  QUESTION_METHODS,
  mapApprovalRequest,
  mapGlobalNotice,
  mapQuestionRequest,
  unshownElicitation,
  mapNotification,
  threadStateOf,
  threadToDiscovered,
  spawnedThreads,
  subagentHistory,
  threadToHistory,
  toCodexInput,
  toolStart,
  turnCutOff,
  turnUnderWay,
  type ApprovalRequest,
  type CodexThread,
  type CodexThreadState,
  type CodexTurn,
} from "./mapper.js";
import { nestHistory, nestUnder } from "../nesting.js";
import { settledCalls } from "../settle.js";
import { inOrder } from "../queue.js";
import { applyOverrides, configOptions, effective, newThreadModels, pendingOverrides, serviceTiersOf, settingsFrom, settingsFromConfig, settingsFromTurnContext, turnOverrides, type CodexModel, type CodexOverrides, type CodexSettings } from "./settings.js";
import { COMMANDS, INIT_PROMPT, commandOf, type CodexSkill } from "./commands.js";
import { CodexMcpApps } from "./mcp-apps.js";
import { unheldThreads, type OpenFiles } from "./holders.js";

export interface CodexDriverOptions {
  socketPath: string;
  command?: string;
  env?: NodeJS.ProcessEnv;
  hostVersion: string;
  /** Delay before restarting a crashed app-server; doubles up to 30s. */
  restartDelayMs?: number;
  /**
   * Codex's own background server, joined for the threads that live in it
   * (default: where the installed Codex keeps it). `false`: never.
   */
  sharedSocketPath?: string | false;
  /** How often a thread that can only be read is looked at again. */
  observeIntervalMs?: number;
  /** How long a thread no device has open, and that isn't working, stays joined. */
  releaseDelayMs?: number;
  /** Optional backoff schedule (ms) for Unix socket reconnect retries while the self-hosted app-server child stays alive. */
  reconnectBackoffsMs?: readonly number[];
  /** Minimum interval (ms) between periodic `--version` probes when binary metadata did not change; defaults to 30s. */
  installCheckIntervalMs?: number;
  /** Which files some process has open (default `lsof`): tells whether a thread's writer is still there. */
  openFiles?: OpenFiles;
}

/**
 * Codex `thread/fork` only honored `lastTurnId` truncation starting in 0.143.0
 * (0.142.0 accepted the RPC and silently returned full history). Unversioned/fake
 * dev builds (`0.0.0*` or missing) stay allowed so local/test fixtures keep working.
 */
export function supportsNativeMidTurnFork(version: string | undefined): boolean {
  if (!version) return true;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return true;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major === 0 && minor === 0 && patch === 0) return true;
  return major > 0 || (major === 0 && minor >= 143);
}

/** Where a thread is loaded: this host's app-server, or Codex's own background server. */
type Home = "own" | "shared";

interface ThreadPage {
  data: CodexThread[];
  nextCursor?: string | null;
}

/** The most threads `thread/list` gives in one page. */
const THREAD_PAGE = 100;
/** Per-session Host preference, never sent to Codex as a model or turn override. */
const KEEP_CONTROL = "keep_control";
/** How far back `reportOlderThreads` goes. */
const OLDER_THREADS_LIMIT = 5000;

/** A thread another Codex process holds and doesn't share: read from disk for as long as a device has it open. */
interface Observed {
  goalCheckedAt?: number;
  goalReading?: boolean;
  /** The thread's file and how it looked when last read: unchanged means nothing new. */
  path?: string;
  stamp?: string;
  /** The items already reported. */
  seen: Set<string>;
  running: boolean;
  /** True when the last completed turn was explicitly interrupted (Codex pauses automatic queue dispatch). */
  interrupted: boolean;
  /** The turn that is running there. */
  turnId?: string;
  timer: ReturnType<typeof setInterval>;
  reading?: boolean;
  /** Last time it was looked at whether any process still holds the thread (see `checkWriter`). */
  writerCheckedAt?: number;
  /** A turn found cut off (no process holds the thread): read again it still has no end, and is not running. */
  cutOff?: string;
  /** Last time we probed whether the external desktop app released its writer lock. */
  takeUpCheckedAt?: number;
}

/** A message left in Codex's own queue for a thread another process holds. */
interface Waiting {
  clientMessageId: string;
  submissionId: string;
  text: string;
  images: number;
  /** As Codex has it: what is sent if the message is put into the running turn instead. */
  input: unknown[];
}

/** A thread this host is subscribed to: what has finished in it, and what was still running when it was joined. */
interface Joined {
  thread: CodexThread;
  underWay: Record<string, unknown>[];
}

/** Codex's refusal to load a thread that another process has loaded. */
function heldElsewhere(error: unknown): boolean {
  return error instanceof Error && /already has (?:an active|a live local) writer/i.test(error.message);
}

/** A turn explicitly stopped by the user: Codex pauses automatic queue dispatch (`AgentStatus::Interrupted`). */
function isInterruptedTurn(turn: CodexTurn | undefined, cutOff = false): boolean {
  return !cutOff && turn?.status === "interrupted" && turn.completedAt != null;
}

/** True when an older app-server does not support our `thread/turns/list` / `thread/items/list` contract at all. */
function isMissingRpcMethod(error: unknown): boolean {
  if (error instanceof RpcError && error.code === RPC_METHOD_NOT_FOUND) return true;
  if (!(error instanceof Error)) return false;
  return (
    /unknown variant [`'"]?thread\/(?:turns|items)\/list[`'"]?|unknown method|method not found/i.test(error.message) ||
    /(?:unknown|unexpected|unrecognized)\s+field.*(?:itemsView|sortDirection)/i.test(error.message)
  );
}

/** True when paginated turn listing is unavailable (older app-server, schema mismatch, or non-paginated thread) and `includeTurns: true` should be tried instead. */
function isUnsupportedPaginatedTurns(error: unknown): boolean {
  if (isMissingRpcMethod(error)) return true;
  if (error instanceof RpcError && error.code === -32602) return true;
  if (!(error instanceof Error)) return false;
  // Ephemeral threads reject both paginated listing and includeTurns; don't retry them.
  if (/ephemeral threads do not support/i.test(error.message)) return false;
  return /not supported|does not use paginated history|only supports paginated|unknown variant|unknown field|invalid params/i.test(error.message);
}

/** True when an older app-server rejects `excludeTurns` as an unknown/invalid `thread/resume` field. */
function isUnsupportedExcludeTurns(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof RpcError && error.code === -32602 && /excludeTurns/i.test(error.message)) return true;
  return /(?:unknown|unexpected|unrecognized|invalid|unsupported)\s+(?:field|param|parameter|property|argument).*excludeTurns|excludeTurns.*(?:unknown|unexpected|unrecognized|invalid|not supported|unsupported)/i.test(
    error.message,
  );
}

/** True only when `turn/steer` failed because the expected turn is no longer active. */
function isStaleTurnSteerError(error: unknown): boolean {
  if (
    error instanceof RpcError &&
    (error.appCode === "timeout" ||
      error.appCode === "closed" ||
      error.appCode === "unauthorized" ||
      error.appCode === "agent_unavailable" ||
      error.code === -32602)
  ) {
    return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\bno (?:matching )?active turn\b|\bturn\b.*\b(?:not active|already (?:completed|ended|finished|interrupted)|not found|mismatch|does not match)\b|\bexpectedTurnId\b|\bexpected_turn_id\b|\bstale turn\b/i.test(
    message,
  );
}

/**
 * The last `turn_context` in a rollout file. Read from the end a piece at a
 * time: the files run to many megabytes, and every turn begins with one.
 * Undefined when there is none within `limit` or the file can't be read.
 */
export async function lastTurnContext(rollout: string | RolloutFile, chunk = 256 * 1024, limit = 8 * 1024 * 1024): Promise<Record<string, unknown> | undefined> {
  const found = typeof rollout === "string" ? resolveRollout(rollout) : rollout;
  return found && readRolloutTail(found, limit, (file): Record<string, unknown> | undefined => {
    const size = file.size;
    let end = size;
    let tail = "";
    while (end > 0 && size - end < limit) {
      const start = Math.max(0, end - Math.min(chunk, limit - (size - end)));
      tail = file.read(start, end).toString("utf8") + tail;
      end = start;
      const lines = tail.split("\n");
      // The first line may be cut off, unless the read reached the start of the file.
      for (let index = lines.length - 1; index >= (start === 0 ? 0 : 1); index--) {
        const line = lines[index]!;
        if (!line.includes('"turn_context"')) continue;
        try {
          const entry = JSON.parse(line) as { type?: unknown; payload?: unknown };
          if (entry.type === "turn_context" && entry.payload && typeof entry.payload === "object") return entry.payload as Record<string, unknown>;
        } catch {
          // Not a whole line: keep looking.
        }
      }
      if (start > 0) tail = lines[0]!;
    }
    return undefined;
  });
}

/** Changes when the rollout Codex reports at `reported` does. Undefined: no file was found, which is never "unchanged". */
function rolloutStampAt(reported: string): string | undefined {
  const file = resolveRollout(reported);
  return file && rolloutStamp(file);
}

/** The text of a message as Codex holds it. */
function textOf(input: Record<string, unknown>[]): string {
  return input.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : "")).join("").trim();
}

/** A request id from Codex's background server: both servers count theirs from the same numbers. */
const sharedRequestId = (id: string): string => `shared-${id}`;

// Surface-neutral, truthful messages when a Codex thread is exclusively locked
// by an external desktop app's private stdio app-server (no shared daemon).
const HELD_RUNNING_SEND =
  "当前回合正在电脑上的 ChatGPT / Codex 桌面端运行，未能写入桌面端队列；请在该桌面端停止并关闭/退出后点「重新检测」，或点击「分叉并继续」在 LinkShell 中接续。";
const HELD_IDLE_SEND =
  "此会话仍由电脑上的 ChatGPT / Codex 桌面端独占打开，且未能写入桌面端队列；请关闭或退出该桌面端后点「重新检测」，或点击「分叉并继续」在 LinkShell 中继续。";
const HELD_STEER_SEND =
  "当前回合正在电脑上的 ChatGPT / Codex 桌面端运行，外部无法直接插话；请改用普通发送排入桌面端队列（本轮结束后自动开始），或点「分叉并继续」。";
const HELD_INTERRUPTED_SEND =
  "此会话在电脑上的 ChatGPT / Codex 桌面端已被手动中断，桌面端会暂停自动发送外部队列消息；请在桌面端继续或关闭该会话后点「重新检测」，或点击「分叉并继续」在 LinkShell 中立刻发送。";
const HELD_STOP =
  "当前回合正在电脑上的 ChatGPT / Codex 桌面端运行，无法从外部强制停止；请在该桌面端停止此回合。";
const HELD_ANSWER =
  "当前问题所在的回合正在电脑上的 ChatGPT / Codex 桌面端运行，无法从外部直接回传回答；请在该桌面端回答，或关闭/退出那边后继续。";
const HELD_COMMAND =
  "此会话正由电脑上的 ChatGPT / Codex 桌面端独占打开；请先在那边关闭或退出后重试，或点击「分叉并继续」在 LinkShell 中操作。";

/**
 * What a side conversation's thread is told, as Codex's own `/side` tells it:
 * the history it was forked with is for reference, and it changes nothing.
 */
const SIDE_INSTRUCTIONS = [
  "You are in a side conversation forked from the user's main thread, not in the main thread itself.",
  "The history before the side-conversation boundary is reference only: do not continue, carry out or complete any task, plan, tool call, approval or edit from it. Only messages after the boundary are instructions for you.",
  "Answer questions and explore without changing anything: you may read and search files and run commands that change nothing, but do not modify files, git state, configuration or the workspace, do not ask for broader permissions, and do not start or talk to sub-agents.",
  "Keep answers short; the user is reading them on a phone.",
].join("\n\n");

const SIDE_BOUNDARY = "Side conversation boundary. Everything before this point is the main thread's history, for reference only. What the user asks from here on is the side conversation.";

interface SideThread {
  key: string;
  threadId: string;
  turnId?: string;
  /** The message the last text belonged to: a new one starts a new paragraph. */
  messageId?: string;
  out?: SideOutput;
  finish?: (error?: Error) => void;
}

interface PendingApproval {
  threadId: string;
  method: string;
  /** The turn that asked (the parent's, for a sub-agent). */
  turnId?: string;
  request: ApprovalRequest;
  answer: (result: unknown) => void;
  abandon: () => void;
}

/** Under CODEX_HOME, what changes whenever Codex runs and never says anything about its threads. */
const CODEX_NOISE = /^(?:tmp|log|logs_[^\\/]*|shell_snapshots|\.tmp[^\\/]*)(?:[\\/]|$)|\.lock$|-shm$/;

/** Whether a file under CODEX_HOME (relative path) may be one Codex's session list is read from. */
export function codexListingFile(file: string): boolean {
  return !CODEX_NOISE.test(file);
}

/**
 * Codex, tier multi_client: LinkShell and the desktop TUI (`codex --remote`)
 * are both clients of one app-server, so every thread is live on both sides.
 *
 * Codex lets one process have a thread loaded at a time. A thread loaded in
 * Codex's own background server (a plain `codex` in a terminal) is joined
 * there, as one more client. A thread exclusively locked by a process that
 * exposes no shared server (e.g. ChatGPT / Codex desktop app's private stdio
 * app-server) is observed read-only from disk; ordinary messages are handed
 * off through Codex's official durable queue (`thread/queue/add`, watched and
 * auto-dispatched by the desktop app-server unless the thread was manually
 * interrupted), auto-promoted back to full control once that writer lock is
 * released, and cleanly forkable via official `thread/fork`.
 */
export class CodexDriver implements AgentDriver {
  readonly id = "codex";
  readonly label = "Codex";
  readonly behavior: DriverBehavior = Object.freeze({
    desktop: "multi_client",
    history: "native-snapshot",
    turnCompletion: "native-events",
    busyInput: "native-steer",
    fork: "native-turn",
    detach: "native-unsubscribe",
  });
  get tier() { return this.behavior.desktop; }
  readonly capabilities = {
    interrupt: true,
    permissions: true,
    images: true,
    models: true,
    modes: true,
    side: true,
    ...behaviorCapabilities(this.behavior),
  };

  private host?: DriverHost;
  private server?: CodexAppServer;
  private command = "codex";
  private current: DriverStatus = { installed: false };
  private readonly threads = new Map<string, CodexThreadState>();
  private readonly attached = new Set<string>();
  /** Threads Codex copied in from another agent's session (see imports.ts). */
  private readonly imports = new CodexImports(() => this.codexHome());
  /** Per copied thread: whether its rollout, as of `stamp`, has a turn of Codex's own. */
  private readonly copiedTurns = new Map<string, { stamp: string; own?: boolean }>();
  /** Threads this connection started: already subscribed, and not on disk until their first turn. */
  private readonly startedHere = new Set<string>();
  /** Threads this connection forked: suppress `thread/started` from misclassifying them as external TUI threads. */
  private readonly forkedHere = new Set<string>();
  private readonly followRetries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly startsInFlight = new Set<Promise<unknown>>();
  private readonly approvals = new Map<string, PendingApproval>();
  /** Recent tool titles by item, so a file-change approval can name its files. */
  private readonly toolTitles = new Map<string, string>();
  /** Tool call ids remembered per root thread, evicted when the thread detaches. */
  private readonly threadTools = new Map<string, Set<string>>();
  private readonly settings = new Map<string, CodexSettings>();
  /** What a device chose for each thread; kept in the host's state so a restart before the next turn doesn't lose it. */
  private readonly overrides = new Map<string, CodexOverrides>();
  /** A Stop clicked during a permission change must also stop its continuation. */
  private readonly permissionResumes = new Map<string, { cancelled: boolean; seenTurns: Set<string>; finishedTurns: Map<string, string> }>();
  /** Side conversations (`sideAsk`), by `<parent>\n<sideId>`, and their threads. */
  private readonly sides = new Map<string, SideThread>();
  private readonly sideThreads = new Map<string, SideThread>();
  /** Turns that run under the full access a device chose, started with it or chosen while they ran. */
  private readonly fullAccessTurns = new Set<string>();
  /** Sub-agent thread → the parent thread and the spawnAgent call its work nests under. */
  private readonly children = new Map<string, { threadId: string; toolCallId: string; path?: string; stamp?: string }>();
  /** Each spawnAgent call's card detail, so the sub-agent's running state can be added to it without losing the rest. */
  private readonly spawnDetails = new Map<string, Extract<ToolDetail, { type: "subagent" }>>();
  /** The latest turn update of threads not (yet) known as anyone's sub-agent: see `placeEarlyTurns`. */
  private readonly earlyTurns = new Map<string, Extract<SessionUpdate, { sessionUpdate: "ls_turn" }>>();
  /** Turns this host started in plan mode (Codex's turn says nothing of its mode). */
  private readonly planTurns = new Set<string>();
  /** Threads Codex reported as sub-agents (parentThreadId set); never shown as sessions. */
  private readonly subThreads = new Set<string>();
  /** Each thread's working directory: where its skills are looked up. */
  private readonly cwds = new Map<string, string>();
  private readonly skills = new Map<string, Promise<CodexSkill[]>>();
  private readonly goalAvailable = new Set<string>();
  private readonly goalRevision = new Map<string, number>();
  private skillsRevision = 0;
  private models?: Promise<CodexModel[]>;
  private modelsLoadedAt?: number;
  private lastModels: CodexModel[] = [];
  private restartTimer?: ReturnType<typeof setTimeout>;
  private restartDelay: number;
  private stopped = false;
  private shared?: CodexSharedServer;
  /** Threads loaded in Codex's background server: announced by it, or joined there. */
  private readonly inShared = new Set<string>();
  private readonly observed = new Map<string, Observed>();
  private readonly takingUp = new Map<string, Promise<void>>();
  /** Messages in Codex's own queue for threads another process holds: it starts them when it is idle or its turn ends. */
  private readonly waiting = new Map<string, Waiting[]>();
  /** Notifications for a thread being joined, held until its history has been read. */
  private readonly joining = new Map<string, { method: string; params: unknown; from: Home }[]>();
  /** Threads a device has open. */
  private readonly taskProcesses = new Map<string, Map<string, string>>();
  private readonly taskPolls = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly taskSyncs = new Map<string, Promise<void>>();
  private readonly stoppingTasks = new Set<string>();
  private readonly taskRevisions = new Map<string, number>();
  private readonly watching = new Set<string>();
  /** Threads another client of this host's app-server opened (`linkshell codex`): followed for as long as the host runs. */
  private readonly kept = new Set<string>();
  /** Threads started here that have had no turn: nothing on disk yet to come back to. */
  private readonly fresh = new Set<string>();
  private readonly releases = new Map<string, ReturnType<typeof setTimeout>>();
  /** What was last announced per thread (settings, commands): a thread joined again says it only if it changed. */
  private readonly announced = new Map<string, string>();
  /** Per-server support for paginated turn hydration (`excludeTurns` + `thread/turns/list`); cleared on reconnect. */
  private readonly paginatedTurns = new Map<Home, boolean>();
  /** Whether the own app-server accepts `sortKey: "recency_at"` on `thread/list`; cleared on reconnect. */
  private recencySortSupported?: boolean;
  /** Last known real activity timestamp per thread (ms), used when older Codex builds omit `recencyAt`. */
  private readonly knownActivityAt = new Map<string, number>();
  /** Holds pre-resume timestamps for older Codex builds whose `thread/resume` bumps `updatedAt` without `recencyAt`. */
  private readonly resumeTimestampHold = new Map<string, { before: number; bumped: number }>();
  /** Known turn count per thread so `thread/reverted` computes exact turn retraction deltas. */
  private readonly knownTurnCounts = new Map<string, number>();
  /** Turn IDs already counted in `knownTurnCounts` so duplicate notifications never double-count. */
  private readonly countedTurnIds = new Map<string, Set<string>>();
  /** Serialized `thread/reverted` reads per thread so rapid reverts apply in order. */
  private readonly revertReports = new Map<string, Promise<void>>();
  private readonly observeIntervalMs: number;
  private readonly releaseDelayMs: number;
  private readonly installCheckIntervalMs: number;
  private readonly sharedSocketPath?: string;
  private started = false;
  private lastInstallCheckAt = 0;
  private lastCandidateSignature?: string;
  private lastProviderConfigFingerprint?: string;
  private lastShellProfileStamp?: string;
  private refreshedShellEnv?: NodeJS.ProcessEnv;
  private pendingConfigReload = false;
  private configReloadInFlight?: Promise<boolean>;
  private providerChangedAt = 0;
  private readonly reconciledProviderAt = new Map<string, number>();
  /** Threads that were loaded before a provider switch and should adopt the new provider's default if their old model is absent. */
  private readonly providerReloadedThreads = new Set<string>();
  private installedRealPath?: string;
  private pendingInstall?: { command: string; version: string; realPath?: string; signature?: string; reason?: "install" | "provider_config" };
  private installCheckInFlight?: Promise<boolean>;
  private upgrading?: Promise<void>;
  readonly mcpApps = new CodexMcpApps({
    request: (method, params, threadId) => (threadId ? this.rpcFor(threadId, method, params) : this.rpc(method, params)),
    reach: (threadId) => (this.observed.has(threadId) ? "held" : this.attached.has(threadId) ? "joined" : "unloaded"),
    lateDetail: (threadId, toolCallId, detail) => this.lateDetail(threadId, toolCallId, detail),
    log: (message) => this.host?.log(message),
  });

  constructor(private readonly options: CodexDriverOptions) {
    this.restartDelay = options.restartDelayMs ?? 1000;
    this.sharedSocketPath = options.sharedSocketPath === false ? undefined : (options.sharedSocketPath ?? sharedServerSocket(options.env));
    this.observeIntervalMs = options.observeIntervalMs ?? 2000;
    this.releaseDelayMs = options.releaseDelayMs ?? 30_000;
    this.installCheckIntervalMs = options.installCheckIntervalMs ?? 30_000;
  }

  status(): DriverStatus {
    return this.current;
  }

  private runtimeEnv(): NodeJS.ProcessEnv {
    const base = mergeRefreshedShellEnv(this.options.env ?? process.env, this.refreshedShellEnv);
    return envWithLiveUserPaths(base);
  }

  private candidateCommands(env: NodeJS.ProcessEnv): string[] {
    if (this.options.command !== undefined) return [this.options.command];
    const extra =
      process.platform === "darwin"
        ? macAppCodexCandidates(env.HOME)
        : process.platform === "win32"
          ? windowsDesktopCodexCandidates(env)
          : [];
    return ["codex", ...extra];
  }

  async start(host: DriverHost): Promise<DriverStatus> {
    this.host = host;
    this.started = true;
    this.stopped = false;
    this.pendingInstall = undefined;
    const env = this.runtimeEnv();
    this.lastCandidateSignature = candidateSignature(this.candidateCommands(env), env);
    this.lastProviderConfigFingerprint = codexConfigFingerprint(env);
    this.lastShellProfileStamp = shellProfileFingerprint(env);
    this.pendingConfigReload = false;
    this.configReloadInFlight = undefined;
    const savedChangedAt = Number(this.host?.agentState?.(this.id).get("providerChangedAt") ?? 0);
    this.providerChangedAt = Number.isFinite(savedChangedAt) && savedChangedAt > 0 ? savedChangedAt : 0;
    this.lastInstallCheckAt = Date.now();
    const installation = await findCodex(this.options.command, env);
    if (!installation) {
      this.current = { installed: false };
      return this.current;
    }
    this.command = installation.command;
    this.installedRealPath = binaryFingerprint(installation.command, env).realPath;
    // Not the user's own `codex` on PATH: an app's bundled copy, which may be another version.
    if (installation.command !== (this.options.command ?? "codex")) host.log(`[codex] using ${installation.command} (v${installation.version})`);
    this.current = { installed: true, version: installation.version };
    await this.boot();
    return this.current;
  }

  refreshInstallation(options?: { force?: boolean }): Promise<boolean> {
    const install = this.maybeCheckInstallation(Boolean(options?.force), this.installCheckIntervalMs, true);
    const provider = this.maybeCheckProviderConfig();
    if (!install && !provider) return Promise.resolve(false);
    return Promise.all([install ?? Promise.resolve(false), provider ?? Promise.resolve(false)]).then(
      ([a, b]) => a || b,
    );
  }

  /**
   * Detects changes to `~/.codex/config.toml`, `auth.json`, custom `model_catalog_json`,
   * or shell profiles (e.g. switching provider via CC Switch or editing config.toml).
   * Codex's `app-server` caches its provider & `StaticModelsManager` at boot, so a quiescent
   * restart (`hotSwapServer`) is required for both `model/list` and conversations to use the new provider.
   */
  private maybeCheckProviderConfig(cwd?: string): Promise<boolean> | undefined {
    if (!this.started || !this.host || this.stopped || !this.current.installed) return undefined;
    if (this.configReloadInFlight) return this.configReloadInFlight;
    if (this.upgrading) return this.upgrading.then(() => false);
    const env = this.runtimeEnv();
    const fingerprint = codexConfigFingerprint(env, cwd);
    const globalFingerprint = codexConfigFingerprint(env);
    const changed =
      this.lastProviderConfigFingerprint !== undefined &&
      globalFingerprint !== this.lastProviderConfigFingerprint;
    if (!changed && !this.pendingConfigReload) {
      if (this.lastProviderConfigFingerprint === undefined) {
        this.lastProviderConfigFingerprint = globalFingerprint;
      }
      // Project-level `.codex/config.toml` changes still invalidate cached model list even without a server restart.
      if (cwd && fingerprint !== this.lastProjectConfigFingerprints.get(cwd)) {
        const had = this.lastProjectConfigFingerprints.has(cwd);
        this.lastProjectConfigFingerprints.set(cwd, fingerprint);
        if (had) this.clearModels();
      }
      return undefined;
    }
    if (changed) {
      this.lastProviderConfigFingerprint = globalFingerprint;
      if (cwd) this.lastProjectConfigFingerprints.set(cwd, fingerprint);
      this.providerChangedAt = Date.now();
      this.host?.agentState?.(this.id).set("providerChangedAt", String(this.providerChangedAt));
      this.clearModels();
      this.pendingConfigReload = true;
    }
    const run = (async (): Promise<boolean> => {
      if (changed) {
        const refreshed = await refreshLoginShellEnvOnChange(env, this.lastShellProfileStamp, (msg) => this.host?.log(msg));
        this.lastShellProfileStamp = refreshed.stamp;
        if (refreshed.env) this.refreshedShellEnv = refreshed.env;
      }
      if (!this.pendingConfigReload || !this.isQuiescentForProviderReload()) {
        if (changed) {
          this.host?.log("[codex] detected provider/config change; deferring app-server restart until active turns finish");
        }
        return false;
      }
      await this.hotSwapServer({
        command: this.command,
        version: this.current.version ?? "",
        realPath: this.installedRealPath,
        reason: "provider_config",
      });
      return true;
    })().finally(() => {
      if (this.configReloadInFlight === run) this.configReloadInFlight = undefined;
    });
    this.configReloadInFlight = run;
    return run;
  }

  private readonly lastProjectConfigFingerprints = new Map<string, string>();

  private isQuiescentForProviderReload(): boolean {
    if (this.stopped) return false;
    if (this.startsInFlight.size > 0 || this.joining.size > 0 || this.permissionResumes.size > 0 || this.takingUp.size > 0) return false;
    for (const [threadId, state] of this.threads) {
      if (this.inShared.has(threadId)) continue;
      if (state.activeTurnId) return false;
    }
    for (const pending of this.approvals.values()) {
      if (!this.inShared.has(pending.threadId)) return false;
    }
    for (const side of this.sides.values()) {
      if (!this.inShared.has(side.threadId)) return false;
    }
    return true;
  }

  /**
   * Synchronous fast-path: returns `undefined` (zero microtask overhead) when the driver has not
   * been started or neither disk metadata nor the probe cooldown require checking.
   */
  /** `background`: the hub's periodic look, which runs `codex --version` only when `installRecheckDue`. */
  private maybeCheckInstallation(force: boolean, cooldownMs: number, background = false): Promise<boolean> | undefined {
    if (!this.started || !this.host || this.stopped) return undefined;
    if (this.upgrading) return this.upgrading.then(() => false);
    if (this.installCheckInFlight) return this.installCheckInFlight;
    const env = this.runtimeEnv();
    const signature = candidateSignature(this.candidateCommands(env), env);
    const signatureChanged = signature !== this.lastCandidateSignature;
    const cooldownElapsed = Date.now() - this.lastInstallCheckAt >= cooldownMs
      && (!background || installRecheckDue(signature, this.lastCandidateSignature, this.current.installed));
    if (!force && !signatureChanged && !cooldownElapsed) {
      return this.pendingInstall ? this.applyPendingInstallIfQuiescent() : undefined;
    }
    const run = (async (): Promise<boolean> => {
      this.lastInstallCheckAt = Date.now();
      this.lastCandidateSignature = signature;
      const installation = await findCodex(this.options.command, env);
      if (this.stopped) return false;
      if (!installation) {
        // Do not tear down an active installation on transient ENOENT while an installer replaces files.
        return false;
      }
      const realPath = binaryFingerprint(installation.command, env).realPath;
      if (!this.current.installed) {
        this.command = installation.command;
        this.installedRealPath = realPath;
        if (installation.command !== (this.options.command ?? "codex")) {
          this.host?.log(`[codex] discovered ${installation.command} (v${installation.version})`);
        } else {
          this.host?.log(`[codex] discovered codex v${installation.version}`);
        }
        this.current = { installed: true, version: installation.version };
        await this.boot();
        if (!this.stopped) this.host?.statusChanged?.(this.id);
        return true;
      }
      const changed =
        installation.version !== this.current.version ||
        installation.command !== this.command ||
        (realPath !== undefined && this.installedRealPath !== undefined && realPath !== this.installedRealPath);
      if (!changed) {
        this.pendingInstall = undefined;
        return false;
      }
      this.pendingInstall = { command: installation.command, version: installation.version, realPath, signature };
      const applied = await this.applyPendingInstallIfQuiescent();
      if (!applied) {
        this.host?.log(
          `[codex] detected codex v${installation.version} (running v${this.current.version ?? "unknown"}); deferring app-server restart until active turns finish`,
        );
      }
      return applied;
    })().finally(() => {
      if (this.installCheckInFlight === run) this.installCheckInFlight = undefined;
    });
    this.installCheckInFlight = run;
    return run;
  }

  private isQuiescent(): boolean {
    if (this.stopped) return false;
    if (this.startsInFlight.size > 0 || this.joining.size > 0 || this.permissionResumes.size > 0 || this.takingUp.size > 0) return false;
    for (const [threadId, state] of this.threads) {
      if (this.inShared.has(threadId)) continue;
      if (state.activeTurnId) return false;
    }
    for (const pending of this.approvals.values()) {
      if (!this.inShared.has(pending.threadId)) return false;
    }
    for (const side of this.sides.values()) {
      if (!this.inShared.has(side.threadId)) return false;
    }
    for (const threadId of this.fresh) {
      if (this.watching.has(threadId)) return false;
    }
    return true;
  }

  private maybeApplyPendingInstall(): void {
    if (this.upgrading) return;
    if (this.pendingInstall && this.isQuiescent()) {
      void this.applyPendingInstallIfQuiescent().catch((error: unknown) => {
        this.host?.log(`[codex] deferred app-server upgrade failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    if (this.pendingConfigReload && this.isQuiescentForProviderReload()) {
      void this.maybeCheckProviderConfig()?.catch((error: unknown) => {
        this.host?.log(`[codex] deferred provider config reload failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  private async applyPendingInstallIfQuiescent(): Promise<boolean> {
    if (!this.pendingInstall || !this.isQuiescent()) return false;
    const next = this.pendingInstall;
    await this.hotSwapServer(next);
    return true;
  }

  private async hotSwapServer(next: { command: string; version: string; realPath?: string; signature?: string; reason?: "install" | "provider_config" }): Promise<void> {
    if (this.stopped) return;
    if (this.upgrading) return this.upgrading;
    const swap = (async () => {
      const previousVersion = this.current.version;
      const previousCommand = this.command;
      const isProviderReload = next.reason === "provider_config";
      this.host?.log(
        isProviderReload
          ? "[codex] detected provider/config change; restarting app-server to reload models and credentials"
          : `[codex] detected installation change (${previousCommand} v${previousVersion ?? "unknown"} -> ${next.command} v${next.version}); restarting app-server`,
      );
      // Snapshot currently viewed idle threads so their composer model pickers refresh after swap.
      const toReattach = [...this.watching].filter((id) => !this.inShared.has(id) && !this.fresh.has(id) && this.attached.has(id));
      if (this.restartTimer) {
        clearTimeout(this.restartTimer);
        this.restartTimer = undefined;
      }
      for (const timer of this.followRetries.values()) clearTimeout(timer);
      this.followRetries.clear();
      for (const timer of this.releases.values()) clearTimeout(timer);
      this.releases.clear();

      const oldServer = this.server;
      this.server = undefined;
      await oldServer?.stop();
      if (this.stopped) return;

      this.paginatedTurns.delete("own");
      this.recencySortSupported = undefined;
      this.clearModels();
      this.skills.clear();
      for (const threadId of [...this.attached]) {
        if (this.inShared.has(threadId)) continue;
        this.loseTasks(threadId);
        this.attached.delete(threadId);
        this.threads.delete(threadId);
        this.settings.delete(threadId);
        for (const key of this.announced.keys()) {
          if (key.endsWith(`:${threadId}`)) this.announced.delete(key);
        }
        if (isProviderReload) this.providerReloadedThreads.add(threadId);
        this.host?.detached(this.id, threadId);
      }
      for (const threadId of [...this.observed.keys()]) {
        this.stopObserving(threadId);
        this.host?.detached(this.id, threadId);
      }
      this.startedHere.clear();
      this.forkedHere.clear();
      this.fresh.clear();
      this.kept.clear();

      this.command = next.command;
      this.installedRealPath = next.realPath;
      if (next.signature !== undefined) this.lastCandidateSignature = next.signature;
      this.current = { installed: true, version: next.version };
      if (!isProviderReload) this.pendingInstall = undefined;
      this.pendingConfigReload = false;

      await this.boot();
      if (this.stopped) return;
      this.host?.statusChanged?.(this.id);

      for (const threadId of toReattach) {
        if (this.stopped || !this.watching.has(threadId)) continue;
        void this.host?.follow(this.id, threadId).catch(() => {});
      }
    })().finally(() => {
      if (this.upgrading === swap) this.upgrading = undefined;
    });
    this.upgrading = swap;
    return swap;
  }

  async authStatus(): Promise<AgentAuth> {
    try {
      const auth = parseCodexAccountStatus(await this.rpc("account/read", { refreshToken: false }));
      if (auth) return auth;
    } catch {
      // Older app-servers may not expose account/read. The CLI is advisory too.
    }
    return parseCodexLoginStatus(await runStatusCommand(this.command, ["login", "status"], this.runtimeEnv()));
  }

  async stop(): Promise<void> {
    this.mcpApps.stop();
    if (this.attentionTimer) clearInterval(this.attentionTimer);
    this.attentionTimer = undefined;
    for (const timer of this.taskPolls.values()) clearTimeout(timer);
    this.taskPolls.clear();
    this.started = false;
    this.stopped = true;
    this.pendingInstall = undefined;
    this.clearModels();
    if (this.restartTimer) clearTimeout(this.restartTimer);
    for (const timer of this.followRetries.values()) clearTimeout(timer);
    this.followRetries.clear();
    for (const timer of this.releases.values()) clearTimeout(timer);
    this.releases.clear();
    for (const threadId of [...this.observed.keys()]) this.stopObserving(threadId);
    for (const pending of this.approvals.values()) pending.abandon();
    this.approvals.clear();
    this.shared?.close();
    this.shared = undefined;
    await this.server?.stop();
    this.server = undefined;
    this.paginatedTurns.clear();
    this.recencySortSupported = undefined;
    this.knownActivityAt.clear();
    this.resumeTimestampHold.clear();
    this.olderThreads = "unlisted";
    this.olderThreadsAttempts = 0;
  }

  private readonly attention = new Map<string, { stamp: string; value: CodexAttention | undefined; path: string; session: DiscoveredSession }>();
  private attentionTimer?: ReturnType<typeof setInterval>;
  private pollingReplies = false;

  /** An answered desktop question must not wait for the next full agent catalog refresh. */
  private async pollQuestionReplies(): Promise<void> {
    if (this.pollingReplies) return;
    this.pollingReplies = true;
    try {
      let pending = false;
      for (const [threadId, attention] of [...this.attention]) {
        if (!attention.value?.questions.length || this.attached.has(threadId) || this.observed.has(threadId)) continue;
        const file = resolveRollout(attention.path);
        const stamp = file && rolloutStamp(file);
        if (file && stamp !== attention.stamp) {
          const value = await rolloutAttention(file);
          // Opened, deleted or listed again while the file was read.
          if (this.attention.get(threadId) !== attention) continue;
          attention.stamp = stamp!;
          if (value) {
            const changed = JSON.stringify(value) !== JSON.stringify(attention.value);
            attention.value = value;
            if (changed) this.host?.sessionSeen(this.id, {
              ...attention.session, state: value.running ? "running" : "idle", asyncQuestions: value.questions,
            });
          }
        }
        pending ||= !!attention.value?.questions.length;
      }
      if (!pending && this.attentionTimer) {
        clearInterval(this.attentionTimer);
        this.attentionTimer = undefined;
      }
    } finally {
      this.pollingReplies = false;
    }
  }

  /** What the thread's rollout says of its current turn, read again only when the file has changed. */
  private async noteAttention(thread: CodexThread, session: DiscoveredSession): Promise<void> {
    const file = thread.path ? resolveRollout(thread.path) : undefined;
    const known = this.attention.get(thread.id);
    // No file found says nothing: what was read before stands.
    if (!thread.path || !file) return;
    const stamp = rolloutStamp(file);
    if (known?.stamp === stamp) return;
    // Codex compresses only a rollout no process has written for days, and reaching its end means
    // decompressing all of it: gigabytes, for every old thread listed. It can only add the end of
    // something this host saw under way before the file was compressed, so it is read only then.
    if (file.compressed && !known?.value?.running && !known?.value?.questions.length) return;
    this.attention.set(thread.id, { stamp, value: await rolloutAttention(file), path: thread.path, session });
  }

  archivedSessions(): Promise<string[]> {
    return archivedThreadIds((this.options.env ?? process.env).CODEX_HOME || join(homedir(), ".codex"));
  }

  private discoveredOf(thread: CodexThread): DiscoveredSession {
    const discovered = threadToDiscovered(thread);
    if (typeof thread.recencyAt === "number" && Number.isFinite(thread.recencyAt) && thread.recencyAt > 0) {
      this.resumeTimestampHold.delete(thread.id);
      this.knownActivityAt.set(thread.id, discovered.updatedAt);
      return discovered;
    }
    const hold = this.resumeTimestampHold.get(thread.id);
    if (hold) {
      if (discovered.updatedAt === hold.bumped) {
        return { ...discovered, updatedAt: hold.before };
      }
      this.resumeTimestampHold.delete(thread.id);
    }
    this.knownActivityAt.set(thread.id, discovered.updatedAt);
    return discovered;
  }

  /** One page of `thread/list`, newest first, in the best order this server offers. */
  private async listThreadPage(limit: number, cursor?: string): Promise<ThreadPage> {
    const page = cursor ? { limit, cursor } : { limit };
    const base = { ...page, archived: false, modelProviders: [], useStateDbOnly: true };
    if (this.recencySortSupported !== false) {
      try {
        const result = await this.rpc<ThreadPage>("thread/list", { ...base, sortKey: "recency_at" });
        this.recencySortSupported = true;
        return result;
      } catch (error) {
        if (!(error instanceof RpcError && (error.code === -32602 || error.code === -32600))) throw error;
        this.recencySortSupported = false;
      }
    }
    return this.rpc<ThreadPage>("thread/list", { ...base, sortKey: "updated_at" }).catch((error: unknown) => {
      if (!(error instanceof RpcError && error.code === -32602)) throw error;
      return this.rpc<ThreadPage>("thread/list", { ...page, archived: false });
    });
  }

  /**
   * Up to `limit` threads, following the server's cursor from `from` (the newest when absent).
   * `nextCursor`: where the listing goes on, when there is more.
   */
  private async listThreads(limit: number, from?: string): Promise<{ data: CodexThread[]; nextCursor?: string }> {
    const data: CodexThread[] = [];
    const ids = new Set<string>();
    const cursors = new Set<string>();
    let cursor = from;
    // (Bounded: a server that goes on handing out cursors with nothing behind them is not followed for ever.)
    for (let pages = Math.ceil(limit / THREAD_PAGE) + 4; pages > 0 && data.length < limit; pages--) {
      let page: ThreadPage;
      try {
        page = await this.listThreadPage(Math.min(limit - data.length, THREAD_PAGE), cursor);
      } catch (error) {
        if (cursor === from) throw error;
        // Codex says a failed page is no sign that the list has ended: what was listed stands, the rest is asked for again later.
        this.host?.log(`[codex] thread/list stopped after ${data.length} threads: ${error instanceof Error ? error.message : String(error)}`);
        return { data, nextCursor: cursor };
      }
      for (const thread of page.data) {
        // A thread used between two pages moves up the order and is listed a second time.
        if (ids.has(thread.id)) continue;
        ids.add(thread.id);
        data.push(thread);
      }
      cursor = page.nextCursor ?? undefined;
      if (!cursor || cursors.has(cursor)) return { data };
      cursors.add(cursor);
    }
    return { data, nextCursor: cursor };
  }

  async listSessions(limit: number): Promise<DiscoveredSession[]> {
    const configCheck = this.maybeCheckProviderConfig();
    if (configCheck) await configCheck;
    // A scan-and-repair of the entire rollout directory on every poll times out on large histories.
    // Other interactive clients can also be using a different provider, or an older active thread.
    void this.connectShared(); // Also receive thread/started when the desktop uses its local daemon.
    const result = await this.listThreads(limit);
    await this.readCopiedTurns(result.data);
    const listed: DiscoveredSession[] = [];
    for (const thread of result.data) {
      const discovered = { ...this.discoveredOf(thread), archived: false };
      await this.noteAttention(thread, discovered);
      listed.push(discovered);
    }
    await this.settleOrphanedTurns(result.data.map((thread) => thread.id));
    this.reportOlderThreads(result.nextCursor);
    return listed.map((discovered) => this.withLiveState(discovered));
  }

  /** For the listed threads Codex copied in from another agent: whether each has had a turn of its own since. */
  private async readCopiedTurns(threads: CodexThread[]): Promise<void> {
    for (const thread of threads) {
      if (!this.imports.importOf(thread.id) || !thread.path) continue;
      const file = resolveRollout(thread.path, this.codexHome());
      if (!file) continue;
      const stamp = rolloutStamp(file);
      if (this.copiedTurns.get(thread.id)?.stamp === stamp) continue;
      this.copiedTurns.set(thread.id, { stamp, own: await hasOwnTurns(file) });
    }
  }

  /**
   * Codex's copy of another agent's session is not a Codex session: the original is listed
   * under its own agent, and the copy would be a second entry with the same title and first
   * message. It is one once a turn has been run in it, or once it was opened in LinkShell (the
   * user chose it there). Every other thread: Codex's records can't tell a deleted thread from
   * one without a turn yet (README.md), so "unknown".
   */
  nativeSessionAvailability(nativeId: string): NativeSessionAvailability {
    if (!this.imports.importOf(nativeId)) return "unknown";
    // Joined here: someone is using it in LinkShell right now.
    if (this.attached.has(nativeId)) return "unknown";
    if (this.host?.sessionLogged?.(this.id, nativeId)) return "available";
    const own = this.copiedTurns.get(nativeId)?.own;
    if (own === true) return "available";
    // Hidden only when its rollout was read and is an untouched copy: a thread outside the listed page,
    // without a path, or with a rollout that couldn't be read may have been continued in Codex.
    return own === false ? "missing" : "unknown";
  }

  /** A listed thread with what this host knows of its state beyond the listing server's own. */
  private withLiveState(discovered: DiscoveredSession): DiscoveredSession {
    const threadId = discovered.nativeId;
    // This host's app-server only knows the state of the threads loaded in it.
    const state = this.stateElsewhere(threadId);
    const attention = this.attention.get(threadId);
    // Live notifications win over the file, which can lag while the agent writes.
    if (!this.attached.has(threadId) && !this.observed.has(threadId) && attention?.value) {
      attention.session = discovered;
      if (attention.value.questions.length && this.host && !this.attentionTimer) {
        this.attentionTimer = setInterval(() => void this.pollQuestionReplies(), 1000);
        this.attentionTimer.unref?.();
      }
      return { ...discovered, state: attention.value.running ? "running" : "idle", asyncQuestions: attention.value.questions };
    }
    return state ? { ...discovered, state } : discovered;
  }

  private olderThreads: "unlisted" | "listing" | "listed" = "unlisted";
  private olderThreadsAttempts = 0;

  /**
   * The host lists only the newest threads, and asks every driver for the same number. The rest
   * of Codex's are reported to it once per start, in the background, so an old session can be
   * found and opened; one used again comes back to the top of the regular listing by itself.
   */
  private reportOlderThreads(cursor: string | undefined): void {
    if (this.olderThreads !== "unlisted" || !this.host) return;
    if (!cursor || this.olderThreadsAttempts >= 3) {
      this.olderThreads = "listed";
      return;
    }
    this.olderThreads = "listing";
    this.olderThreadsAttempts++;
    void (async () => {
      let from: string | undefined = cursor;
      for (let left = OLDER_THREADS_LIMIT; from && left > 0 && !this.stopped; ) {
        const page = await this.listThreads(THREAD_PAGE, from);
        if (page.data.length === 0 && page.nextCursor === from) throw new Error("thread/list made no progress");
        for (const thread of page.data) this.host?.sessionSeen(this.id, this.withLiveState({ ...this.discoveredOf(thread), archived: false }));
        left -= page.data.length;
        from = page.nextCursor;
        // (The host stores each one as it is reported: other work gets a turn between pages.)
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      this.olderThreads = "listed";
    })().catch((error: unknown) => {
      // Asked again from the next listing.
      this.olderThreads = "unlisted";
      this.host?.log(`[codex] could not list older threads: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private codexHome(): string {
    return (this.options.env ?? process.env).CODEX_HOME || join(homedir(), ".codex");
  }

  /**
   * CODEX_HOME: `thread/list` reads its state database, the archive, the
   * rollouts and the ledger of imported copies from it. Logs, locks and
   * temporary files change whenever Codex runs and say nothing about the list;
   * a `-shm` file is written by readers too, this host's own app-server among them.
   */
  discoveryWatch(): DiscoveryWatch[] | undefined {
    const dir = this.codexHome();
    return [{ dir, relevant: codexListingFile }];
  }

  /**
   * Threads no device has open, whose rollout shows a turn started and not ended: if no process
   * holds the thread any more (its holder died mid-turn), that turn is over and its questions
   * can't be answered. Checked on every listing (the hub lists every 30 s) until the file
   * changes again, so a dead holder's session stops showing as working within one listing.
   */
  private async settleOrphanedTurns(threadIds: string[]): Promise<void> {
    const candidates = threadIds.filter(
      (id) =>
        !this.attached.has(id) &&
        !this.observed.has(id) &&
        (Boolean(this.attention.get(id)?.value?.running) || this.host?.sessionDriver?.(this.id, id) === "desktop"),
    );
    if (candidates.length === 0) return;
    const unheld = await unheldThreads(this.codexHome(), candidates, this.options.openFiles);
    for (const id of unheld) {
      const attention = this.attention.get(id);
      // (Kept with the file's stamp: read again only once something writes to it.)
      if (attention?.value?.running) attention.value = { running: false, questions: [] };
      if (!this.attached.has(id) && !this.observed.has(id) && this.host?.sessionDriver?.(this.id, id) === "desktop") {
        this.reportHeld(id, false);
      }
    }
  }

  private stateElsewhere(threadId: string): SessionState | undefined {
    const watch = this.observed.get(threadId);
    if (watch) return watch.running ? "running" : "idle";
    if (!this.inShared.has(threadId) || !this.attached.has(threadId)) return undefined;
    if (this.hasApprovals(threadId)) return "waiting";
    return this.stateOf(threadId).activeTurnId ? "running" : "idle";
  }

  /** Codex's own fork: a new thread with this one's turns, all or through `lastTurnId`, in `cwd`. */
  async fork(nativeId: string, options: ForkOptions): Promise<DiscoveredSession> {
    let lastTurnId: string | undefined;
    if (options.upTo) {
      if (!supportsNativeMidTurnFork(this.current.version)) {
        throw RpcError.app(
          "not_supported",
          `当前 Codex 版本（${this.current.version}）不支持按指定轮次原生分叉（需 0.143.0 及以上）`,
        );
      }
      const thread = await this.readThread(nativeId, nativeId);
      const turns = thread.turns ?? [];
      const picked = options.upTo;
      const holding = turns.find((turn) => turn.items.some((item) => (item as { id?: unknown }).id === picked.itemId));
      lastTurnId = (holding ?? turns[picked.turn - 1])?.id;
      if (!lastTurnId) throw RpcError.app("not_found", "找不到要分叉的那一轮");
    }
    const forking = (async () => {
      const params = {
        threadId: nativeId,
        lastTurnId: lastTurnId ?? null,
        cwd: options.cwd,
      };
      let result: { thread: CodexThread; model?: string };
      try {
        result = await this.rpc<{ thread: CodexThread; model?: string }>("thread/fork", {
          ...params,
          excludeTurns: true,
        });
      } catch (error) {
        if (!isUnsupportedExcludeTurns(error)) throw error;
        result = await this.rpc<{ thread: CodexThread; model?: string }>("thread/fork", params);
      }
      // (Not `startedHere`: unlike a new thread, a fork has turns to import when it is opened.)
      this.forkedHere.add(result.thread.id);
      this.host?.state(this.id, result.thread.id).set(KEEP_CONTROL, "on");
      this.settings.set(result.thread.id, settingsFrom(result as unknown as Record<string, unknown>));
      return result;
    })();
    this.startsInFlight.add(forking);
    let result: { thread: CodexThread; model?: string };
    try {
      result = await forking;
    } finally {
      this.startsInFlight.delete(forking);
    }
    const discovered = this.discoveredOf(result.thread);
    return { ...discovered, cwd: discovered.cwd || options.cwd, model: discovered.model ?? result.model };
  }

  async createSession(options: { cwd: string; model?: string }): Promise<DiscoveredSession> {
    const installCheck = this.maybeCheckInstallation(false, Math.min(this.installCheckIntervalMs, 10_000));
    if (installCheck) await installCheck;
    const configCheck = this.maybeCheckProviderConfig(options.cwd);
    if (configCheck) await configCheck;
    const starting = this.rpc<{ thread: CodexThread; model?: string }>("thread/start", {
      cwd: options.cwd,
      model: options.model ?? null,
    }).then((result) => {
      this.startedHere.add(result.thread.id);
      this.host?.state(this.id, result.thread.id).set(KEEP_CONTROL, "on");
      this.fresh.add(result.thread.id);
      this.cwds.set(result.thread.id, result.thread.cwd ?? options.cwd);
      this.settings.set(result.thread.id, settingsFrom(result as unknown as Record<string, unknown>));
      this.recordThreadTurns(result.thread.id, result.thread.turns);
      return result;
    });
    this.startsInFlight.add(starting);
    let result: { thread: CodexThread; model?: string };
    try {
      result = await starting;
    } finally {
      this.startsInFlight.delete(starting);
    }
    const discovered = this.discoveredOf(result.thread);
    return { ...discovered, model: discovered.model ?? result.model };
  }

  async attach(nativeId: string): Promise<HistoryItem[]> {
    const configCheck = this.maybeCheckProviderConfig(this.cwds.get(nativeId));
    if (configCheck) await configCheck;
    // Mark first: notifications that race the resume response are buffered by
    // the host rather than dropped.
    this.attached.add(nativeId);
    this.forkedHere.delete(nativeId);
    if (this.startedHere.delete(nativeId)) {
      // thread/start already subscribed us, and a thread without turns has no
      // rollout yet, so thread/resume would fail. Nothing to import either.
      void this.announceConfig(nativeId);
      void this.announceCommands(nativeId);
      void this.announceGoal(nativeId);
      return [];
    }
    let joined: Joined;
    try {
      joined = await this.subscribe(nativeId);
    } catch (error) {
      this.attached.delete(nativeId);
      this.abandonThreadApprovals(nativeId);
      if (error instanceof Error && /session .+ is archived\b/i.test(error.message)) {
        // Archives remain readable; opening history must not unarchive or resume the agent.
        const thread = await this.readThread(nativeId);
        this.host?.sessionSeen(this.id, { ...this.discoveredOf(thread), archived: true, state: "idle", asyncQuestions: [] });
        const history = await this.withSubAgents(nativeId, thread, threadToHistory(thread, this.mcpApps.lookup(nativeId)));
        this.settleLogged(nativeId, history);
        this.host?.update(this.id, nativeId, { sessionUpdate: "ls_status", state: "idle" });
        return history;
      }
      if (error instanceof Error && /no rollout/i.test(error.message)) {
        // Opened in another client but no turn yet, so not on disk. A turn can
        // still be started on it; after that it can be joined.
        throw RpcError.app("not_ready", "这个 Codex 会话还没有消息");
      }
      if (!heldElsewhere(error)) throw error;
      // A Codex process that takes no other clients has it: what it writes can still be read.
      return this.observe(nativeId);
    }
    this.stopObserving(nativeId);
    const history = await this.withSubAgents(nativeId, joined.thread, threadToHistory(joined.thread, this.mcpApps.lookup(nativeId), true), true);
    this.recordThreadTurns(nativeId, joined.thread.turns);
    this.settleLogged(nativeId, history);
    this.goLive(nativeId, joined);
    this.reportHeld(nativeId, false);
    void this.announceConfig(nativeId);
    void this.announceCommands(nativeId);
    void this.announceGoal(nativeId);
    if (this.waiting.has(nativeId)) void this.syncWaiting(nativeId);
    this.considerRelease(nativeId);
    return history;
  }

  /**
   * Subscribes to a thread where it can be driven: this host's app-server, or
   * Codex's background server when the thread is loaded there. What the
   * server sends from then on is held until `goLive`.
   */
  private async subscribe(threadId: string): Promise<Joined> {
    const beforeActivityAt = this.knownActivityAt.get(threadId);
    this.joining.set(threadId, []);
    try {
      // On a running thread, thread/resume rejoins it; otherwise it loads it from disk.
      const { resumed, home, excludedTurns } = await this.resume(threadId);
      let thread = resumed.thread as CodexThread;
      let underWay: Record<string, unknown>[] = [];
      const unsubscribeOnError = async (error: unknown): Promise<never> => {
        await this.rpcFor(threadId, "thread/unsubscribe", { threadId }).catch(() => {});
        throw error;
      };
      if ((thread.turns?.length ?? 0) > 0) {
        // Older Codex that ignored `excludeTurns: true` or has paginated turns disabled.
        if (excludedTurns) this.paginatedTurns.set(home, false);
        const running = thread.turns!.find((turn) => turn.status === "inProgress");
        if (running) {
          // The response numbers a running turn's messages itself (item-1,
          // item-2…): imported like that, they would come a second time under
          // their real ids. Read from disk they have the ids they keep, and
          // only what is finished is there.
          const read = await this.rpcFor<{ thread: CodexThread }>(threadId, "thread/read", { threadId, includeTurns: true }).catch(unsubscribeOnError);
          thread = read.thread;
          underWay = running.items.filter((item) => item.status === "inProgress");
        }
      } else if (this.paginatedTurns.get(home) !== false) {
        try {
          const turns = await this.listTurns(threadId, (method, params) => this.rpcFor(threadId, method, params));
          thread = { ...thread, turns };
          const running = turns.find((turn) => turn.status === "inProgress");
          underWay = running?.items.filter((item) => item.status === "inProgress") ?? [];
        } catch (error) {
          if (!isUnsupportedPaginatedTurns(error)) await unsubscribeOnError(error);
          if (isMissingRpcMethod(error)) this.paginatedTurns.set(home, false);
          if (thread.status?.type === "active") {
            const legacyResumed = await this.rpcFor<{ thread: CodexThread }>(threadId, "thread/resume", { threadId }).catch(unsubscribeOnError);
            const running = legacyResumed.thread.turns?.find((turn) => turn.status === "inProgress");
            underWay = running?.items.filter((item) => item.status === "inProgress") ?? [];
          }
          const read = await this.rpcFor<{ thread: CodexThread }>(threadId, "thread/read", { threadId, includeTurns: true }).catch(unsubscribeOnError);
          thread = read.thread;
        }
      }
      const resumedSettings = settingsFrom(resumed);
      const rolloutContext = !resumedSettings.model && thread.path ? await lastTurnContext(thread.path) : undefined;
      const model = resumedSettings.model ?? thread.model ?? (typeof rolloutContext?.model === "string" ? rolloutContext.model : undefined);
      this.settings.set(threadId, model ? { ...resumedSettings, model } : resumedSettings);
      this.settleOverrides(threadId, thread);
      if (thread.cwd) this.cwds.set(threadId, thread.cwd);
      // Older Codex builds lack `recencyAt` and bump `updatedAt` on `thread/resume` even for idle reads.
      if (
        !(typeof thread.recencyAt === "number" && Number.isFinite(thread.recencyAt) && thread.recencyAt > 0) &&
        !thread.turns?.some((turn) => turn.status === "inProgress")
      ) {
        const lastTurn = thread.turns?.at(-1);
        const lastStamp = lastTurn?.completedAt ?? lastTurn?.startedAt;
        const inferredBefore =
          typeof lastStamp === "number" && Number.isFinite(lastStamp) && lastStamp > 0
            ? (lastStamp < 1e12 ? lastStamp * 1000 : lastStamp)
            : undefined;
        const before = beforeActivityAt ?? inferredBefore;
        const bumped = thread.updatedAt * 1000;
        if (before !== undefined && bumped > before) {
          this.resumeTimestampHold.set(threadId, { before, bumped });
        }
      }
      return { thread, underWay };
    } catch (error) {
      this.joining.delete(threadId);
      throw error;
    }
  }

  /** Reads thread metadata and pages its turns without triggering full-history hydration deprecation. */
  private async readThread(threadId: string, scopeThreadId?: string): Promise<CodexThread> {
    const useShared = Boolean(scopeThreadId && this.inShared.has(scopeThreadId) && this.shared);
    const home: Home = useShared ? "shared" : "own";
    const request = <T>(method: string, params: unknown): Promise<T> =>
      scopeThreadId ? this.rpcFor<T>(scopeThreadId, method, params) : this.rpc<T>(method, params);
    if (this.paginatedTurns.get(home) === false) {
      const { thread } = await request<{ thread: CodexThread }>("thread/read", { threadId, includeTurns: true });
      return thread;
    }
    const { thread } = await request<{ thread: CodexThread }>("thread/read", { threadId, includeTurns: false });
    if ((thread.turns?.length ?? 0) > 0) return thread;
    try {
      const turns = await this.listTurns(threadId, request);
      return { ...thread, turns };
    } catch (error) {
      if (!isUnsupportedPaginatedTurns(error)) throw error;
      if (isMissingRpcMethod(error)) this.paginatedTurns.set(home, false);
      const full = await request<{ thread: CodexThread }>("thread/read", { threadId, includeTurns: true });
      return full.thread;
    }
  }

  /** Pages all turns in chronological order via `thread/turns/list` (and `thread/items/list` if a turn's items aren't full). */
  private async listTurns(
    threadId: string,
    request: <T>(method: string, params: unknown) => Promise<T>,
  ): Promise<CodexTurn[]> {
    const turns: CodexTurn[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await request<{ data?: CodexTurn[]; nextCursor?: string | null }>("thread/turns/list", {
        threadId,
        sortDirection: "asc",
        itemsView: "full",
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      turns.push(...(page.data ?? []));
      cursor = page.nextCursor ?? undefined;
      if (cursor) {
        if (seen.has(cursor)) throw RpcError.app("agent_error", "Codex 返回了重复的分页游标");
        seen.add(cursor);
      }
    } while (cursor);
    for (let index = 0; index < turns.length; index++) {
      const turn = turns[index]!;
      if (!turn.itemsView || turn.itemsView === "full") continue;
      turns[index] = { ...turn, items: await this.listTurnItems(threadId, turn.id, request), itemsView: "full" };
    }
    return turns;
  }

  private async listTurnItems(
    threadId: string,
    turnId: string,
    request: <T>(method: string, params: unknown) => Promise<T>,
  ): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await request<{ data?: { item: Record<string, unknown> }[]; nextCursor?: string | null }>("thread/items/list", {
        threadId,
        turnId,
        sortDirection: "asc",
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      for (const entry of page.data ?? []) items.push(entry.item);
      cursor = page.nextCursor ?? undefined;
      if (cursor) {
        if (seen.has(cursor)) throw RpcError.app("agent_error", "Codex 返回了重复的分页游标");
        seen.add(cursor);
      }
    } while (cursor);
    return items;
  }

  /** thread/resume where the thread can be loaded: here, or in Codex's background server if it is loaded there. */
  private async resume(threadId: string): Promise<{ resumed: Record<string, unknown>; home: Home; excludedTurns: boolean }> {
    const places: Home[] = this.inShared.has(threadId) ? ["shared", "own"] : ["own", "shared"];
    let refused: unknown;
    for (const home of places) {
      if (home === "shared" && !(await this.connectShared())) continue;
      try {
        const server = home === "shared" ? this.shared : this.server;
        if (!server) throw RpcError.app("agent_unavailable", "Codex 没有在运行");
        const wantExclude = this.paginatedTurns.get(home) !== false;
        let excludedTurns = wantExclude;
        let resumed: Record<string, unknown>;
        try {
          resumed = await server.request<Record<string, unknown>>("thread/resume", wantExclude ? { threadId, excludeTurns: true } : { threadId });
        } catch (error) {
          if (!wantExclude || !isUnsupportedExcludeTurns(error)) throw error;
          this.paginatedTurns.set(home, false);
          excludedTurns = false;
          resumed = await server.request<Record<string, unknown>>("thread/resume", { threadId });
        }
        if (home === "shared") this.inShared.add(threadId);
        else this.inShared.delete(threadId);
        return { resumed, home, excludedTurns };
      } catch (error) {
        // Loaded in another process: the other place may be that process. Anything else is the answer.
        if (refused === undefined && !heldElsewhere(error)) throw error;
        refused ??= error;
      }
    }
    throw refused;
  }

  /** Says where the joined thread stands, then lets through what arrived while it was being read. */
  private goLive(threadId: string, { thread, underWay }: Joined, options?: { skipStartForTurnId?: string }): void {
    // Older Hosts didn't store this preference. Only adopt a known LinkShell
    // thread after a successful resume, never just because discovery saw it.
    if (thread.originator === "linkshell" && !this.inShared.has(threadId)) {
      const memory = this.host?.state(this.id, threadId);
      if (memory?.get(KEEP_CONTROL) === undefined) memory?.set(KEEP_CONTROL, "on");
    }
    void this.syncTasks(threadId);
    const state = this.stateOf(threadId);
    const active = thread.turns?.find((turn) => turn.status === "inProgress");
    state.activeTurnId = active?.id;
    state.midTurn = active ? true : undefined;
    state.begun = undefined;
    state.joinedUnderWay = undefined;
    // A turn already running: the session shows as working, and its end has a start to close.
    if (active && active.id !== options?.skipStartForTurnId) {
      this.host?.update(this.id, threadId, { sessionUpdate: "ls_turn", state: "started", turnId: active.id });
    }
    this.host?.update(this.id, threadId, { sessionUpdate: "ls_status", state: threadStateOf(thread.status) });
    this.announceQuestions(threadId, thread, true, true);
    // Exclude in-progress items of an active turn: `threadToHistory` skipped them, so `underWay`
    // must still start them and buffered deltas/completions for them must not be dropped.
    const read = new Set(
      (thread.turns ?? []).flatMap((turn) =>
        turn.items
          .filter((item) => !(item.status === "inProgress" && turnUnderWay(turn, true)))
          .map((item) => item.id),
      ),
    );
    // What the joined turn still runs is what can be left open by its end (see `turn/completed`).
    state.openTools = undefined;
    for (const item of underWay) {
      const start = typeof item.id === "string" && read.has(item.id) ? undefined : toolStart(item, this.mcpApps.lookup(threadId));
      if (start) {
        (state.begun ??= new Set()).add(start.toolCallId);
        if (start.status !== "completed" && start.status !== "failed") (state.openTools ??= new Map()).set(start.toolCallId, String(item.type ?? ""));
        const initialOutput = item.type === "commandExecution" && typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
        (state.joinedUnderWay ??= new Map()).set(start.toolCallId, initialOutput);
        this.rememberTitle(threadId, start.toolCallId, start.title);
        const seeded = this.rememberSpawn(threadId, start);
        this.host?.update(this.id, threadId, seeded);
        if (initialOutput) {
          this.host?.update(this.id, threadId, { sessionUpdate: "tool_call_update", toolCallId: start.toolCallId, appendOutput: initialOutput });
        }
      }
    }
    const held = this.joining.get(threadId) ?? [];
    this.joining.delete(threadId);
    for (const { method, params, from } of held) {
      const record = params as { threadId?: unknown; itemId?: unknown; item?: { id?: unknown }; turn?: { id?: unknown } } | undefined;
      if (typeof record?.threadId === "string" && record.threadId !== threadId) {
        // Sub-agent notification buffered while its parent thread was joining: replay intact.
        this.onNotification(method, params, from);
        continue;
      }
      const itemId = record?.itemId ?? record?.item?.id;
      // Already in what was read: the item, or the start and end of turns it shows.
      if (typeof itemId === "string" && read.has(itemId)) continue;
      if (method === "turn/started" && record?.turn?.id === active?.id) continue;
      // Compare against live `state.activeTurnId` (not stale `active?.id`) so a turn that
      // started and completed while buffered during attach is not dropped.
      if (method === "turn/completed" && record?.turn?.id !== state.activeTurnId) continue;
      this.onNotification(method, params, from);
    }
  }

  // ── a thread held by a Codex that can't be joined ──────────────────

  /** Reads the thread from disk, and keeps reading while a device has it open. */
  private async observe(threadId: string): Promise<HistoryItem[]> {
    const thread = await this.readThread(threadId);
    this.recordThreadTurns(threadId, thread.turns);
    const history = await this.withSubAgents(threadId, thread, threadToHistory(thread, this.mcpApps.lookup(threadId)));
    this.settleLogged(threadId, history);
    this.stopObserving(threadId);
    const timer = setInterval(() => void this.refresh(threadId), this.observeIntervalMs);
    timer.unref?.();
    const last = thread.turns?.at(-1);
    const running = turnUnderWay(last);
    const interrupted = !running && isInterruptedTurn(last);
    // (No stamp yet: the file may have grown since it was read, so the first look reads it again.)
    this.observed.set(threadId, {
      path: thread.path ?? undefined,
      seen: new Set(history.map((item) => item.itemId)),
      running,
      interrupted,
      turnId: running ? last?.id : undefined,
      timer,
      takeUpCheckedAt: Date.now(),
    });
    if (thread.cwd) this.cwds.set(threadId, thread.cwd);
    this.host?.update(this.id, threadId, { sessionUpdate: "ls_status", state: running ? "running" : "idle" });
    this.reportHeld(threadId, true);
    this.announceQuestions(threadId, thread, true);
    await this.readHeldSettings(threadId, thread);
    void this.announceCommands(threadId);
    void this.announceGoal(threadId);
    // What was queued for it before this host last started is still waiting.
    void this.syncWaiting(threadId);
    this.considerRelease(threadId);
    return history;
  }

  /** Reports what the other process has finished since the last look. An item still being written isn't on disk. */
  private async refresh(threadId: string): Promise<void> {
    const watch = this.observed.get(threadId);
    if (!watch || watch.reading) return;
    if (!watch.goalReading && this.goalAvailable.has(threadId) && Date.now() - (watch.goalCheckedAt ?? 0) >= 5000) {
      watch.goalCheckedAt = Date.now();
      watch.goalReading = true;
      // Goal changes live in SQLite and need not change the rollout file.
      void this.goal(threadId, { action: "get" }).catch(() => {}).finally(() => { watch.goalReading = false; });
    }
    if (this.waiting.has(threadId)) void this.syncWaiting(threadId);
    const takeUpIntervalMs = Math.min(Math.max(this.observeIntervalMs * 2, 100), 3_000);
    const maybeProbeTakeUp = (force = false) => {
      if (!this.watching.has(threadId)) return;
      const now = Date.now();
      if (!force && now - (watch.takeUpCheckedAt ?? 0) < takeUpIntervalMs) return;
      watch.takeUpCheckedAt = now;
      void this.takeUp(threadId).catch(() => {});
    };
    const stamp = watch.path ? rolloutStampAt(watch.path) : undefined;
    // A parent waiting for its agents may not write anything while their own
    // rollout files keep growing. Each of those files can invalidate the read.
    const childrenChanged = [...this.children.values()].some((child) =>
      child.threadId === threadId && (!child.path || child.stamp === undefined || rolloutStampAt(child.path) !== child.stamp));
    if (stamp !== undefined && stamp === watch.stamp && !childrenChanged) {
      // Even when the rollout file has not grown, the external app may have released its writer lock.
      maybeProbeTakeUp();
      // Open on a device, letting go is found by joining (above); with no one watching it isn't joined.
      if (!this.watching.has(threadId)) this.checkWriter(threadId, watch);
      return;
    }
    watch.reading = true;
    try {
      const thread = await this.readThread(threadId);
      const history = await this.withSubAgents(threadId, thread, threadToHistory(thread, this.mcpApps.lookup(threadId)));
      // Joined, or let go, while it was being read.
      if (this.observed.get(threadId) !== watch) return;
      this.recordThreadTurns(threadId, thread.turns);
      watch.stamp = stamp;
      watch.path = thread.path ?? undefined;
      await this.readHeldSettings(threadId, thread);
      if (this.observed.get(threadId) !== watch) return;
      for (const item of history) {
        if (watch.seen.has(item.itemId)) continue;
        watch.seen.add(item.itemId);
        this.report(threadId, item);
      }
      const last = thread.turns?.at(-1);
      // (A turn found cut off is read like a joined thread's: without an end, it is over.)
      const cutOff = !!last && last.id === watch.cutOff;
      this.announceQuestions(threadId, thread, false, cutOff);
      const running = turnUnderWay(last, cutOff);
      const interrupted = !running && isInterruptedTurn(last, cutOff);
      const wasInterrupted = watch.interrupted;
      watch.interrupted = interrupted;
      watch.turnId = running ? last?.id : undefined;
      if (running !== watch.running) {
        watch.running = running;
        this.host?.update(this.id, threadId, { sessionUpdate: "ls_status", state: running ? "running" : "idle" });
        if (!running) {
          if (interrupted && !wasInterrupted && this.waiting.has(threadId)) {
            this.host?.notice?.(this.id, threadId, {
              severity: "warning",
              title: "桌面端已中断当前回合",
              description: "Codex 桌面端在中断状态下会暂停自动发送排队消息；请在桌面端继续，或删除排队消息后使用「分叉并继续」。",
            });
          }
          maybeProbeTakeUp(true);
          this.considerRelease(threadId);
        }
      } else if (!running) {
        maybeProbeTakeUp();
      }
    } catch (error) {
      // Gone, or unreadable: opening it again says what is wrong.
      this.host?.log(`[codex] couldn't read ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
      if (this.observed.get(threadId) === watch) {
        this.stopObserving(threadId);
        this.host?.detached(this.id, threadId);
      }
    } finally {
      watch.reading = false;
    }
  }

  /** `joined`: `thread` was read through the server that runs it (see `turnUnderWay`). */
  private announceQuestions(threadId: string, thread: CodexThread, force = false, joined = false): AsyncQuestion[] {
    const turn = thread.turns?.at(-1);
    let questions: AsyncQuestion[] = [];
    // Only a turn that goes on can take an answer.
    if (turnUnderWay(turn, joined)) {
      for (const item of threadToHistory({ ...thread, turns: turn ? [turn] : [] })) {
        for (const update of item.updates) questions = updateAsyncQuestions(questions, update);
      }
    }
    // Always restore on attach, even if this host already imported the history.
    const changed = this.isNews(`questions:${threadId}`, questions);
    if (force || changed) this.host?.update(this.id, threadId, { sessionUpdate: "ls_async_questions", questions });
    return questions;
  }

  /**
   * The model, effort and permissions the other process runs the thread with,
   * from its rollout file: a thread that can only be read has no
   * `thread/resume` response to say so.
   */
  private async readHeldSettings(threadId: string, thread: CodexThread): Promise<void> {
    const path = thread.path ?? undefined;
    const fallbackModel = thread.model ?? undefined;
    // A turn the other process ran since a device chose something ran with its own settings.
    const spent = this.settleOverrides(threadId, thread);
    const context = path ? await lastTurnContext(path) : undefined;
    if (!context && !fallbackModel) {
      if (spent) void this.announceConfig(threadId);
      return;
    }
    // A rollout that can't be read says nothing about the settings: what an earlier read found stands.
    const parsed = context ? settingsFromTurnContext(context) : (this.settings.get(threadId) ?? {});
    const model = parsed.model ?? fallbackModel;
    this.settings.set(threadId, model ? { ...parsed, model } : parsed);
    void this.announceConfig(threadId);
  }

    private report(threadId: string, item: HistoryItem): void {
    item.updates.forEach((update, index) => this.host?.update(this.id, threadId, update, index === item.updates.length - 1 ? item.itemId : undefined));
  }

  /**
   * Ends the calls the session's log still has open that the thread, read again, says ended. An
   * item already logged is skipped on import, so a card an older host (or a dropped connection)
   * left running would otherwise stay so.
   */
  private settleLogged(threadId: string, history: HistoryItem[]): void {
    for (const { update, ts } of settledCalls(history, this.host?.openToolCalls?.(this.id, threadId))) {
      this.host?.update(this.id, threadId, update, undefined, ts);
    }
  }

  /**
   * A thread read from disk that shows a turn under way or an external desktop lock: if no process
   * holds the lock file any more, settle the running turn and clear the stale desktop lock.
   * Looked at every 30 s at most, so the session recovers promptly without being joined while unwatched.
   */
  private checkWriter(threadId: string, watch: Observed): void {
    const staleHeld = !watch.running && this.host?.sessionDriver?.(this.id, threadId) === "desktop";
    if ((!watch.running && !staleHeld) || Date.now() - (watch.writerCheckedAt ?? 0) < 30_000) return;
    watch.writerCheckedAt = Date.now();
    void unheldThreads(this.codexHome(), [threadId], this.options.openFiles).then((unheld) => {
      if (!unheld.has(threadId) || this.observed.get(threadId) !== watch) return;
      if (watch.running) {
        watch.running = false;
        watch.cutOff = watch.turnId;
        watch.turnId = undefined;
        this.host?.update(this.id, threadId, { sessionUpdate: "ls_status", state: "idle" });
        if (this.isNews(`questions:${threadId}`, [])) this.host?.update(this.id, threadId, { sessionUpdate: "ls_async_questions", questions: [] });
      }
      if (!this.watching.has(threadId)) {
        // If queued messages are still waiting and the external app just released its lock,
        // promote the thread here so LinkShell's app-server drains them immediately instead of stranding them.
        if (this.waiting.has(threadId) && !watch.interrupted) {
          void this.takeUp(threadId).catch(() => {});
          return;
        }
        this.stopObserving(threadId);
        this.reportHeld(threadId, false);
        this.host?.detached(this.id, threadId);
        return;
      }
      this.considerRelease(threadId);
    });
  }

  private stopObserving(threadId: string): void {
    const watch = this.observed.get(threadId);
    if (!watch) return;
    clearInterval(watch.timer);
    this.observed.delete(threadId);
  }

  /**
   * Before writing to a thread that could only be read: joins it if whoever
   * had it has let go, with what they wrote since the last look. Still held,
   * it stays as it is.
   */
  private takeUp(threadId: string): Promise<void> {
    const watch = this.observed.get(threadId);
    if (!watch) return Promise.resolve();
    let taking = this.takingUp.get(threadId);
    if (!taking) {
      taking = (async () => {
        this.attached.add(threadId);
        let joined: Joined;
        try {
          joined = await this.subscribe(threadId);
        } catch (error) {
          this.attached.delete(threadId);
          if (heldElsewhere(error)) return;
          throw error;
        }
        this.stopObserving(threadId);
        const history = await this.withSubAgents(threadId, joined.thread, threadToHistory(joined.thread, this.mcpApps.lookup(threadId), true), true);
        for (const item of history) {
          if (!watch.seen.has(item.itemId)) this.report(threadId, item);
        }
        // Read from disk, a turn its holder left without an end looked under way; joined, it is over.
        this.settleLogged(threadId, history);
        this.goLive(threadId, joined);
        this.reportHeld(threadId, false);
        void this.announceConfig(threadId);
        void this.announceCommands(threadId);
        void this.announceGoal(threadId);
        // What still waits in Codex's queue is started by this host's app-server now.
        const wasInterrupted = watch.interrupted;
        void this.syncWaiting(threadId).then(() => {
          if (!wasInterrupted && this.attached.has(threadId) && !this.stateOf(threadId).activeTurnId && (this.waiting.get(threadId)?.length ?? 0) > 0) {
            void this.startHeadQueuedIfIdle(threadId);
          }
        });
      })().finally(() => this.takingUp.delete(threadId));
      this.takingUp.set(threadId, taking);
    }
    return taking;
  }

  /** Prompts our own app-server to start the head queued item right away instead of waiting for its 10s poll. */
  private async startHeadQueuedIfIdle(threadId: string, queuedSubmissionId?: string): Promise<boolean> {
    try {
      await this.rpcFor(threadId, "thread/queue/start", {
        threadId,
        ...(queuedSubmissionId ? { queuedSubmissionId } : {}),
      });
      void this.syncWaiting(threadId);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Hands a user message to an externally locked Codex thread (e.g. ChatGPT / Codex desktop app)
   * via the official `thread/queue/add` RPC backed by shared `$CODEX_HOME/queue_1.sqlite`.
   * Codex's `QueuedItemService::watch_external_messages` picks up queued items automatically
   * (on turn end when running, or within ~10s when idle) unless the thread was manually interrupted.
   */
  private async enqueueExternal(
    nativeId: string,
    watch: Observed,
    input: unknown[],
    clientMessageId: string,
  ): Promise<"started" | "steered" | "queued"> {
    // Re-check turn state from disk when the rollout changed or was previously interrupted
    // so we never trap a message behind an `AgentStatus::Interrupted` pause (nor misblock a resumed thread).
    const currentStamp = watch.path ? rolloutStampAt(watch.path) : undefined;
    if (watch.interrupted || currentStamp === undefined || currentStamp !== watch.stamp) {
      const latest = await this.readThread(nativeId).catch(() => undefined);
      if (this.observed.get(nativeId) !== watch) {
        return this.send(nativeId, input, clientMessageId, false);
      }
      if (latest) {
        const last = latest.turns?.at(-1);
        const cutOff = !!last && last.id === watch.cutOff;
        watch.running = turnUnderWay(last, cutOff);
        watch.interrupted = !watch.running && isInterruptedTurn(last, cutOff);
        watch.turnId = watch.running ? last?.id : undefined;
      }
    }
    if (!watch.running && watch.interrupted) {
      throw RpcError.app("busy", HELD_INTERRUPTED_SEND);
    }
    let added: { queuedSubmission?: { id?: string; clientUserMessageId?: string; input?: Record<string, unknown>[] } } | undefined;
    try {
      added = await this.rpc<{ queuedSubmission?: { id?: string; clientUserMessageId?: string; input?: Record<string, unknown>[] } }>(
        "thread/queue/add",
        { threadId: nativeId, input, clientUserMessageId: clientMessageId },
      );
    } catch (error) {
      this.host?.log(`[codex] couldn't queue a message for ${nativeId}: ${error instanceof Error ? error.message : String(error)}`);
      throw RpcError.app("busy", watch.running ? HELD_RUNNING_SEND : HELD_IDLE_SEND);
    }
    const synced = await this.syncWaiting(nativeId);
    const sub = added?.queuedSubmission;
    if (!synced && typeof sub?.id === "string") {
      const entryInput = (sub.input ?? input) as Record<string, unknown>[];
      const current = this.waiting.get(nativeId) ?? [];
      if (!current.some((entry) => entry.clientMessageId === clientMessageId)) {
        this.setWaiting(nativeId, [
          ...current,
          {
            clientMessageId: sub.clientUserMessageId ?? clientMessageId,
            submissionId: sub.id,
            text: textOf(entryInput),
            images: entryInput.filter((part) => part.type === "image" || part.type === "localImage").length,
            input: entryInput,
          },
        ]);
      }
    }
    return "queued";
  }

  /** What waits in Codex's queue for the thread, as the session's queue on the devices. */
  private async syncWaiting(threadId: string): Promise<boolean> {
    const listed = await this.rpc<{ data: { id: string; clientUserMessageId: string; input: Record<string, unknown>[] }[] }>("thread/queue/list", {
      threadId,
    }).catch(() => undefined);
    if (!listed) return false;
    const previousCount = this.waiting.get(threadId)?.length ?? 0;
    const next = listed.data.map((entry) => ({
      clientMessageId: entry.clientUserMessageId,
      submissionId: entry.id,
      text: textOf(entry.input),
      images: entry.input.filter((part) => part.type === "image" || part.type === "localImage").length,
      input: entry.input,
    }));
    this.setWaiting(threadId, next);
    const watch = this.observed.get(threadId);
    if (watch && next.length < previousCount) {
      // The external desktop app popped a queued item; refresh rollout promptly so the started turn shows right away.
      watch.stamp = undefined;
      if (!watch.reading) void this.refresh(threadId);
    }
    if (watch && next.length === 0 && previousCount > 0 && !watch.running && !this.watching.has(threadId)) {
      this.considerRelease(threadId);
    }
    return true;
  }

  private setWaiting(threadId: string, waiting: Waiting[]): void {
    const before = this.waiting.get(threadId) ?? [];
    if (JSON.stringify(before) === JSON.stringify(waiting)) return;
    if (waiting.length > 0) this.waiting.set(threadId, waiting);
    else this.waiting.delete(threadId);
    this.host?.queue(
      this.id,
      threadId,
      waiting.map(({ clientMessageId, text, images }) => ({ clientMessageId, text, images })),
    );
  }

  unqueue(nativeId: string, clientMessageId: string): boolean {
    const waiting = this.waiting.get(nativeId) ?? [];
    const entry = waiting.find((candidate) => candidate.clientMessageId === clientMessageId);
    if (!entry) return false;
    const remaining = waiting.filter((candidate) => candidate !== entry);
    this.setWaiting(nativeId, remaining);
    // (Already started over there: then it runs, and shows as any message does.)
    void this.rpc("thread/queue/delete", { threadId: nativeId, queuedSubmissionId: entry.submissionId }).catch(() => {});
    if (remaining.length === 0 && !this.watching.has(nativeId)) this.considerRelease(nativeId);
    return true;
  }

  /**
   * Puts what waits in Codex's own queue in the order the user set: Codex
   * starts its queue in order, so that is the order they are sent. Where
   * Codex can't reorder (an older build), its own order is shown again.
   */
  reorderQueue(nativeId: string, clientMessageIds: string[]): void {
    const waiting = this.waiting.get(nativeId);
    if (!waiting || waiting.length < 2) return;
    const ordered = inOrder(waiting, clientMessageIds);
    if (ordered.every((entry, index) => entry === waiting[index])) return;
    this.setWaiting(nativeId, ordered);
    void this.rpc("thread/queue/reorder", { threadId: nativeId, queuedSubmissionIds: ordered.map((entry) => entry.submissionId) }).catch((error: unknown) => {
      this.host?.log(`[codex] couldn't reorder the queue of ${nativeId}: ${error instanceof Error ? error.message : String(error)}`);
      void this.syncWaiting(nativeId);
    });
  }

  /**
   * Delivers a previously queued Codex message immediately once the external
   * writer lock has been released; otherwise refuses cleanly without relying on
   * deprecated private desktop GUI IPC.
   */
  async sendQueuedNow(nativeId: string, clientMessageId?: string): Promise<void> {
    await this.takeUp(nativeId);
    const waiting = this.waiting.get(nativeId) ?? [];
    const entry = clientMessageId ? waiting.find((candidate) => candidate.clientMessageId === clientMessageId) : waiting[0];
    if (!entry) return;
    const watch = this.observed.get(nativeId);
    if (watch) {
      throw RpcError.app("busy", watch.running ? HELD_STEER_SEND : HELD_IDLE_SEND);
    }
    if (!this.stateOf(nativeId).activeTurnId) {
      if (await this.startHeadQueuedIfIdle(nativeId, entry.submissionId)) return;
    }
    this.setWaiting(
      nativeId,
      waiting.filter((candidate) => candidate !== entry),
    );
    const removed = await this.rpcFor<{ deleted?: boolean }>(nativeId, "thread/queue/delete", {
      threadId: nativeId,
      queuedSubmissionId: entry.submissionId,
    }).catch(() => undefined);
    // If Codex already popped and dispatched this item moments earlier, don't double-send it.
    if (removed?.deleted === false) {
      void this.syncWaiting(nativeId);
      return;
    }
    await this.send(nativeId, entry.input, entry.clientMessageId, true);
  }

  /**
   * Re-probes whether an external ChatGPT / Codex desktop app has released its writer lock
   * for this thread and immediately promotes the session back to full control if free.
   */
  async takeover(nativeId: string): Promise<void> {
    if (this.observed.has(nativeId)) {
      await this.takeUp(nativeId);
    } else if (!this.attached.has(nativeId)) {
      await this.attach(nativeId);
    }
    if (this.observed.has(nativeId)) {
      const unheld = await unheldThreads(this.codexHome(), [nativeId], this.options.openFiles);
      if (unheld.has(nativeId)) {
        await this.takeUp(nativeId);
      }
    }
    if (this.observed.has(nativeId)) {
      const watch = this.observed.get(nativeId);
      throw RpcError.app(
        "busy",
        watch?.running
          ? "当前回合仍在电脑上的 ChatGPT / Codex 桌面端运行，写锁尚未释放；请等待结束后关闭或退出桌面端再点「重新检测」，或点击「分叉并继续」。"
          : "此会话仍被电脑上的 ChatGPT / Codex 桌面端进程占用写锁（回合结束后桌面端后台仍可能缓存该会话）。请在该桌面端关闭或退出后点「重新检测」，或点击「分叉并继续」立即发送。",
      );
    }
    this.reportHeld(nativeId, false);
  }

  /** Says, when it becomes so and when it is over, that the session is exclusively locked elsewhere. */
  private reportHeld(threadId: string, held: boolean): void {
    const memory = this.host?.state(this.id, threadId);
    const wasHeld = memory?.get("held") === "1";
    const staleDesktop = !held && !wasHeld && this.host?.sessionDriver?.(this.id, threadId) === "desktop";
    if (wasHeld === held && !staleDesktop) return;
    memory?.set("held", held ? "1" : "");
    // Drive the read-only banner purely via `ls_driver` instead of polluting the transcript with persistent notices.
    this.host?.update(this.id, threadId, { sessionUpdate: "ls_driver", driver: held ? "desktop" : "none" });
  }

  // ── letting go ─────────────────────────────────────────────────────

  /** Whether a device has the session open. */
  watched(nativeId: string, open: boolean): void {
    if (open) {
      this.watching.add(nativeId);
      // The hub can keep a session attached after its last viewer leaves.
      // Reopening it must also refresh the choices sent in ls_config.
      if (this.attached.has(nativeId) || this.observed.has(nativeId)) void this.announceConfig(nativeId);
      // Immediately check whether the external app released its writer lock while nobody was viewing.
      if (this.observed.has(nativeId)) void this.takeUp(nativeId).catch(() => {});
      void this.syncTasks(nativeId);
      this.cancelRelease(nativeId);
    } else {
      this.watching.delete(nativeId);
      this.considerRelease(nativeId);
    }
  }

  private publishTask(threadId: string, task: BackgroundTask): void {
    const { lastSeq: _, ...record } = task;
    this.host?.update(this.id, threadId, { sessionUpdate: "ls_task", task: record });
  }

  private loseTasks(threadId: string): void {
    clearTimeout(this.taskPolls.get(threadId));
    this.taskPolls.delete(threadId);
    this.taskProcesses.delete(threadId);
    this.taskRevisions.set(threadId, (this.taskRevisions.get(threadId) ?? 0) + 1);
    for (const task of this.host?.tasks(this.id, threadId) ?? []) {
      if (task.state === "running") this.publishTask(threadId, { ...task, state: "unknown", endedAt: Date.now(), canStop: false });
    }
  }

  private syncTasks(threadId: string): Promise<void> {
    const pending = this.taskSyncs.get(threadId);
    if (pending) return pending;
    if (!this.attached.has(threadId) || this.observed.has(threadId)) return Promise.resolve();
    const sync = this.readTasks(threadId).catch(() => {}).finally(() => {
      this.taskSyncs.delete(threadId);
      clearTimeout(this.taskPolls.get(threadId));
      this.taskPolls.delete(threadId);
      if (this.attached.has(threadId) && this.watching.has(threadId) && this.host?.tasks(this.id, threadId).some((task) => task.state === "running")) {
        const timer = setTimeout(() => void this.syncTasks(threadId), 5000);
        timer.unref?.();
        this.taskPolls.set(threadId, timer);
      }
    });
    this.taskSyncs.set(threadId, sync);
    return sync;
  }

  private async readTasks(threadId: string): Promise<void> {
    const revision = this.taskRevisions.get(threadId) ?? 0;
    const entries: { itemId: string; processId: string; command: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.rpcFor<{ data: typeof entries; nextCursor?: string | null }>(threadId, "thread/backgroundTerminals/list", { threadId, limit: 100, ...(cursor ? { cursor } : {}) });
      entries.push(...page.data);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    if (!this.attached.has(threadId) || revision !== (this.taskRevisions.get(threadId) ?? 0)) return;
    const previous = new Map((this.host?.tasks(this.id, threadId) ?? []).map((task) => [task.id, task]));
    const processes = new Map<string, string>();
    for (const entry of entries) {
      processes.set(entry.itemId, entry.processId);
      const old = previous.get(entry.itemId);
      if (old?.state === "running") continue;
      this.publishTask(threadId, { id: entry.itemId, kind: "shell", toolCallId: entry.itemId, title: this.toolTitles.get(entry.itemId) ?? entry.command, command: entry.command, state: "running", startedAt: old?.startedAt ?? Date.now(), output: true, canStop: true });
    }
    this.taskProcesses.set(threadId, processes);
    for (const task of previous.values()) {
      if (task.state === "running" && !processes.has(task.id)) this.publishTask(threadId, { ...task, state: "unknown", endedAt: Date.now(), canStop: false });
    }
  }

  async stopTask(nativeId: string, taskId: string): Promise<void> {
    await this.syncTasks(nativeId);
    const processId = this.taskProcesses.get(nativeId)?.get(taskId);
    if (!processId) throw RpcError.app("not_found", "这个后台任务已经不在运行列表里");
    const key = `${nativeId}:${taskId}`;
    this.stoppingTasks.add(key);
    try {
      const result = await this.rpcFor<{ terminated: boolean }>(nativeId, "thread/backgroundTerminals/terminate", { threadId: nativeId, processId });
      if (!result.terminated) throw RpcError.app("busy", "没能停止这个后台任务");
      const task = this.host?.tasks(this.id, nativeId).find((task) => task.id === taskId);
      if (task?.state === "running") this.publishTask(nativeId, { ...task, state: "stopped", endedAt: Date.now(), canStop: false });
    } finally { this.stoppingTasks.delete(key); }
  }

  private cancelRelease(threadId: string): void {
    clearTimeout(this.releases.get(threadId));
    this.releases.delete(threadId);
  }

  private controlPreference(threadId: string): string | undefined {
    if (!this.attached.has(threadId) || this.inShared.has(threadId) || this.observed.has(threadId)) return undefined;
    return this.host?.state(this.id, threadId).get(KEEP_CONTROL);
  }

  private shouldStayLoaded(threadId: string): boolean {
    // "kept" also means a TUI can answer approvals. A phone-owned thread
    // needs the writer lock across disconnects without implying a second client.
    return this.watching.has(threadId) || this.kept.has(threadId) || this.fresh.has(threadId) ||
      this.controlPreference(threadId) === "on";
  }

  /** Borrowed threads become available to other Codex clients once idle and unwatched. */
  private considerRelease(threadId: string): void {
    this.cancelRelease(threadId);
    if (this.shouldStayLoaded(threadId)) return;
    if (!this.attached.has(threadId) && !this.observed.has(threadId)) return;
    const timer = setTimeout(() => {
      this.releases.delete(threadId);
      void this.release(threadId);
    }, this.releaseDelayMs);
    timer.unref?.();
    this.releases.set(threadId, timer);
  }

  private async release(threadId: string): Promise<void> {
    if (this.shouldStayLoaded(threadId)) return;
    const observed = this.observed.get(threadId);
    if (observed) {
      // Keep observing while the desktop turn is active (e.g. waiting on an async question)
      // or while non-interrupted queued messages await desktop pickup.
      if (observed.running || (this.waiting.has(threadId) && !observed.interrupted)) return;
      this.stopObserving(threadId);
      this.host?.detached(this.id, threadId);
      return;
    }
    // Working: its turn's end asks again. So does a sub-agent's (one can outlive the turn that
    // spawned it): let go, its end would never be heard and its card would say running for good.
    const busy = () => !this.attached.has(threadId) || this.stateOf(threadId).activeTurnId !== undefined || this.hasApprovals(threadId) ||
      [...this.children].some(([childId, parent]) => parent.threadId === threadId && this.threads.get(childId)?.activeTurnId !== undefined);
    if (busy()) return;
    // A command the agent left running (a dev server, say) ends when its thread
    // is unloaded: the thread stays, and is looked at again later. So does one
    // in a Codex that can't say what it has running.
    let background: unknown[];
    try {
      background = (await this.rpcFor<{ data: unknown[] }>(threadId, "thread/backgroundTerminals/list", { threadId, limit: 1 })).data;
    } catch {
      return;
    }
    if (background.length > 0) return this.considerRelease(threadId);
    if (busy() || this.shouldStayLoaded(threadId)) return;
    this.host?.detached(this.id, threadId);
    await this.detach(threadId);
  }

  private hasApprovals(threadId: string): boolean {
    for (const pending of this.approvals.values()) if (pending.threadId === threadId) return true;
    return false;
  }

  /**
   * Nests each sub-agent's own history right after the call that spawned it. `joined`: the parent
   * was resumed in the server it is read through, which then runs its sub-agents too.
   */
  private async withSubAgents(threadId: string, thread: CodexThread, history: HistoryItem[], joined = false): Promise<HistoryItem[]> {
    // Restore the last surface across idle turns and history windows.
    outer: for (const turn of [...(thread.turns ?? [])].reverse()) {
      for (const item of [...turn.items].reverse()) {
        const stamp = turn.completedAt ?? turn.startedAt ?? thread.updatedAt;
        const frame = codexPreview(item, stamp < 1e12 ? stamp * 1000 : stamp);
        if (frame) { this.host?.preview?.(this.id, threadId, frame); break outer; }
      }
    }
    const spawns = new Map<string, string[]>();
    for (const turn of thread.turns ?? []) {
      for (const item of turn.items) {
        const ids = spawnedThreads(item);
        const callId = typeof (item as { id?: unknown }).id === "string" ? (item as { id: string }).id : undefined;
        if (!callId || ids.length === 0) continue;
        spawns.set(callId, ids);
        for (const child of ids) {
          this.subThreads.add(child);
          this.children.set(child, { ...this.children.get(child), threadId, toolCallId: callId });
        }
      }
    }
    if (spawns.size === 0) return history;
    const nested = new Map<string, HistoryItem[]>();
    await Promise.all(
      [...spawns].map(async ([callId, ids]) => {
        const parts = await Promise.all(
          ids.map(async (child) => {
            const known = this.children.get(child)!;
            const stamp = known.path ? rolloutStampAt(known.path) : undefined;
            try {
              const childThread = await this.readThread(child, threadId);
              known.path = childThread.path ?? undefined;
              known.stamp = stamp;
              // An end missed while not connected: the child is not working (and keeps no parent joined, see `release`).
              const childState = this.threads.get(child);
              if (childState?.activeTurnId && !turnUnderWay(childThread.turns?.at(-1), joined)) childState.activeTurnId = undefined;
              const spawn = history.find((item) => item.itemId === `tool:${callId}` || item.itemId === callId)?.updates
                .find((update) => update.sessionUpdate === "tool_call" && update.detail?.type === "subagent");
              this.settleSubagent(threadId, callId, childThread, spawn?.sessionUpdate === "tool_call" && spawn.detail?.type === "subagent" ? spawn.detail : undefined, joined);
              return nestHistory(subagentHistory(childThread, this.mcpApps.lookup(child), joined), callId);
            } catch {
              // A just-started child may not have written its rollout yet.
              known.stamp = undefined;
              return [] as HistoryItem[];
            }
          }),
        );
        nested.set(callId, parts.flat());
      }),
    );
    return history.flatMap((item) => {
      const callId = item.itemId.replace(/^tool:/, "");
      const children = nested.get(callId) ?? nested.get(item.itemId);
      return children ? [item, ...children.map((child) => ({ ...child, ts: child.ts ?? item.ts }))] : [item];
    });
  }

  private abandonThreadApprovals(nativeId: string): void {
    for (const [requestId, pending] of this.approvals) {
      if (pending.threadId !== nativeId) continue;
      this.approvals.delete(requestId);
      pending.abandon();
    }
  }

  private clearThreadCaches(nativeId: string): void {
    const toolIds = this.threadTools.get(nativeId);
    if (toolIds) {
      this.threadTools.delete(nativeId);
      for (const id of toolIds) {
        this.toolTitles.delete(id);
        this.spawnDetails.delete(id);
      }
    }
    this.threads.delete(nativeId);
    this.joining.delete(nativeId);
    this.attention.delete(nativeId);
    this.cwds.delete(nativeId);
    this.settings.delete(nativeId);
    this.overrides.delete(nativeId);
    this.goalAvailable.delete(nativeId);
    this.goalRevision.delete(nativeId);
    this.taskRevisions.delete(nativeId);
    this.waiting.delete(nativeId);
    this.knownTurnCounts.delete(nativeId);
    this.countedTurnIds.delete(nativeId);
    this.revertReports.delete(nativeId);
    const suffix = `:${nativeId}`;
    for (const key of this.announced.keys()) {
      if (key.endsWith(suffix)) this.announced.delete(key);
    }
    for (const [childId, parent] of [...this.children.entries()]) {
      if (parent.threadId === nativeId) {
        this.threads.delete(childId);
        this.children.delete(childId);
        this.subThreads.delete(childId);
      }
    }
    if (![...this.attention.values()].some((entry) => (entry.value?.questions.length ?? 0) > 0) && this.attentionTimer) {
      clearInterval(this.attentionTimer);
      this.attentionTimer = undefined;
    }
  }

  async detach(nativeId: string): Promise<void> {
    clearTimeout(this.taskPolls.get(nativeId));
    this.taskPolls.delete(nativeId);
    this.taskProcesses.delete(nativeId);
    this.cancelRelease(nativeId);
    this.stopObserving(nativeId);
    this.abandonThreadApprovals(nativeId);
    this.clearThreadCaches(nativeId);
    if (!this.attached.delete(nativeId)) return;
    await this.rpcFor(nativeId, "thread/unsubscribe", { threadId: nativeId }).catch(() => {});
  }

  async prompt(nativeId: string, content: ContentBlock[], clientMessageId: string, _context?: string, steer = false): Promise<"started" | "steered" | "queued"> {
    this.resumeTimestampHold.delete(nativeId);
    const configCheck = this.maybeCheckProviderConfig(this.cwds.get(nativeId));
    if (configCheck) {
      const reloaded = await configCheck;
      if (reloaded && !this.attached.has(nativeId) && !this.observed.has(nativeId)) {
        await this.attach(nativeId);
      }
    }
    if (this.observed.has(nativeId)) {
      await this.takeUp(nativeId);
      if (this.observed.has(nativeId)) {
        const unheld = await unheldThreads(this.codexHome(), [nativeId], this.options.openFiles);
        if (unheld.has(nativeId)) await this.takeUp(nativeId);
      }
    }
    const command = commandOf(content);
    if (command) {
      const ran = await this.runCommand(nativeId, command, clientMessageId);
      if (ran) return ran;
    }
    return this.send(nativeId, toCodexInput(content), clientMessageId, steer);
  }

  /**
   * `/compact`, `/review`, `/init` and `/<skill>`: what the TUI does for them,
   * through the app-server. Anything else is an ordinary message.
   */
  private async runCommand(
    nativeId: string,
    command: { name: string; args: string; text: string },
    clientMessageId: string,
  ): Promise<"started" | "steered" | "queued" | undefined> {
    const echo = () =>
      this.host?.update(
        this.id,
        nativeId,
        { sessionUpdate: "user_message_chunk", messageId: `local-${clientMessageId}`, content: { type: "text", text: command.text } },
        `command:${clientMessageId}`,
      );
    if (command.name === "goal") {
      const args = command.args;
      const change: GoalChange = !args ? { action: "get" }
        : args === "pause" || args === "resume" || args === "clear" ? { action: args }
        : { action: "set", objective: args.replace(/^edit\s+/, "") };
      if (args === "edit") throw RpcError.app("invalid_params", "请在 /goal edit 后写上新的目标，或打开目标面板编辑");
      const goal = await this.goal(nativeId, change);
      echo();
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_notice", level: "info", title: goal ? `目标：${goal.objective}` : "当前没有目标" });
      return "started";
    }
    if (command.name === "reload-skills") {
      this.skillsRevision++;
      this.skills.delete(this.cwds.get(nativeId) ?? "");
      await this.loadSkills(this.cwds.get(nativeId), true);
      await this.announceCommands(nativeId);
      echo();
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_notice", level: "info", title: "已刷新可用技能" });
      return "started";
    }
    if (["status", "mcp", "apps", "ps", "stop"].includes(command.name)) {
      if (command.args) throw RpcError.app("invalid_params", `/${command.name} 暂不接受参数`);
      const lines: string[] = [];
      if (command.name === "status") {
        const { thread } = await this.rpcFor<{ thread: CodexThread }>(nativeId, "thread/read", { threadId: nativeId, includeTurns: false });
        const current = effective(this.settings.get(nativeId) ?? {}, this.overridesOf(nativeId), await this.loadModels());
        const running = this.observed.get(nativeId)?.running ?? Boolean(this.stateOf(nativeId).activeTurnId);
        lines.push(`目录：${thread.cwd}`, `模型：${current.model ?? "默认"}`, `推理强度：${current.effort ?? "默认"}`, `状态：${running ? "运行中" : "空闲"}`);
      } else if (command.name === "stop") {
        await this.rpcFor(nativeId, "thread/backgroundTerminals/clean", { threadId: nativeId });
        lines.push("已停止当前会话的后台终端");
      } else {
        const method = command.name === "mcp" ? "mcpServerStatus/list" : command.name === "apps" ? "app/list" : "thread/backgroundTerminals/list";
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
          const page = await this.rpcFor<{ data: { name?: string; command?: string; processId?: string; authStatus?: string; isEnabled?: boolean; tools?: Record<string, unknown> }[]; nextCursor?: string | null }>(nativeId, method, { threadId: nativeId, limit: 100, ...(cursor ? { cursor } : {}) });
          for (const entry of page.data) {
            lines.push(command.name === "ps" ? `${entry.processId ?? ""} · ${entry.command ?? "后台终端"}` : command.name === "mcp" ? `${entry.name ?? "MCP"} · ${Object.keys(entry.tools ?? {}).length} 个工具 · ${entry.authStatus ?? ""}` : `${entry.name ?? "应用"} · ${entry.isEnabled ? "已启用" : "未启用"}`);
          }
          cursor = page.nextCursor ?? undefined;
          if (cursor && seen.has(cursor)) throw RpcError.app("invalid_params", "Agent 返回了重复的分页游标，请重试");
          if (cursor) seen.add(cursor);
        } while (cursor);
      }
      echo();
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_notice", level: "info", title: `/${command.name}`, detail: lines.join("\n") || "当前没有记录" });
      return "started";
    }
    if (command.name === "compact" || command.name === "review") {
      // Runs only in the app-server that holds the thread's writer lock.
      if (this.observed.has(nativeId)) throw RpcError.app("busy", HELD_COMMAND);
      if (this.stateOf(nativeId).activeTurnId) {
        throw RpcError.app("busy", command.name === "compact" ? "等这一轮结束后再压缩上下文" : "等这一轮结束后再开始审查");
      }
      if (command.name === "compact") {
        await this.rpcFor(nativeId, "thread/compact/start", { threadId: nativeId });
      } else {
        await this.rpcFor(nativeId, "review/start", {
          threadId: nativeId,
          target: command.args ? { type: "custom", instructions: command.args } : { type: "uncommittedChanges" },
          delivery: "inline",
        });
      }
      echo();
      return "started";
    }
    if (command.name === "init") {
      const text = command.args ? `${INIT_PROMPT}\n\n${command.args}` : INIT_PROMPT;
      return this.send(nativeId, [{ type: "text", text, text_elements: [] }], clientMessageId);
    }
    const skill = (await this.loadSkills(this.cwds.get(nativeId))).find((entry) => entry.name === command.name);
    if (!skill) throw RpcError.app("not_supported", `当前 Codex 未提供 /${command.name}。请从命令面板选择可用命令。`);
    // The way the TUI sends a skill: the skill itself, and `$name` in the text.
    return this.send(
      nativeId,
      [
        { type: "skill", name: skill.name, path: skill.path },
        { type: "text", text: command.args ? `$${skill.name} ${command.args}` : `$${skill.name}`, text_elements: [] },
      ],
      clientMessageId,
    );
  }

  private async send(nativeId: string, input: unknown[], clientMessageId: string, steer = false): Promise<"started" | "steered" | "queued"> {
    if (input.length === 0) throw RpcError.app("invalid_params", "没有可发送的内容");
    const watch = this.observed.get(nativeId);
    const replies = questionReplies(textOf(input as Record<string, unknown>[]));
    if (watch && replies) {
      const thread = await this.readThread(nativeId);
      const questions = this.announceQuestions(nativeId, thread, true);
      if (replies.some(reply => reply.id && !questions.some(q => q.id === reply.id))) {
        throw RpcError.app("question_resolved", "问题已在其他端处理");
      }
      throw RpcError.app("busy", HELD_ANSWER);
    }
    if (watch) {
      if (steer && watch.running) throw RpcError.app("busy", HELD_STEER_SEND);
      return this.enqueueExternal(nativeId, watch, input, clientMessageId);
    }
    const activeTurnId = this.stateOf(nativeId).activeTurnId;
    if (replies && !activeTurnId) throw RpcError.app("question_resolved", "提问的回合已经结束");
    if (activeTurnId) {
      try {
        await this.rpcFor(nativeId, "turn/steer", {
          threadId: nativeId,
          expectedTurnId: activeTurnId,
          clientUserMessageId: clientMessageId,
          input,
        });
        return "steered";
      } catch (error) {
        const turnMoved = this.stateOf(nativeId).activeTurnId !== activeTurnId;
        if (!turnMoved && !isStaleTurnSteerError(error)) throw error;
        if (replies) throw RpcError.app("question_resolved", "提问的回合已经结束");
        // The turn just ended or expectedTurnId became stale; fall through to a fresh turn.
        this.host?.log(`[codex] steer failed, starting a new turn: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (this.providerReloadedThreads.has(nativeId) || (this.providerChangedAt > 0 && (this.reconciledProviderAt.get(nativeId) ?? 0) < this.providerChangedAt)) {
      const reconciledModels = await this.reconcileProviderModel(nativeId);
      if (!this.stopped) this.publishConfig(nativeId, reconciledModels);
    }
    const overrides = this.overridesOf(nativeId);
    const base = this.settings.get(nativeId) ?? {};
    // Plan mode is said again on each turn while the thread is in it (as this host always did): a
    // mode set on a turn is not documented to stay.
    const sent = overrides.plan === undefined && base.plan ? { ...overrides, plan: true } : overrides;
    const current = sent.plan === undefined ? {} : effective(base, overrides, await this.loadModels());
    const params = turnOverrides(sent, current);
    const started = await this.rpcFor<{ turn?: { id?: unknown } } | undefined>(nativeId, "turn/start", {
      threadId: nativeId,
      clientUserMessageId: clientMessageId,
      input,
      ...params,
    });
    const turnId = typeof started?.turn?.id === "string" ? started.turn.id : undefined;
    if (overrides.permissions === "full-access" && turnId) this.markFullAccess(turnId);
    // Asked for plan mode in so many words (the turn itself doesn't say which mode it runs in).
    if (turnId && (params.collaborationMode as { mode?: unknown } | undefined)?.mode === "plan") this.planTurns.add(turnId);
    this.spendOverrides(nativeId, overrides);
    return "started";
  }

  async goal(nativeId: string, change: GoalChange): Promise<SessionGoal | null> {
    if (this.observed.has(nativeId) && change.action !== "get") {
      await this.takeUp(nativeId);
      if (this.observed.has(nativeId)) throw RpcError.app("busy", HELD_COMMAND);
    }
    const method = change.action === "get" ? "thread/goal/get" : change.action === "clear" ? "thread/goal/clear" : "thread/goal/set";
    let status: SessionGoal["status"] = "active";
    if (change.action === "set") {
      const current = await this.rpcFor<{ goal: SessionGoal | null }>(nativeId, "thread/goal/get", { threadId: nativeId });
      // Editing a paused goal must not silently restart work. This matches the
      // native editor; finished or exhausted goals start afresh when edited.
      if (current.goal && ["paused", "blocked", "usageLimited"].includes(current.goal.status)) status = current.goal.status;
    }
    const params = change.action === "set"
      ? { threadId: nativeId, objective: change.objective, status, ...(change.tokenBudget === undefined ? {} : { tokenBudget: change.tokenBudget }) }
      : { threadId: nativeId, ...(change.action === "pause" ? { status: "paused" } : change.action === "resume" ? { status: "active" } : {}) };
    const revision = this.goalRevision.get(nativeId) ?? 0;
    const result = await this.rpcFor<{ goal?: unknown }>(nativeId, method, params);
    const goal = change.action === "clear" || result.goal == null ? null : sessionGoalSchema.parse(result.goal);
    this.goalAvailable.add(nativeId);
    // A live update can overtake a snapshot request. Never overwrite it with
    // the older response (especially a null read from just before /goal set).
    if ((this.goalRevision.get(nativeId) ?? 0) === revision && this.isNews(`goal:${nativeId}`, goal)) this.host?.update(this.id, nativeId, { sessionUpdate: "ls_goal", goal });
    return goal;
  }

  private async announceGoal(nativeId: string): Promise<void> {
    try {
      await this.goal(nativeId, { action: "get" });
      await this.announceCommands(nativeId);
    } catch (error) {
      // Older Codex builds do not implement Goals; ordinary sessions still work.
      this.host?.log(`[codex] goal unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Codex freezes a turn's sandbox: a permission change continues the same thread in a new turn. */
  async setConfig(nativeId: string, optionId: string, value: string): Promise<void> {
    if (optionId === KEEP_CONTROL) {
      if (value !== "on" && value !== "off") throw RpcError.app("invalid_params", "无效的会话控制权设置");
      if (!this.controlPreference(nativeId) || this.kept.has(nativeId)) {
        throw RpcError.app("not_supported", "仅可为 LinkShell 独立控制的会话修改此设置");
      }
      this.host?.state(this.id, nativeId).set(KEEP_CONTROL, value);
      this.considerRelease(nativeId);
      this.publishConfig(nativeId, this.lastModels);
      return;
    }
    const models = await this.loadModels();
    const base = this.settings.get(nativeId) ?? {};
    const current = effective(base, this.overridesOf(nativeId), models);
    const next: CodexOverrides = { ...this.overridesOf(nativeId), chosenAt: Date.now() };
    if (optionId === "model") {
      if (!models.some((m) => m.model === value) && value !== current.model) {
        throw RpcError.app("invalid_params", `未知模型：${value}`);
      }
      next.model = value;
      // Keep the effort and service tier only if the new model supports them.
      const info = models.find((m) => m.model === value || m.id === value);
      const supported = info?.supportedReasoningEfforts?.map((e) => e.reasoningEffort) ?? [];
      if (next.effort && !supported.includes(next.effort)) delete next.effort;
      const supportedTiers = serviceTiersOf(info).map((tier) => tier.value);
      if (next.serviceTier && (supportedTiers.length === 0 || !supportedTiers.includes(next.serviceTier))) {
        delete next.serviceTier;
      }
    } else if (optionId === "effort") {
      if (current.info?.supportedReasoningEfforts && !current.info.supportedReasoningEfforts.some((e) => e.reasoningEffort === value)) {
        throw RpcError.app("invalid_params", `不支持的思考强度：${value}`);
      }
      next.effort = value;
    } else if (optionId === "service_tier") {
      const tiers = serviceTiersOf(current.info);
      if (tiers.length === 0 || !tiers.some((tier) => tier.value === value)) {
        throw RpcError.app("invalid_params", `不支持的服务档位：${value}`);
      }
      next.serviceTier = value;
    } else if (optionId === "permissions") {
      const option = configOptions(base, this.overridesOf(nativeId), models).find((entry) => entry.id === "permissions");
      if (!option?.values.some((entry) => entry.value === value)) throw RpcError.app("invalid_params", `未知的权限模式：${value}`);
      if (value === "custom") delete next.permissions;
      else next.permissions = value;
    } else if (optionId === "plan") {
      next.plan = value === "on";
    } else {
      throw RpcError.app("not_supported", `Codex 没有设置项 ${optionId}`);
    }
    if (this.observed.has(nativeId)) await this.takeUp(nativeId).catch(() => {});
    const running = this.stateOf(nativeId).activeTurnId ?? this.observed.get(nativeId)?.turnId;
    if (optionId === "permissions" && running && value !== (current.permissions ?? "custom")) {
      if (this.observed.has(nativeId)) {
        throw RpcError.app("not_supported", "这一轮正在电脑的 ChatGPT / Codex 桌面端运行，无法从外部切换权限；请在那边修改，或解锁/分叉后再切换。");
      }
      await this.continueWithPermissions(nativeId, running, next, base, models);
      return;
    }
    this.setOverrides(nativeId, next);
    await this.announceConfig(nativeId);
  }

  private async continueWithPermissions(nativeId: string, turnId: string, next: CodexOverrides, base: CodexSettings, models: CodexModel[]): Promise<void> {
    const resume = { cancelled: false, seenTurns: new Set<string>(), finishedTurns: new Map<string, string>() };
    this.permissionResumes.set(nativeId, resume);
    // Revoking full access also revokes host-side approvals immediately, while
    // Codex is still stopping the old turn and may emit its last tool requests.
    this.fullAccessTurns.delete(turnId);
    this.host?.update(this.id, nativeId, {
      sessionUpdate: "ls_notice", level: "info", title: "正在切换权限",
      detail: "保留会话历史，当前任务将在新权限下继续；未处理的审批会撤销。",
    });
    let stopped = false;
    let startRequested = false;
    try {
      await this.interruptTurn(nativeId, turnId);
      const deadline = Date.now() + 12_000;
      while (this.stateOf(nativeId).activeTurnId === turnId) {
        if (!this.attached.has(nativeId) || Date.now() >= deadline) {
          throw RpcError.app("busy", "尚未确认当前运行已停止，权限未更改；请稍后重试。");
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      stopped = true;
      if (resume.cancelled) throw RpcError.app("busy", "已停止，权限切换和自动继续已取消。");
      if (this.stateOf(nativeId).activeTurnId || !this.attached.has(nativeId)) {
        throw RpcError.app("busy", "会话状态已经变化，未自动继续；请确认当前状态后重试。");
      }
      // Finishing on its own (or failing) while the click was in flight is not
      // authorization to start another task. Only our interrupted work is resumed.
      if (resume.finishedTurns.get(turnId) !== "interrupted") {
        this.setOverrides(nativeId, next);
        await this.announceConfig(nativeId);
        this.host?.update(this.id, nativeId, { sessionUpdate: "ls_notice", level: "info", title: "权限已更新", detail: "本轮已经结束，未自动重启；新权限用于下一条消息。" });
        return;
      }
      // Do not replay the original prompt: completed tools and user answers remain in this thread.
      // Pass the complete chosen policy on this turn, then commit the UI value only after acceptance.
      const current = effective(base, next, models);
      const policy = next.permissions ? {} : { approvalPolicy: base.approvalPolicy, sandboxPolicy: base.sandbox };
      startRequested = true;
      const started = await this.rpcFor<{ turn?: { id?: unknown } }>(nativeId, "turn/start", {
        threadId: nativeId,
        clientUserMessageId: `permissions-${randomUUID()}`,
        input: [{ type: "text", text: "权限设置已更改。请基于本会话已有上下文继续刚才尚未完成的任务，不要重复已完成的操作；如果仍需要用户回答问题，请重新询问。", text_elements: [] }],
        ...turnOverrides(next, current),
        ...policy,
      });
      this.setOverrides(nativeId, next);
      this.spendOverrides(nativeId, next);
      if (next.plan && current.model && typeof started.turn?.id === "string") this.planTurns.add(started.turn.id);
      if (next.permissions === "full-access" && typeof started.turn?.id === "string") {
        this.markFullAccess(started.turn.id);
        this.approvePending(nativeId);
      }
      // The response can beat turn/started. Keep the hub's queue gated until its
      // own state has seen the new turn (possibly already completed).
      const startedDeadline = Date.now() + 12_000;
      while (typeof started.turn?.id === "string" && !resume.seenTurns.has(started.turn.id)) {
        if (resume.cancelled) {
          // A response can arrive before turn/started; this accepted id is enough
          // to stop it even while the notification-based state is still empty.
          await this.rpcFor(nativeId, "turn/interrupt", { threadId: nativeId, turnId: started.turn.id });
          throw RpcError.app("busy", "已停止，新权限已保存，自动继续已取消。");
        }
        if (!this.attached.has(nativeId) || Date.now() >= startedDeadline) {
          throw RpcError.app("busy", "新权限已提交，但尚未确认继续运行的状态，请核对会话状态后再操作。");
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await this.announceConfig(nativeId);
      if (resume.cancelled) {
        await this.interruptTurn(nativeId);
        throw RpcError.app("busy", "已停止，新权限已保存，自动继续已取消。");
      }
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_notice", level: "info", title: "权限已切换，继续当前任务" });
    } catch (error) {
      this.host?.update(this.id, nativeId, {
        sessionUpdate: "ls_notice", level: "warning", title: "权限切换未完成",
        detail: `${error instanceof Error ? error.message : String(error)}${startRequested ? " 继续请求可能已送达，请核对会话状态；不会自动重试。" : stopped && !resume.cancelled ? " 会话历史已保留，可以手动继续。" : ""}`,
      });
      throw error;
    } finally {
      if (this.permissionResumes.get(nativeId) === resume) this.permissionResumes.delete(nativeId);
    }
  }

  private overridesOf(threadId: string): CodexOverrides {
    let overrides = this.overrides.get(threadId);
    if (!overrides) {
      try {
        overrides = JSON.parse(this.host?.state(this.id, threadId).get("overrides") ?? "{}") as CodexOverrides;
      } catch {
        overrides = {};
      }
      this.overrides.set(threadId, overrides);
    }
    return overrides;
  }

  private setOverrides(threadId: string, next: CodexOverrides): void {
    this.overrides.set(threadId, next);
    this.host?.state(this.id, threadId).set("overrides", JSON.stringify(next));
  }

  /**
   * A turn started with `overrides`: they are the thread's settings now, not a choice still to
   * send. Kept as a choice they would hide (and, sent again, undo) a change made in another client
   * later. (Unless chosen again while the turn was being started.)
   */
  private spendOverrides(threadId: string, overrides: CodexOverrides): void {
    if (this.overridesOf(threadId) !== overrides) return;
    this.settings.set(threadId, applyOverrides(this.settings.get(threadId) ?? {}, overrides));
    if (Object.keys(overrides).length > 0) this.setOverrides(threadId, {});
  }

  /** Drops a choice a turn started since has spent (see `pendingOverrides`). */
  private settleOverrides(threadId: string, thread: CodexThread): boolean {
    const overrides = this.overridesOf(threadId);
    if (Object.keys(overrides).length === 0) return false;
    const pending = pendingOverrides(overrides, thread.turns?.at(-1)?.startedAt);
    if (pending === overrides) return false;
    this.setOverrides(threadId, pending);
    return true;
  }

  /**
   * With full access chosen, what Codex still asks in the thread (the turn
   * under way started with the old approvals) is approved here, as it would
   * not have been asked from the next turn on. Questions still go to the user.
   */
  private autoApproval(method: string, request: ApprovalRequest, turnId: string | undefined): string | undefined {
    // Only such turns: a turn someone else started keeps the approvals it was started with.
    if (!APPROVAL_METHODS.has(method) || !turnId || !this.fullAccessTurns.has(turnId)) return undefined;
    if (this.overridesOf(request.threadId).permissions !== "full-access") return undefined;
    const options = request.update.options;
    // A later switch back to a restricted mode must not inherit session-wide grants.
    return (options.find((option) => option.kind === "allow_once") ?? options.find((option) => option.kind === "allow_always"))?.optionId;
  }

  // ── side conversations (/side) ────────────────────────────────────

  /**
   * Codex's `/side`: an ephemeral fork of the thread (never written to disk),
   * read-only, told where the inherited history ends. Each question is a turn
   * in it; what it writes goes to `out`, not into the session.
   */
  async sideAsk(nativeId: string, request: SideRequest, out: SideOutput, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const key = `${nativeId}\n${request.sideId}`;
    const side = this.sides.get(key) ?? (await this.openSide(key, nativeId));
    if (signal.aborted) return;
    const done = new Promise<void>((resolve, reject) => {
      side.out = out;
      side.finish = (error) => (error ? reject(error) : resolve());
    });
    const stop = () => {
      side.finish?.();
      if (side.turnId) void this.rpcFor(side.threadId, "turn/interrupt", { threadId: side.threadId, turnId: side.turnId }).catch(() => {});
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      const started = await this.rpcFor<{ turn?: { id?: unknown } } | undefined>(side.threadId, "turn/start", {
        threadId: side.threadId,
        input: toCodexInput([{ type: "text", text: request.question }]),
      });
      if (typeof started?.turn?.id === "string") side.turnId = started.turn.id;
      if (signal.aborted) stop();
      await done;
    } catch (error) {
      // The fork may be gone (Codex restarted it away): the next question opens a new one.
      if (!side.turnId) {
        this.sides.delete(side.key);
        this.sideThreads.delete(side.threadId);
      }
      throw error;
    } finally {
      signal.removeEventListener("abort", stop);
      side.out = undefined;
      side.finish = undefined;
      side.turnId = undefined;
      side.messageId = undefined;
    }
  }

  async sideClose(nativeId: string, sideId: string): Promise<void> {
    const side = this.sides.get(`${nativeId}\n${sideId}`);
    if (!side) return;
    this.sides.delete(side.key);
    this.sideThreads.delete(side.threadId);
    side.finish?.();
    // Nobody subscribed, an ephemeral thread is unloaded: nothing of it is left.
    await this.rpcFor(side.threadId, "thread/unsubscribe", { threadId: side.threadId }).catch(() => {});
    this.inShared.delete(side.threadId);
    this.threads.delete(side.threadId);
  }

  private async openSide(key: string, parent: string): Promise<SideThread> {
    let forked: { thread?: { id?: unknown } };
    try {
      forked = await this.rpcFor(parent, "thread/fork", {
        threadId: parent,
        ephemeral: true,
        excludeTurns: true,
        approvalPolicy: "never",
        sandbox: "read-only",
        developerInstructions: SIDE_INSTRUCTIONS,
      });
    } catch (error) {
      if (error instanceof Error && /at least one turn|no rollout/i.test(error.message)) throw RpcError.app("not_ready", "这个 Codex 会话还没有任何消息：先发一条再问");
      throw error;
    }
    const threadId = typeof forked.thread?.id === "string" ? forked.thread.id : undefined;
    if (!threadId) throw RpcError.app("agent_error", "Codex 没有开出旁支对话");
    const side: SideThread = { key, threadId };
    this.sides.set(key, side);
    this.sideThreads.set(threadId, side);
    // The fork lives where its parent is loaded.
    if (this.inShared.has(parent)) this.inShared.add(threadId);
    await this.rpcFor(threadId, "thread/inject_items", {
      threadId,
      items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: SIDE_BOUNDARY }] }],
    }).catch((error: unknown) => this.host?.log(`[codex] side boundary not injected: ${error instanceof Error ? error.message : String(error)}`));
    return side;
  }

  /** Their server went away, and an ephemeral thread with it: the next question opens a new one. */
  private loseSides(from: Home): void {
    for (const side of [...this.sides.values()]) {
      if (this.inShared.has(side.threadId) !== (from === "shared")) continue;
      this.sides.delete(side.key);
      this.sideThreads.delete(side.threadId);
      this.inShared.delete(side.threadId);
      side.finish?.(new Error("Codex 重启了，这个回答没有完成：再问一次即可，之前的旁支内容 Codex 已不记得"));
    }
  }

  private sideUpdate(side: SideThread, update: SessionUpdate): void {
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      if (side.messageId && side.messageId !== update.messageId) side.out?.text("\n\n");
      side.messageId = update.messageId;
      side.out?.text(update.content.text);
    }
    else if (update.sessionUpdate === "tool_call") side.out?.activity(update.title);
    else if (update.sessionUpdate === "ls_error") side.finish?.(new Error(update.message));
    else if (update.sessionUpdate === "ls_turn" && update.state === "ended" && (!side.turnId || !update.turnId || update.turnId === side.turnId)) side.finish?.();
  }

  private markFullAccess(turnId: string): void {
    this.fullAccessTurns.add(turnId);
    if (this.fullAccessTurns.size > 200) this.fullAccessTurns.delete(this.fullAccessTurns.values().next().value!);
  }

  private approvePending(threadId: string): void {
    for (const [requestId, pending] of this.approvals) {
      if (pending.threadId !== threadId) continue;
      const optionId = this.autoApproval(pending.method, pending.request, pending.turnId);
      if (!optionId) continue;
      this.approvals.delete(requestId);
      pending.answer(pending.request.respond(optionId));
      this.host?.update(this.id, threadId, { sessionUpdate: "ls_permission_resolved", requestId, optionId });
    }
  }

  /** Refresh when a client opens the picker; a long-running host must pick up models added since its first session. */
  async listModels(cwd?: string, model?: string, refresh?: boolean): Promise<import("@linkshell/wire").MethodResult<"agents.models">> {
    const installCheck = this.maybeCheckInstallation(false, Math.min(this.installCheckIntervalMs, 10_000));
    if (installCheck) await installCheck;
    const configCheck = this.maybeCheckProviderConfig(cwd);
    if (configCheck) await configCheck;
    const [models, configured, quotas] = await Promise.all([
      this.loadModels(true, true),
      this.configuredSettings(cwd),
      this.readRateLimitQuotas(Boolean(refresh)),
    ]);
    const listed = newThreadModels(models, configured.model);
    const selected = model && listed.models.some((entry) => entry.value === model) ? model : undefined;
    const configEpoch =
      listed.models.length > 0 ? configEpochHash(codexConfigFingerprint(this.runtimeEnv(), cwd)) : undefined;
    return {
      ...listed,
      config: configOptions(configured, selected ? { model: selected } : {}, models).filter(
        (option) => option.category === "mode" || option.category === "effort" || option.category === "model_config",
      ),
      ...(quotas.length > 0 ? { quotas } : {}),
      ...(configEpoch ? { configEpoch } : {}),
    };
  }

  private rateLimitQuotasCache?: { at: number; quotas: import("@linkshell/wire").ModelQuotaGroup[] };

  private async readRateLimitQuotas(forceRefresh: boolean): Promise<import("@linkshell/wire").ModelQuotaGroup[]> {
    const now = Date.now();
    if (!forceRefresh && this.rateLimitQuotasCache && now - this.rateLimitQuotasCache.at < 30_000) {
      return this.rateLimitQuotasCache.quotas;
    }
    try {
      const result = await this.rpc<{
        rateLimits?: {
          primary?: { usedPercent?: number; windowDurationMins?: number; resetsAt?: number | string };
          secondary?: { usedPercent?: number; windowDurationMins?: number; resetsAt?: number | string };
        };
      }>("account/rateLimits/read", {});
      const windows: import("@linkshell/wire").ModelQuotaWindow[] = [];
      const addWindow = (
        bucket: { usedPercent?: number; windowDurationMins?: number; resetsAt?: number | string } | undefined,
        fallbackLabel: string,
      ) => {
        if (!bucket || typeof bucket.usedPercent !== "number" || !Number.isFinite(bucket.usedPercent)) return;
        const remainingFraction = Math.min(1, Math.max(0, 1 - bucket.usedPercent / 100));
        const mins = bucket.windowDurationMins;
        const label =
          typeof mins === "number" && mins > 0
            ? mins >= 60 * 24 * 6
              ? "Weekly limit"
              : mins >= 60
                ? `${Math.round(mins / 60)}h limit`
                : `${mins}m limit`
            : fallbackLabel;
        const rawReset = bucket.resetsAt;
        const resetAt =
          typeof rawReset === "number" && Number.isFinite(rawReset)
            ? rawReset < 1e12
              ? rawReset * 1000
              : rawReset
            : typeof rawReset === "string" && rawReset.trim()
              ? rawReset.trim()
              : undefined;
        windows.push({ label, remainingFraction, ...(resetAt !== undefined ? { resetAt } : {}) });
      };
      addWindow(result.rateLimits?.secondary, "Weekly limit");
      addWindow(result.rateLimits?.primary, "5h limit");
      const quotas = windows.length > 0 ? [{ label: "Codex", windows }] : [];
      this.rateLimitQuotasCache = { at: Date.now(), quotas };
      return quotas;
    } catch {
      return this.rateLimitQuotasCache?.quotas ?? [];
    }
  }

  /** The model config.toml (with the project's own layers, for `cwd`) gives a new thread; undefined: Codex's default. */
  private async configuredSettings(cwd: string | undefined): Promise<CodexSettings> {
    try {
      const result = await this.rpc<{ config?: Record<string, unknown> }>("config/read", { includeLayers: false, ...(cwd ? { cwd } : {}) });
      return settingsFromConfig(result.config ?? {});
    } catch (error) {
      // Older app-servers have no config/read: the list's default is the best guess.
      this.host?.log(`[codex] config/read failed: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  }

  private loadModels(strict = false, refresh = false): Promise<CodexModel[]> {
    // Concurrent pickers share the same request. Internal configuration updates can
    // reuse its result, while the next explicit listing reads the agent again.
    if (this.modelsLoadedAt !== undefined && (refresh || Date.now() - this.modelsLoadedAt >= 60_000)) this.models = undefined;
    if (!this.models) {
      this.modelsLoadedAt = undefined;
      const loading: Promise<CodexModel[]> = (async () => {
        const models: CodexModel[] = [];
        const cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const result = await this.rpc<{ data: CodexModel[]; nextCursor?: string | null }>("model/list", { includeHidden: false, ...(cursor ? { cursor } : {}) });
          models.push(...result.data);
          cursor = result.nextCursor ?? undefined;
          if (cursor && cursors.has(cursor)) throw new Error("Codex 返回了重复的模型分页，请重试");
          if (cursor) cursors.add(cursor);
        } while (cursor);
        return models;
      })()
        .then((models) => {
          if (this.models === loading) {
            this.modelsLoadedAt = Date.now();
            this.lastModels = models;
            // An existing composer reads ls_config, not agents.models. Reconcile stale
            // pre-switch model overrides before publishing so the picker never flashes an old model.
            for (const nativeId of this.watching) {
              if (!this.attached.has(nativeId) && !this.observed.has(nativeId)) continue;
              if (
                this.providerReloadedThreads.has(nativeId) ||
                (this.providerChangedAt > 0 && (this.reconciledProviderAt.get(nativeId) ?? 0) < this.providerChangedAt)
              ) {
                void this.reconcileProviderModel(nativeId, models).then((freshModels) => {
                  if (!this.stopped) this.publishConfig(nativeId, freshModels);
                });
              } else {
                this.publishConfig(nativeId, models);
              }
            }
          }
          return models;
        })
        .catch((error: unknown) => {
          if (this.models === loading) this.models = undefined;
          this.host?.log(`[codex] model/list failed: ${error instanceof Error ? error.message : String(error)}`);
          if (error instanceof RpcError && error.code === RPC_METHOD_NOT_FOUND) return [];
          throw error;
        });
      this.models = loading;
    }
    return strict ? this.models : this.models.catch(() => this.lastModels);
  }

  private async reconcileProviderModel(nativeId: string, preloadedModels?: CodexModel[]): Promise<CodexModel[]> {
    const models = preloadedModels ?? (await this.loadModels());
    if (this.stopped) return models;
    const overrides = this.overridesOf(nativeId);
    const explicitReload = this.providerReloadedThreads.delete(nativeId);
    const staleAfterSwitch =
      this.providerChangedAt > 0 &&
      (this.reconciledProviderAt.get(nativeId) ?? 0) < this.providerChangedAt &&
      (overrides.chosenAt ?? 0) < this.providerChangedAt;
    if (!explicitReload && !staleAfterSwitch) return models;
    this.reconciledProviderAt.set(nativeId, Math.max(this.providerChangedAt, Date.now()));

    const base = this.settings.get(nativeId) ?? {};
    const currentModel = overrides.model ?? base.model;
    const findModel = (id: string | undefined) => (id ? models.find((m) => m.model === id || m.id === id) : undefined);
    const configured = await this.configuredSettings(this.cwds.get(nativeId));
    const configuredEntry = findModel(configured.model);
    const currentValid = models.length === 0 ? true : Boolean(findModel(currentModel));
    let nextModel: string | undefined;
    if (configured.model && configured.model !== currentModel) {
      // Switching providers in config.toml (including custom third-party relays whose model ID
      // is not in Codex's bundled catalog) must move idle threads to the new configured model.
      nextModel = configuredEntry?.model ?? configured.model;
    } else if (currentModel && !currentValid && models.length > 0) {
      nextModel = configuredEntry?.model ?? models.find((m) => m.isDefault)?.model ?? models[0]?.model;
    }
    if (!nextModel) return models;

    const nextEntry = findModel(nextModel);
    const nextOverrides: CodexOverrides = { ...overrides, model: nextModel, chosenAt: Date.now() };
    if (
      nextOverrides.effort &&
      nextEntry?.supportedReasoningEfforts &&
      !nextEntry.supportedReasoningEfforts.some((e) => e.reasoningEffort === nextOverrides.effort)
    ) {
      delete nextOverrides.effort;
    }
    this.settings.set(nativeId, { ...base, model: nextModel });
    this.overrides.set(nativeId, nextOverrides);
    this.host?.state(this.id, nativeId).set("overrides", JSON.stringify(nextOverrides));
    return models;
  }

  private async announceConfig(nativeId: string): Promise<void> {
    // Permissions and Plan still come from this session when the catalogue
    // is unavailable; keep its last model choices while publishing new settings.
    const models = await this.reconcileProviderModel(nativeId);
    if (this.stopped) return;
    this.publishConfig(nativeId, models);
  }

  private clearModels(): void {
    this.models = undefined;
    this.modelsLoadedAt = undefined;
    this.lastModels = [];
  }

  private publishConfig(nativeId: string, models: CodexModel[]): void {
    const options = configOptions(this.settings.get(nativeId) ?? {}, this.overridesOf(nativeId), models);
    const current = this.controlPreference(nativeId);
    if (current && !this.kept.has(nativeId)) {
      options.push({
        id: KEEP_CONTROL, name: "Keep control when idle", type: "boolean", category: "other", current,
        description: "Turn off to let desktop Codex open this session after you leave and work finishes.",
        values: [{ value: "on", name: "On" }, { value: "off", name: "Off" }],
      });
    }
    if (options.length > 0 && this.isNews(`config:${nativeId}`, options)) this.host?.update(this.id, nativeId, { sessionUpdate: "ls_config", options });
  }

  private isNews(key: string, value: unknown): boolean {
    const text = JSON.stringify(value);
    if (this.announced.get(key) === text) return false;
    this.announced.set(key, text);
    return true;
  }

  private loadSkills(cwd: string | undefined, forceReload = false): Promise<CodexSkill[]> {
    const key = cwd ?? "";
    let loading = this.skills.get(key);
    if (!loading) {
      loading = this.rpc<{ data: { skills?: CodexSkill[] }[] }>("skills/list", { ...(cwd ? { cwds: [cwd] } : {}), ...(forceReload ? { forceReload } : {}) })
        .then((result) => result.data.flatMap((entry) => entry.skills ?? []).filter((skill) => skill.enabled !== false && skill.name && skill.path))
        .catch((error: unknown) => {
          if (this.skills.get(key) === loading) this.skills.delete(key);
          this.host?.log(`[codex] skills/list failed: ${error instanceof Error ? error.message : String(error)}`);
          if (forceReload) throw error;
          return [];
        });
      this.skills.set(key, loading);
    }
    return loading;
  }

  /** What `/` offers on a device: the commands above, then the skills this project can use. */
  private async announceCommands(nativeId: string): Promise<void> {
    // Built-ins must be usable even while skill discovery is slow or unavailable.
    if (!this.announced.has(`commands:${nativeId}`)) {
      this.isNews(`commands:${nativeId}`, COMMANDS);
      this.host?.update(this.id, nativeId, { sessionUpdate: "available_commands_update", availableCommands: COMMANDS });
    }
    const revision = this.skillsRevision;
    const skills = await this.loadSkills(this.cwds.get(nativeId));
    if (revision !== this.skillsRevision) return;
    const taken = new Set(COMMANDS.map((command) => command.name));
    const availableCommands = [
      ...COMMANDS,
      ...(this.goalAvailable.has(nativeId) ? [{ name: "goal", description: "设置、查看、暂停、继续或清除持续目标", hint: "目标 / pause / resume / clear" }] : []),
      ...skills
        .filter((skill) => !taken.has(skill.name))
        .map((skill) => ({
          name: skill.name,
          description: (skill.interface?.shortDescription ?? skill.shortDescription ?? skill.description ?? "").slice(0, 160),
        })),
    ];
    if (this.isNews(`commands:${nativeId}`, availableCommands)) this.host?.update(this.id, nativeId, { sessionUpdate: "available_commands_update", availableCommands });
  }

  async archive(nativeId: string, archived: boolean): Promise<void> {
    await this.rpcFor(nativeId, archived ? "thread/archive" : "thread/unarchive", { threadId: nativeId });
    if (archived) this.releaseArchived(nativeId);
  }

  private releaseArchived(nativeId: string): void {
    const memory = this.host?.state(this.id, nativeId);
    if (memory?.get(KEEP_CONTROL) !== "on") return;
    memory.set(KEEP_CONTROL, "off");
    this.considerRelease(nativeId);
    if (this.watching.has(nativeId)) this.publishConfig(nativeId, this.lastModels);
  }

  async rename(nativeId: string, title: string): Promise<void> {
    await this.rpcFor(nativeId, "thread/name/set", { threadId: nativeId, name: title });
  }

  async delete(nativeId: string): Promise<void> {
    this.abandonThreadApprovals(nativeId);
    this.clearThreadCaches(nativeId);
    this.attached.delete(nativeId);
    await this.rpcFor(nativeId, "thread/delete", { threadId: nativeId });
  }

  async cancel(nativeId: string): Promise<void> {
    const resume = this.permissionResumes.get(nativeId);
    if (resume) resume.cancelled = true;
    await this.interruptTurn(nativeId);
  }

  private async interruptTurn(nativeId: string, expectedTurnId?: string): Promise<void> {
    if (this.observed.has(nativeId)) {
      await this.refresh(nativeId);
      await this.takeUp(nativeId).catch(() => {});
    }
    if (this.observed.has(nativeId)) {
      if (this.observed.get(nativeId)?.running) throw RpcError.app("busy", HELD_STOP);
      // Desktop turn already ended: clear any waiting queue entries and release their client IDs.
      for (const entry of [...(this.waiting.get(nativeId) ?? [])]) {
        this.unqueue(nativeId, entry.clientMessageId);
        this.host?.releaseClientMessage?.(this.id, nativeId, entry.clientMessageId);
      }
      return;
    }
    const turnId = this.stateOf(nativeId).activeTurnId;
    if (expectedTurnId && turnId !== expectedTurnId) return;
    let cancelledRequest = false;
    for (const [requestId, pending] of this.approvals) {
      if (pending.threadId !== nativeId || !pending.request.cancel) continue;
      this.approvals.delete(requestId);
      pending.answer(pending.request.cancel());
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_permission_resolved", requestId, optionId: "cancel" });
      cancelledRequest = true;
    }
    // Let RpcPeer flush the MCP replies first. Codex can wait for them while
    // aborting a tool; sending only turn/interrupt can leave it stuck forever.
    if (cancelledRequest) await new Promise<void>((resolve) => setImmediate(resolve));
    if (!turnId || this.stateOf(nativeId).activeTurnId !== turnId) return;
    await this.rpcFor(nativeId, "turn/interrupt", { threadId: nativeId, turnId });
  }

  async respondPermission(nativeId: string, requestId: string, optionId: string): Promise<void> {
    const pending = this.approvals.get(requestId);
    if (!pending || pending.threadId !== nativeId) {
      throw RpcError.app("not_found", "这个请求已经处理过或已失效");
    }
    if (optionId === "cancel" && pending.request.cancel) return this.cancel(nativeId);
    this.approvals.delete(requestId);
    pending.answer(pending.request.respond(optionId));
    this.host?.update(this.id, nativeId, { sessionUpdate: "ls_permission_resolved", requestId, optionId });
    if (optionId === "cancel") await this.cancel(nativeId).catch(() => {});
    this.maybeApplyPendingInstall();
  }

  async answerQuestion(nativeId: string, requestId: string, answers: QuestionAnswer[]): Promise<void> {
    const pending = this.approvals.get(requestId);
    if (!pending || pending.threadId !== nativeId || !pending.request.answer) {
      throw RpcError.app("not_found", "这个问题已经不在等回答了");
    }
    this.approvals.delete(requestId);
    pending.answer(pending.request.answer(answers));
    this.host?.update(this.id, nativeId, { sessionUpdate: "ls_permission_resolved", requestId, optionId: "answered", answers });
    this.maybeApplyPendingInstall();
  }

  async desktopLaunch(args: string[], nativeId?: string): Promise<LaunchSpec> {
    if (process.platform === "win32") throw new Error("Windows 暂不支持 Codex TUI 的共享连接，请从手机或 Web 工作区创建和继续会话");
    // Multi-client: no lease to take, the TUI just joins the server the thread is in.
    let socketPath = this.options.socketPath;
    if (nativeId) {
      // Joined first, which finds where the thread is loaded: the TUI has to go to the same server.
      await this.host?.follow(this.id, nativeId).catch(() => {});
      if (this.attached.has(nativeId) && this.inShared.has(nativeId) && this.sharedSocketPath) socketPath = this.sharedSocketPath;
      // In this host's app-server it is followed from now on, like a thread the TUI starts.
      else this.kept.add(nativeId);
    }
    const remote = ["--remote", `unix://${socketPath}`];
    return {
      command: this.command,
      args: nativeId ? [...remote, "resume", nativeId, ...args] : [...remote, ...args],
    };
  }

  // ── internals ──────────────────────────────────────────────────────

  private async boot(): Promise<void> {
    const server = new CodexAppServer({
      socketPath: this.options.socketPath,
      command: this.command,
      env: this.runtimeEnv(),
      clientVersion: this.options.hostVersion,
      reconnectBackoffsMs: this.options.reconnectBackoffsMs,
      log: (message) => this.host?.log(message),
      onNotification: (method, params) => this.onNotification(method, params, "own"),
      onRequest: (method, params, id) => this.onServerRequest(method, params, id, "own"),
      onDisconnected: (reason) => this.onDisconnected(reason),
      onReconnected: () => this.onReconnected(),
      onDown: (reason) => this.onDown(reason),
    });
    this.server = server;
    try {
      await server.start();
      this.current = { installed: true, version: this.current.version };
      this.restartDelay = this.options.restartDelayMs ?? 1000;
      await this.reattachLoaded();
    } catch (error) {
      this.current = {
        installed: true,
        version: this.current.version,
        problem: `Codex app-server 启动失败：${error instanceof Error ? error.message : String(error)}`,
      };
      this.scheduleRestart();
    }
  }

  /**
   * Unix control socket dropped while our self-hosted app-server PID is still alive.
   * Preserve live turns & sibling TUI sessions instead of killing the subprocess.
   */
  private onDisconnected(reason: string): void {
    this.paginatedTurns.delete("own");
    this.recencySortSupported = undefined;
    if (this.stopped) return;
    this.host?.log(`[codex] ${reason}; waiting for socket reconnect`);
    // Approvals from the closed socket cannot be answered on the old RPC peer; clear them cleanly.
    this.abandonApprovals("own");
  }

  /** Reconciles attached self-hosted threads against the still-running app-server after a socket reconnect. */
  private onReconnected(): void {
    if (this.stopped) return;
    this.current = { installed: true, version: this.current.version };
    this.restartDelay = this.options.restartDelayMs ?? 1000;
    void this.reconcileOwnThreadsAfterReconnect();
  }

  private async reconcileOwnThreadsAfterReconnect(): Promise<void> {
    const ownThreads = [...this.attached].filter((threadId) => !this.inShared.has(threadId));
    for (const threadId of ownThreads) {
      if (this.stopped || !this.attached.has(threadId) || this.inShared.has(threadId)) continue;
      const prevTurnId = this.stateOf(threadId).activeTurnId;
      try {
        const joined = await this.subscribe(threadId);
        if (this.stopped || !this.attached.has(threadId)) continue;
        // Only what finished during the disconnect is news: live updates are not checked against the
        // log, so the rest of the thread, reported again, would show twice (messages append their text).
        // Without a way to ask, nothing is reported again rather than everything.
        const history = await this.withSubAgents(threadId, joined.thread, threadToHistory(joined.thread, this.mcpApps.lookup(threadId), true), true);
        for (const item of history) {
          if (this.host?.itemLogged?.(this.id, threadId, item.itemId) !== false) continue;
          item.updates.forEach((update, index) =>
            this.host?.update(this.id, threadId, update, index === item.updates.length - 1 ? item.itemId : undefined, item.ts));
        }
        this.settleLogged(threadId, history);
        const active = joined.thread.turns?.find((turn) => turn.status === "inProgress");
        if (prevTurnId && active?.id !== prevTurnId) {
          const prevTurn = joined.thread.turns?.find((turn) => turn.id === prevTurnId);
          const stopReason =
            prevTurn?.status === "interrupted"
              ? "cancelled"
              : prevTurn?.status === "failed"
                ? "error"
                : "end_turn";
          this.host?.update(this.id, threadId, { sessionUpdate: "ls_turn", state: "ended", turnId: prevTurnId, stopReason });
        }
        this.goLive(threadId, joined, { skipStartForTurnId: prevTurnId });
      } catch (error) {
        if (error instanceof Error && /no rollout/i.test(error.message) && (this.fresh.has(threadId) || this.startedHere.has(threadId))) {
          continue;
        }
        this.host?.log(`[codex] could not reconcile thread ${threadId} after reconnect: ${error instanceof Error ? error.message : String(error)}`);
        this.attached.delete(threadId);
        const turnId = this.stateOf(threadId).activeTurnId;
        if (turnId) this.host?.update(this.id, threadId, { sessionUpdate: "ls_turn", state: "ended", turnId, stopReason: "error" });
        this.threads.delete(threadId);
        this.host?.update(this.id, threadId, { sessionUpdate: "ls_status", state: "offline" });
        this.host?.detached(this.id, threadId);
      }
    }
    if (!this.stopped) await this.reattachLoaded();
  }

  /** Follows every thread already live in the app-server (e.g. opened in the TUI). */
  private async reattachLoaded(): Promise<void> {
    const loaded = (await this.server?.request<{ data: string[] }>("thread/loaded/list", {}).catch(() => ({ data: [] }))) ?? { data: [] };
    for (const threadId of loaded.data) {
      // A socket reconnect also lists our own subscriptions, with no TUI present.
      if (this.attached.has(threadId) || this.startedHere.has(threadId) || this.forkedHere.has(threadId)) continue;
      this.kept.add(threadId);
      this.follow(threadId);
    }
  }

  /**
   * Asks the host to follow a thread another client opened. A brand-new thread
   * has no rollout on disk until its first turn, so thread/resume fails until
   * then; keep retrying while the thread stays loaded.
   */
  private follow(threadId: string, attempt = 0): void {
    if (this.stopped || !this.host || this.followRetries.has(threadId)) return;
    this.host.follow(this.id, threadId).catch(async (error: unknown) => {
      if (this.stopped) return;
      if (!(error instanceof RpcError && error.appCode === "not_ready")) {
        this.host?.log(`[codex] could not follow ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (attempt % 30 === 29) {
        const loaded = await this.rpc<{ data: string[] }>("thread/loaded/list", {}).catch(() => ({ data: [] as string[] }));
        if (!loaded.data.includes(threadId)) return;
      }
      const timer = setTimeout(() => {
        this.followRetries.delete(threadId);
        this.follow(threadId, attempt + 1);
      }, attempt < 4 ? 250 : 1000);
      this.followRetries.set(threadId, timer);
    });
  }

  private onDown(reason: string): void {
    this.paginatedTurns.delete("own");
    this.recencySortSupported = undefined;
    this.clearModels();
    this.skills.clear();
    if (this.stopped) return;
    this.host?.log(`[codex] ${reason}`);
    this.abandonApprovals("own");
    this.loseSides("own");
    for (const threadId of [...this.attached]) {
      // (What is joined in Codex's background server is still there.)
      if (this.inShared.has(threadId)) continue;
      this.endWithServer(threadId);
      this.loseTasks(threadId);
      // The server that ran the turn is gone, so the turn is too; left open, the session would stay "running" with nothing behind it.
      const turnId = this.stateOf(threadId).activeTurnId;
      if (turnId) this.host?.update(this.id, threadId, { sessionUpdate: "ls_turn", state: "ended", turnId, stopReason: "error" });
      this.attached.delete(threadId);
      this.threads.delete(threadId);
      this.host?.update(this.id, threadId, { sessionUpdate: "ls_status", state: "offline" });
      this.host?.detached(this.id, threadId);
    }
    // Read through the app-server that just went away.
    for (const threadId of [...this.observed.keys()]) {
      this.stopObserving(threadId);
      this.host?.detached(this.id, threadId);
    }
    this.startedHere.clear();
    this.forkedHere.clear();
    this.fresh.clear();
    this.kept.clear();
    this.current = { installed: true, version: this.current.version, problem: "Codex app-server 正在重启" };
    this.scheduleRestart();
  }

  /**
   * This host's app-server is gone, and with it every turn it ran: a tool call of such a turn, the
   * thread's or a sub-agent's, can't be running or report its end any more, so it ends failed, and
   * each sub-agent's turn ends with it. A command already running as a background terminal is a
   * process of its own that may outlive the server: its card stays as it was, its task goes
   * unknown (`loseTasks`). Once, here: the thread's state goes with the server, and joined again
   * the thread is read as it is then (an item reported running only if the new server says so).
   */
  private endWithServer(threadId: string): void {
    const detached = new Set((this.host?.tasks(this.id, threadId) ?? []).filter((task) => task.state === "running").map((task) => task.toolCallId ?? task.id));
    for (const [childId, parent] of [...this.children]) {
      const child = parent.threadId === threadId ? this.threads.get(childId) : undefined;
      if (!child) continue;
      for (const [itemId] of child.openTools ?? []) {
        this.host?.update(this.id, threadId, nestUnder({ sessionUpdate: "tool_call_update", toolCallId: itemId, status: "failed" }, parent.toolCallId)!);
      }
      child.openTools = undefined;
      const turnId = child.activeTurnId;
      child.activeTurnId = undefined;
      if (!turnId) continue;
      const ended = { sessionUpdate: "ls_turn" as const, state: "ended" as const, turnId, stopReason: "error" as const };
      this.host?.update(this.id, threadId, nestUnder(ended, parent.toolCallId)!);
      this.subagentTurn(childId, parent, ended);
    }
    for (const [itemId] of this.threads.get(threadId)?.openTools ?? []) {
      if (!detached.has(itemId)) this.host?.update(this.id, threadId, { sessionUpdate: "tool_call_update", toolCallId: itemId, status: "failed" });
    }
  }

  private scheduleRestart(): void {
    if (this.stopped || this.restartTimer) return;
    const delay = this.restartDelay;
    this.restartDelay = Math.min(this.restartDelay * 2, 30_000);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.server?.stop().finally(async () => {
        if (this.stopped) return;
        const env = this.runtimeEnv();
        const latest = await findCodex(this.options.command, env).catch(() => undefined);
        if (this.stopped) return;
        let versionChanged = false;
        if (latest) {
          versionChanged = latest.version !== this.current.version || latest.command !== this.command;
          this.command = latest.command;
          this.installedRealPath = binaryFingerprint(latest.command, env).realPath;
          this.lastCandidateSignature = candidateSignature(this.candidateCommands(env), env);
          this.lastInstallCheckAt = Date.now();
          // Preserve `problem` until `boot()` actually reconnects so callers wait for the restarted server.
          this.current = { ...this.current, installed: true, version: latest.version };
          this.pendingInstall = undefined;
        }
        await this.boot();
        if (!this.stopped && versionChanged) this.host?.statusChanged?.(this.id);
      });
    }, delay);
  }

  private stateOf(threadId: string): CodexThreadState {
    let state = this.threads.get(threadId);
    if (!state) {
      state = {};
      this.threads.set(threadId, state);
    }
    return state;
  }

  private onNotification(method: string, params: unknown, from: Home): void {
    if (method === "turn/started" || method === "turn/completed") {
      const event = params as { threadId?: string; turn?: { id?: string; status?: string } };
      if (event.threadId && event.turn?.id) {
        const resume = this.permissionResumes.get(event.threadId);
        resume?.seenTurns.add(event.turn.id);
        if (method === "turn/completed") resume?.finishedTurns.set(event.turn.id, event.turn.status ?? "unknown");
        if (method === "turn/started" && !this.children.has(event.threadId) && !this.sideThreads.has(event.threadId)) {
          this.noteTurnStarted(event.threadId, event.turn.id);
        }
      }
    }
    if (method === "account/updated") {
      this.host?.authChanged?.(this.id);
      return;
    }
    if (method === "thread/settings/updated") {
      const event = params as { threadId?: unknown; threadSettings?: Record<string, unknown> } | undefined;
      if (typeof event?.threadId === "string" && event.threadSettings && typeof event.threadSettings === "object") {
        const ts = event.threadSettings;
        const prev = this.settings.get(event.threadId) ?? {};
        const next: CodexSettings = {
          ...prev,
          ...(typeof ts.model === "string" ? { model: ts.model } : {}),
          ...(ts.effort !== undefined
            ? { effort: typeof ts.effort === "string" ? ts.effort : null }
            : ts.reasoningEffort !== undefined
              ? { effort: typeof ts.reasoningEffort === "string" ? ts.reasoningEffort : null }
              : {}),
          ...(ts.serviceTier !== undefined
            ? { serviceTier: typeof ts.serviceTier === "string" ? ts.serviceTier : null }
            : ts.service_tier !== undefined
              ? { serviceTier: typeof ts.service_tier === "string" ? ts.service_tier : null }
              : {}),
          ...(ts.approvalPolicy !== undefined ? { approvalPolicy: ts.approvalPolicy } : {}),
          ...(ts.sandboxPolicy && typeof ts.sandboxPolicy === "object"
            ? { sandbox: ts.sandboxPolicy as CodexSettings["sandbox"] }
            : ts.sandbox && typeof ts.sandbox === "object"
              ? { sandbox: ts.sandbox as CodexSettings["sandbox"] }
              : {}),
        };
        this.settings.set(event.threadId, next);
        const overrides = { ...this.overridesOf(event.threadId) };
        let changed = false;
        if (typeof ts.model === "string" && overrides.model !== undefined) { delete overrides.model; changed = true; }
        if ((ts.effort !== undefined || ts.reasoningEffort !== undefined) && overrides.effort !== undefined) { delete overrides.effort; changed = true; }
        if ((ts.serviceTier !== undefined || ts.service_tier !== undefined) && overrides.serviceTier !== undefined) {
          delete overrides.serviceTier;
          changed = true;
        }
        if ((ts.approvalPolicy !== undefined || ts.sandboxPolicy !== undefined || ts.sandbox !== undefined) && overrides.permissions !== undefined) {
          delete overrides.permissions;
          changed = true;
        }
        const collab = ts.collaborationMode && typeof ts.collaborationMode === "object" ? (ts.collaborationMode as { mode?: unknown }) : undefined;
        if (collab?.mode === "plan" || collab?.mode === "default") {
          // The thread's own mode now: whoever set it, a choice made before is spent.
          next.plan = collab.mode === "plan";
          if (overrides.plan !== undefined) { delete overrides.plan; changed = true; }
        }
        if (changed) this.setOverrides(event.threadId, overrides);
        if (this.attached.has(event.threadId) || this.observed.has(event.threadId)) void this.announceConfig(event.threadId);
      }
      return;
    }
    if (method === "warning" || method === "deprecationNotice" || method === "configWarning") {
      const notice = mapGlobalNotice(method, params);
      if (notice) {
        const scopedId = typeof (params as { threadId?: unknown } | undefined)?.threadId === "string"
          ? (params as { threadId: string }).threadId
          : undefined;
        // Runtime/config/deprecation warnings are ephemeral diagnostics (re-emitted on every thread resume),
        // never conversation transcript items; keep them in host logs instead of persisting into timelines.
        const scope = scopedId ? ` (${scopedId})` : "";
        this.host?.log(`[codex] ${method}${scope}: ${notice.title}${notice.detail ? ` — ${notice.detail}` : ""}`);
      }
      return;
    }
    if (method === "skills/changed") {
      this.skillsRevision++;
      this.skills.clear();
      for (const id of this.attached) void this.announceCommands(id);
      return;
    }
    if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
      const id = (params as { threadId?: string } | undefined)?.threadId;
      if (id) {
        this.goalRevision.set(id, (this.goalRevision.get(id) ?? 0) + 1);
        if (this.attached.has(id) && !this.goalAvailable.has(id)) {
          this.goalAvailable.add(id);
          void this.announceCommands(id);
        }
      }
    }
    if (method === "thread/deleted") {
      // Deleted in the TUI or another client.
      const threadId = (params as { threadId?: string } | undefined)?.threadId;
      if (threadId && !this.subThreads.has(threadId)) {
        this.abandonThreadApprovals(threadId);
        this.clearThreadCaches(threadId);
        this.attached.delete(threadId);
        this.host?.removed(this.id, threadId);
      }
      return;
    }
    if (method === "thread/archived" || method === "thread/unarchived") {
      const threadId = (params as { threadId?: unknown } | undefined)?.threadId;
      if (typeof threadId === "string" && !this.subThreads.has(threadId) && !this.sideThreads.has(threadId)) {
        this.reportArchive(threadId, method === "thread/archived", from);
      }
      return;
    }
    if (method === "thread/closed") {
      const threadId = (params as { threadId?: unknown } | undefined)?.threadId;
      if (typeof threadId === "string") this.onThreadClosed(threadId, from);
      return;
    }
    if (method === "thread/reverted") {
      const event = params as { threadId?: unknown; targetTurnCount?: unknown; dropTurns?: unknown } | undefined;
      const threadId = event?.threadId;
      if (typeof threadId !== "string") return;
      const sessionId = this.children.get(threadId)?.threadId ?? threadId;
      this.host?.log(`[codex] ${threadId} was reverted in another client: syncing remaining turn count`);
      if (this.attached.has(sessionId) || this.observed.has(sessionId)) {
        this.host?.notice?.(this.id, sessionId, {
          severity: "warning",
          title: "这个会话的历史在别处被回退了",
          description: "已同步被撤销的回合；之后的新消息照常接在后面。",
        });
        this.reportReverted(threadId, sessionId, event);
      }
      return;
    }
    if (method === "thread/started") {
      const thread = (params as { thread?: CodexThread } | undefined)?.thread;
      if (!thread?.id) return;
      // A side conversation (ours, or one a TUI opened with /side): gone when it closes, never a session.
      if ((thread as { ephemeral?: boolean }).ephemeral) return;
      if ((thread as { parentThreadId?: string | null }).parentThreadId) {
        // A sub-agent: its work shows inside the parent session, not as a session of its own.
        this.subThreads.add(thread.id);
        return;
      }
      this.host?.sessionSeen(this.id, this.discoveredOf(thread));
      if (from === "shared") {
        // A plain `codex` opened it in Codex's background server. It is joined
        // there when a device opens it: until then this host keeps nothing loaded.
        this.inShared.add(thread.id);
        return;
      }
      // The broadcast can beat our own thread/start response; decide whether
      // the thread was opened elsewhere (the desktop TUI) once those settle.
      void Promise.allSettled([...this.startsInFlight]).then(() => {
        if (this.attached.has(thread.id) || this.startedHere.has(thread.id) || this.forkedHere.delete(thread.id)) return;
        this.kept.add(thread.id);
        this.follow(thread.id);
      });
      return;
    }
    const threadId = (params as { threadId?: unknown } | undefined)?.threadId;
    const side = typeof threadId === "string" ? this.sideThreads.get(threadId) : undefined;
    if (side) {
      for (const mapped of mapNotification(method, params, (id) => this.stateOf(id))) this.sideUpdate(side, mapped.update);
      return;
    }
    const joiningKey =
      typeof threadId === "string"
        ? this.joining.has(threadId)
          ? threadId
          : this.children.get(threadId)?.threadId
        : undefined;
    const held = joiningKey ? this.joining.get(joiningKey) : undefined;
    if (held) {
      held.push({ method, params, from });
      return;
    }
    const placed = this.noteSpawns(params);
    if (method === "item/completed" && typeof threadId === "string") {
      const item = (params as { item?: { id?: string; exitCode?: number | null; status?: string } }).item;
      const task = this.host?.tasks(this.id, threadId).find((task) => task.id === item?.id);
      if (task && task.state === "running") {
        this.taskRevisions.set(threadId, (this.taskRevisions.get(threadId) ?? 0) + 1);
        const stopped = this.stoppingTasks.delete(`${threadId}:${task.id}`);
        this.publishTask(threadId, { ...task, state: stopped ? "stopped" : item?.exitCode === 0 ? "completed" : item?.exitCode != null || item?.status === "failed" ? "failed" : "unknown", endedAt: Date.now(), exitCode: item?.exitCode ?? undefined, canStop: false });
      }
    }
    if (method === "item/completed" && typeof threadId === "string") {
      const frame = codexPreview((params as { item?: unknown }).item);
      if (frame) this.host?.preview?.(this.id, threadId, frame);
    }
    for (const mapped of mapNotification(method, params, (id) => this.stateOf(id), (id) => this.mcpApps.lookup(id))) {
      let update: SessionUpdate =
        from === "shared" && mapped.update.sessionUpdate === "ls_permission_resolved"
          ? { ...mapped.update, requestId: sharedRequestId(mapped.update.requestId) }
          : mapped.update;
      if (update.sessionUpdate === "ls_goal" && !this.isNews(`goal:${mapped.threadId}`, update.goal)) continue;
      if (update.sessionUpdate === "tool_call") this.rememberTitle(mapped.threadId, update.toolCallId, update.title);
      if (update.sessionUpdate === "ls_permission_resolved") {
        const pending = this.approvals.get(update.requestId);
        if (pending) {
          // Another client (the TUI) answered first.
          this.approvals.delete(update.requestId);
          pending.abandon();
        }
        // A sub-agent's request was asked in its parent session (see the server-request handler), so
        // its answer elsewhere clears the card there; nested, the hub would never see it resolved.
        const asker = this.children.get(mapped.threadId)?.threadId;
        if (asker) {
          if (this.attached.has(asker)) this.host?.update(this.id, asker, update);
          continue;
        }
      }
      update = this.rememberSpawn(mapped.threadId, update);
      const parent = this.children.get(mapped.threadId);
      if (parent) {
        const nested = nestUnder(update, parent.toolCallId);
        if (nested && this.attached.has(parent.threadId)) {
          this.host?.update(this.id, parent.threadId, nested, mapped.itemId && `sub:${parent.toolCallId}:${mapped.itemId}`);
        }
        if (update.sessionUpdate === "ls_turn") {
          this.subagentTurn(mapped.threadId, parent, update);
          // Its parent may have been kept for it (see `release`).
          if (update.state === "ended") this.considerRelease(parent.threadId);
        }
        continue;
      }
      if (update.sessionUpdate === "ls_turn" && !this.attached.has(mapped.threadId)) {
        // Perhaps a sub-agent whose spawn call hasn't named it yet (see `placeEarlyTurns`).
        this.earlyTurns.delete(mapped.threadId);
        this.earlyTurns.set(mapped.threadId, update);
        if (this.earlyTurns.size > 100) this.earlyTurns.delete(this.earlyTurns.keys().next().value!);
      }
      if (!this.attached.has(mapped.threadId)) continue;
      if (update.sessionUpdate === "ls_turn" && update.turnId && this.planTurns.delete(update.turnId) && update.state === "started") {
        update = { ...update, mode: "plan" };
      }
      this.host?.update(this.id, mapped.threadId, update, mapped.itemId);
      // A message that waited in Codex's queue has started.
      if (update.sessionUpdate === "user_message_chunk" && this.waiting.has(mapped.threadId)) void this.syncWaiting(mapped.threadId);
      if (update.sessionUpdate !== "ls_turn") continue;
      this.resumeTimestampHold.delete(mapped.threadId);
      if (update.state === "started") this.fresh.delete(mapped.threadId);
      else {
        void this.syncTasks(mapped.threadId);
        this.considerRelease(mapped.threadId);
        this.maybeApplyPendingInstall();
      }
    }
    this.placeEarlyTurns(placed);
  }

  private readonly archiveReports = new Map<string, Promise<void>>();

  private recordThreadTurns(threadId: string, turns: readonly CodexTurn[] | undefined): void {
    if (!Array.isArray(turns)) return;
    const ids = new Set<string>();
    for (const turn of turns) {
      if (typeof turn?.id === "string" && turn.id) ids.add(turn.id);
    }
    this.countedTurnIds.set(threadId, ids);
    this.knownTurnCounts.set(threadId, turns.length);
  }

  private noteTurnStarted(threadId: string, turnId: string): void {
    let ids = this.countedTurnIds.get(threadId);
    if (!ids) {
      ids = new Set<string>();
      this.countedTurnIds.set(threadId, ids);
    }
    if (ids.has(turnId)) return;
    ids.add(turnId);
    this.knownTurnCounts.set(threadId, (this.knownTurnCounts.get(threadId) ?? 0) + 1);
  }

  private reportReverted(
    threadId: string,
    sessionId: string,
    event?: { targetTurnCount?: unknown; dropTurns?: unknown },
  ): void {
    const explicitTarget =
      typeof event?.targetTurnCount === "number" && Number.isInteger(event.targetTurnCount) && event.targetTurnCount >= 0
        ? event.targetTurnCount
        : undefined;
    const explicitDrop =
      typeof event?.dropTurns === "number" && Number.isInteger(event.dropTurns) && event.dropTurns > 0
        ? event.dropTurns
        : undefined;
    if (explicitTarget !== undefined || explicitDrop !== undefined) {
      const previous = this.knownTurnCounts.get(threadId);
      const nextCount =
        explicitTarget !== undefined
          ? explicitTarget
          : previous !== undefined && explicitDrop !== undefined
            ? Math.max(0, previous - explicitDrop)
            : undefined;
      if (nextCount !== undefined) this.knownTurnCounts.set(threadId, nextCount);
      this.host?.update(this.id, sessionId, {
        sessionUpdate: "ls_retracted",
        ...(nextCount !== undefined ? { targetTurnCount: nextCount } : {}),
        ...(explicitDrop !== undefined
          ? { dropTurns: explicitDrop }
          : previous !== undefined && nextCount !== undefined && previous > nextCount
            ? { dropTurns: previous - nextCount }
            : {}),
        mode: "conversation",
        reason: "thread_reverted",
      });
      return;
    }

    const report = (this.revertReports.get(threadId) ?? Promise.resolve())
      .then(async () => {
        if (this.stopped) return;
        if (!this.attached.has(sessionId) && !this.observed.has(sessionId)) return;
        const thread = await this.readThread(threadId, sessionId);
        if (this.stopped || (!this.attached.has(sessionId) && !this.observed.has(sessionId))) return;
        const remainingTurns = Array.isArray(thread.turns) ? thread.turns.length : undefined;
        if (remainingTurns === undefined) return;
        const previousTurns = this.knownTurnCounts.get(threadId);
        this.recordThreadTurns(threadId, thread.turns);
        const watch = this.observed.get(threadId);
        if (watch) {
          const retained = threadToHistory(thread, this.mcpApps.lookup(threadId));
          watch.seen = new Set(retained.map((item) => item.itemId));
        }
        // Only emit ls_retracted when turns were actually removed (or prior turn count was unknown).
        if (previousTurns !== undefined && remainingTurns >= previousTurns) return;
        this.host?.update(this.id, sessionId, {
          sessionUpdate: "ls_retracted",
          targetTurnCount: remainingTurns,
          ...(previousTurns !== undefined && previousTurns > remainingTurns
            ? { dropTurns: previousTurns - remainingTurns }
            : {}),
          mode: "conversation",
          reason: "thread_reverted",
        });
      })
      .catch((error: unknown) => {
        this.host?.log(
          `[codex] could not read ${threadId} after thread/reverted: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        if (this.revertReports.get(threadId) === report) this.revertReports.delete(threadId);
      });
    this.revertReports.set(threadId, report);
  }

  /**
   * A thread archived or restored in another client (or by this host: the notice is the same).
   * The notice names only the thread, so the rest is read, archived or not; one thread's notices
   * are reported in the order they came, however long each read takes.
   */
  private reportArchive(threadId: string, archived: boolean, from: Home): void {
    if (archived) this.releaseArchived(threadId);
    const report = (this.archiveReports.get(threadId) ?? Promise.resolve())
      .then(async () => {
        if (this.stopped) return;
        const server = from === "shared" ? this.shared : this.server;
        if (!server) return;
        const { thread } = await server.request<{ thread: CodexThread }>("thread/read", { threadId, includeTurns: false });
        if ((thread as { ephemeral?: boolean }).ephemeral || (thread as { parentThreadId?: string | null }).parentThreadId) return;
        const discovered = this.discoveredOf(thread);
        // (Archived: as the host's own reading of Codex's archive directory reports it.)
        this.host?.sessionSeen(this.id, archived ? { ...discovered, archived: true, state: "idle", asyncQuestions: [] } : { ...discovered, archived: false });
      })
      .catch((error: unknown) => {
        // Not lost: an archive is found again in the archive directory, a restored thread in the listing.
        this.host?.log(`[codex] could not read ${threadId} after it was ${archived ? "archived" : "restored"}: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        if (this.archiveReports.get(threadId) === report) this.archiveReports.delete(threadId);
      });
    this.archiveReports.set(threadId, report);
  }

  /**
   * The server unloaded a thread. It says so after this host's own unsubscribe too, and for
   * sub-agent and side threads when they end; only for a thread still joined there does it mean
   * that what this host was following is gone (another client archived it, the account changed).
   */
  private onThreadClosed(threadId: string, from: Home): void {
    const joinedThere = this.attached.has(threadId) && (this.inShared.has(threadId) ? "shared" : "own") === from;
    if (!joinedThere) {
      // No longer loaded in Codex's background server: the next join looks for it in this host's first.
      if (from === "shared" && !this.attached.has(threadId)) this.inShared.delete(threadId);
      return;
    }
    // Being joined: this is the end of the subscription before, and the join says how the thread is now.
    if (this.joining.has(threadId)) return;
    this.host?.log(`[codex] ${threadId} was unloaded by its server`);
    for (const [requestId, pending] of this.approvals) {
      if (pending.threadId !== threadId) continue;
      this.approvals.delete(requestId);
      pending.abandon();
      // Reported like a cancel, or the card stays up for a request no one can answer any more.
      this.host?.update(this.id, threadId, { sessionUpdate: "ls_permission_resolved", requestId, optionId: "cancel" });
    }
    this.loseTasks(threadId);
    const turnId = this.stateOf(threadId).activeTurnId;
    this.attached.delete(threadId);
    this.kept.delete(threadId);
    if (from === "shared") this.inShared.delete(threadId);
    this.threads.delete(threadId);
    // Whether a turn goes on is told again when the thread is joined again.
    if (turnId) this.host?.update(this.id, threadId, { sessionUpdate: "ls_turn", state: "ended", turnId });
    this.host?.detached(this.id, threadId);
  }

  private trackThreadTool(threadId: string, toolCallId: string): void {
    const root = this.children.get(threadId)?.threadId ?? threadId;
    let ids = this.threadTools.get(root);
    if (!ids) this.threadTools.set(root, (ids = new Set()));
    ids.add(toolCallId);
  }

  /** Keeps a spawn card's detail; a later report of the call keeps the running state already said on it. */
  private rememberSpawn(threadId: string, update: SessionUpdate): SessionUpdate {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return update;
    if (update.detail?.type !== "subagent" || update.detail.action !== "spawn") return update;
    this.trackThreadTool(threadId, update.toolCallId);
    const known = this.spawnDetails.get(update.toolCallId);
    const detail = { ...update.detail, ...(known?.state ? { state: known.state, nativeSessionId: known.nativeSessionId, canCancel: known.canCancel } : {}) };
    this.spawnDetails.delete(update.toolCallId);
    this.spawnDetails.set(update.toolCallId, detail);
    if (this.spawnDetails.size > 200) this.spawnDetails.delete(this.spawnDetails.keys().next().value!);
    return { ...update, detail };
  }

  /**
   * A sub-agent's turn started or ended: its spawn card says whether it is
   * running, and while it is, that it can be stopped on its own
   * (`turn/interrupt` on its thread). Only for a turn seen starting here, so
   * the button never outlives what this host can see.
   */
  private subagentTurn(childId: string, parent: { threadId: string; toolCallId: string }, update: Extract<SessionUpdate, { sessionUpdate: "ls_turn" }>): void {
    const detail = this.spawnDetails.get(parent.toolCallId);
    // Several agents under one call can't be told apart on its card.
    const siblings = [...this.children.values()].filter((child) => child.toolCallId === parent.toolCallId).length;
    if (!detail || siblings !== 1 || !this.attached.has(parent.threadId)) return;
    const running = update.state === "started";
    const state = running ? "running" as const : update.stopReason === "cancelled" ? "stopped" as const : update.stopReason === "error" ? "failed" as const : "completed" as const;
    const next = { ...detail, nativeSessionId: childId, canCancel: running && !this.observed.has(parent.threadId), state };
    this.spawnDetails.set(parent.toolCallId, next);
    // Said running, it must be said ended too, even after a restart (see `settleSubagents`).
    this.host?.state(this.id, parent.threadId).set(`subagent:${parent.toolCallId}`, running ? childId : "");
    this.host?.update(this.id, parent.threadId, { sessionUpdate: "tool_call_update", toolCallId: parent.toolCallId, detail: next });
  }

  /** A sub-agent said to be running when this host last saw it: what its thread says now. */
  private settleSubagent(threadId: string, callId: string, child: CodexThread, detail: Extract<ToolDetail, { type: "subagent" }> | undefined, joined = false): void {
    const memory = this.host?.state(this.id, threadId);
    const childId = memory?.get(`subagent:${callId}`);
    if (!childId || childId !== child.id || turnUnderWay(child.turns?.at(-1), joined)) return;
    memory!.set(`subagent:${callId}`, "");
    const last = child.turns?.at(-1);
    // Cut off with its process (no end recorded), it failed: no one stopped it.
    const state = turnCutOff(last) || last?.status === "failed" ? "failed" as const : last?.status === "interrupted" ? "stopped" as const : "completed" as const;
    const next = { type: "subagent" as const, action: "spawn" as const, ...detail, nativeSessionId: childId, canCancel: false, state };
    this.trackThreadTool(threadId, callId);
    this.spawnDetails.set(callId, next);
    this.host?.update(this.id, threadId, { sessionUpdate: "tool_call_update", toolCallId: callId, detail: next });
  }

  /** Stops one sub-agent's running turn, leaving the session's own turn and the other agents alone. */
  async cancelSubagent(nativeId: string, childId: string): Promise<void> {
    const child = this.children.get(childId);
    if (!child || child.threadId !== nativeId) throw RpcError.app("not_found", "这个子代理不在这个会话里");
    if (this.observed.has(nativeId)) {
      await this.takeUp(nativeId).catch(() => {});
      if (this.observed.has(nativeId)) throw RpcError.app("busy", HELD_COMMAND);
    }
    const turnId = this.stateOf(childId).activeTurnId;
    if (!turnId) throw RpcError.app("busy", "这个子代理现在没有在运行");
    // A sub-agent's thread lives in the server its parent is in.
    await this.rpcFor(nativeId, "turn/interrupt", { threadId: childId, turnId });
  }

  /** Remembers which spawnAgent call each new sub-agent thread belongs to. Returns the threads newly placed. */
  private noteSpawns(params: unknown): string[] {
    const record = params as { threadId?: unknown; item?: unknown } | undefined;
    const threadId = typeof record?.threadId === "string" ? record.threadId : undefined;
    const callId = (record?.item as { id?: unknown } | undefined)?.id;
    if (!threadId || typeof callId !== "string") return [];
    // A sub-agent's own sub-agents nest under the same top-level session.
    const root = this.children.get(threadId)?.threadId ?? threadId;
    const placed: string[] = [];
    for (const child of spawnedThreads(record?.item)) {
      if (!this.children.has(child)) placed.push(child);
      this.children.set(child, { ...this.children.get(child), threadId: root, toolCallId: callId });
    }
    return placed;
  }

  /**
   * A sub-agent's turn that started (or ended) before the spawn call said which thread it made:
   * then it had no card to go on. Said now that the call names it, so the card's state follows.
   */
  private placeEarlyTurns(children: string[]): void {
    for (const childId of children) {
      const early = this.earlyTurns.get(childId);
      const parent = this.children.get(childId);
      this.earlyTurns.delete(childId);
      if (!early || !parent || !this.attached.has(parent.threadId)) continue;
      this.host?.update(this.id, parent.threadId, nestUnder(early, parent.toolCallId)!);
      this.subagentTurn(childId, parent, early);
    }
  }

  private onServerRequest(method: string, params: unknown, id: RpcId, from: Home): unknown {
    if (!APPROVAL_METHODS.has(method) && !QUESTION_METHODS.has(method)) return ABANDON;
    const requestId = from === "shared" ? sharedRequestId(String(id)) : String(id);
    let mapped = QUESTION_METHODS.has(method) ? mapQuestionRequest(method, params, requestId) : mapApprovalRequest(method, params, requestId);
    if (!mapped && method === "mcpServer/elicitation/request") {
      // A form this host can't show (`openai/userVerification`, a schema with nested fields).
      const record = params as { threadId?: unknown; serverName?: unknown; mode?: unknown } | undefined;
      const rawThreadId = typeof record?.threadId === "string" ? record.threadId : undefined;
      const targetThreadId = rawThreadId ? (this.children.get(rawThreadId)?.threadId ?? rawThreadId) : undefined;
      if (targetThreadId && this.attached.has(targetThreadId)) {
        if (this.inShared.has(targetThreadId) || this.kept.has(targetThreadId)) {
          // Another Codex client has the thread too (a `codex` in Codex's background server, the
          // TUI on this host's): it can show the form, and a refusal from here would beat it to
          // the answer. Not answered: a card says where to finish it.
          mapped = unshownElicitation(params, requestId);
          this.host?.log(`[codex] mcpServer/elicitation/request in ${targetThreadId} can't be shown here (mode ${String(record?.mode)}): left for the Codex client on the computer`);
        } else if (from === "own") {
          // Only this host has the thread: no one else could answer, and unanswered the turn would wait for ever.
          const serverName = typeof record?.serverName === "string" ? record.serverName : undefined;
          this.host?.log(`[codex] declining unsupported mcpServer/elicitation/request in ${targetThreadId}`);
          this.host?.update(this.id, targetThreadId, {
            sessionUpdate: "ls_notice",
            level: "warning",
            title: "无法显示这个 MCP 表单请求，已自动拒绝",
            detail: serverName ? `来自 MCP 服务 ${serverName} 的请求格式暂不支持。` : "该 MCP 表单请求的格式暂不支持。",
          });
          return { action: "decline", content: null, _meta: null };
        }
      }
    }
    const side = mapped && this.sideThreads.get(mapped.threadId);
    if (side && mapped) {
      // A side conversation changes nothing (it runs read-only and is told so): what it would need asking for is declined.
      const options = mapped.update.options;
      const decline = (options.find((option) => option.kind === "reject_once") ?? options[0])!.optionId;
      side.out?.activity(`已拒绝：${mapped.update.title}（旁支对话只读）`);
      return mapped.answer ? mapped.answer([]) : mapped.respond(decline);
    }
    // A sub-agent asking for permission asks in its parent session.
    const request = mapped && this.children.has(mapped.threadId) ? { ...mapped, threadId: this.children.get(mapped.threadId)!.threadId } : mapped;
    if (!request || !this.attached.has(request.threadId)) return ABANDON;
    // "Edit app.ts" says more than "Apply file changes".
    const toolTitle = method === "item/fileChange/requestApproval" && request.update.toolCallId && this.toolTitles.get(request.update.toolCallId);
    if (toolTitle) request.update = { ...request.update, title: toolTitle };
    const asking = (params as { turnId?: unknown } | undefined)?.turnId;
    const turnId = mapped && mapped.threadId !== request.threadId ? this.stateOf(request.threadId).activeTurnId : typeof asking === "string" ? asking : undefined;
    const approved = this.autoApproval(method, request, turnId);
    if (approved) {
      this.host?.log(`[codex] ${method} in ${request.threadId} approved under the full access a device chose`);
      return request.respond(approved);
    }
    return new Promise((resolve) => {
      this.approvals.set(requestId, {
        threadId: request.threadId,
        method,
        turnId,
        request,
        answer: resolve,
        abandon: () => resolve(ABANDON),
      });
      this.host?.update(this.id, request.threadId, request.update);
    });
  }

  /** A tool call's page, found only once its tool had been looked up: to the card, wherever the call's thread shows. */
  private lateDetail(threadId: string, toolCallId: string, detail: Extract<ToolDetail, { type: "mcp" }>): void {
    const update: SessionUpdate = { sessionUpdate: "tool_call_update", toolCallId, detail };
    const parent = this.children.get(threadId);
    if (parent) {
      const nested = nestUnder(update, parent.toolCallId);
      if (nested && this.attached.has(parent.threadId)) this.host?.update(this.id, parent.threadId, nested);
    } else if (this.attached.has(threadId)) {
      this.host?.update(this.id, threadId, update);
    }
  }

  private rememberTitle(threadId: string, toolCallId: string, title: string): void {
    this.trackThreadTool(threadId, toolCallId);
    this.toolTitles.delete(toolCallId);
    this.toolTitles.set(toolCallId, title);
    if (this.toolTitles.size > 200) this.toolTitles.delete(this.toolTitles.keys().next().value!);
  }

  private async rpc<T = unknown>(method: string, params: unknown): Promise<T> {
    if (this.upgrading) await this.upgrading;
    if (!this.server) throw RpcError.app("agent_unavailable", "Codex 没有在运行");
    return this.server.request<T>(method, params);
  }

  /** A request about a thread, to the server it is loaded in. */
  private rpcFor<T = unknown>(threadId: string, method: string, params: unknown): Promise<T> {
    return this.inShared.has(threadId) && this.shared ? this.shared.request<T>(method, params) : this.rpc<T>(method, params);
  }

  /** Connects to Codex's background server, if it is running. */
  private connectShared(): Promise<boolean> {
    if (!this.sharedSocketPath || this.stopped) return Promise.resolve(false);
    this.shared ??= new CodexSharedServer({
      socketPath: this.sharedSocketPath,
      clientVersion: this.options.hostVersion,
      onNotification: (method, params) => this.onNotification(method, params, "shared"),
      onRequest: (method, params, id) => this.onServerRequest(method, params, id, "shared"),
      onDown: () => this.onSharedDown(),
    });
    return this.shared.connect();
  }

  /** Codex's background server went away (stopped, or restarted by its updater): the threads joined there are joined again wherever they are now. */
  private onSharedDown(): void {
    this.paginatedTurns.delete("shared");
    if (this.stopped) return;
    this.host?.log("[codex] lost Codex's background server");
    this.abandonApprovals("shared");
    this.loseSides("shared");
    const joined = [...this.inShared].filter((threadId) => this.attached.delete(threadId));
    this.inShared.clear();
    for (const threadId of joined) {
      this.loseTasks(threadId);
      const turnId = this.stateOf(threadId).activeTurnId;
      this.threads.delete(threadId);
      // Whether the turn goes on is told again when the thread is joined again.
      if (turnId) this.host?.update(this.id, threadId, { sessionUpdate: "ls_turn", state: "ended", turnId });
      this.host?.detached(this.id, threadId);
      this.follow(threadId);
    }
  }

  private abandonApprovals(from: Home): void {
    for (const [requestId, pending] of this.approvals) {
      if (requestId.startsWith(sharedRequestId("")) !== (from === "shared")) continue;
      this.approvals.delete(requestId);
      pending.abandon();
      // Reported like a cancel, or the card stays up (and comes back on replay) for a request no one can answer any more.
      this.host?.update(this.id, pending.threadId, { sessionUpdate: "ls_permission_resolved", requestId, optionId: "cancel" });
    }
  }
}
