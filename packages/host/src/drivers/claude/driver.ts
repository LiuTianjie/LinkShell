import { execFile, spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { RpcError, questionReplies, type AsyncQuestion, type ContentBlock, type MethodResult, type SessionConfigOption, type SessionState, type SessionUpdate } from "@linkshell/wire";
import { trackChild } from "../../children.js";
import { AcpDriver, inOrder } from "../acp/driver.js";
import { configEpochHash, shellProfileFingerprint } from "../provider-config.js";
import { AcpItemTracker, modelOption, toConfigOptions, toHistory, type SourcedConfigOption } from "../acp/mapper.js";
import { parseClaudeAuthStatus, runStatusCommand } from "../auth.js";
import type { DiscoveryWatch } from "../../discovery-watch.js";
import type { AttachContext, DesktopLaunch, DesktopLaunchContext, DiscoveredSession, ForkOptions, HistoryItem, LaunchSpec, NativeSessionAvailability, SessionLineage, SideOutput, SideRequest } from "../types.js";
import type { DriverBehavior } from "../behavior.js";
import { settledCalls, settledSpawnCards, settledSubturns } from "../settle.js";
import { allSessionHoldersAsync, descendsFrom, holdersActivity, holdsSession, isDesktopApp, sessionHolders, sessionHoldersAsync, type SessionHolder } from "./holders.js";
import {
  assertRemoteTakeoverCompatible,
  deserializeLaunchPolicy,
  isEmptyLaunchPolicy,
  LAUNCH_POLICY_STATE_KEY,
  launchPolicyResumeMeta,
  parseClaudeLaunchPolicy,
  readProcessArgs,
  serializeLaunchPolicy,
  type ClaudeLaunchPolicy,
} from "./launch-policy.js";
import { CLAUDE_PROVIDER_KEYS, modelArgument, processEnv, routingFrom, type ClaudeRouting } from "./routing.js";
import { ClaudeTasks } from "./tasks.js";
import { stopTaskGroup } from "./task-process.js";
import { ClaudeActivity } from "./activity.js";
import { ClaudeMcpApps } from "./mcp-apps.js";
import { ClaudeAppSessions, claudeAppSessionRoots } from "./app-sessions.js";
import { unknownsReport } from "./unknowns.js";
import {
  claudeConfigDir,
  ClaudeLateCwds,
  ClaudeTranscriptIndex,
  encodeProjectDir,
  findTranscript,
  lostSpawnDetail,
  turnEndUuid,
  mergeSettings,
  mergeByTime,
  byTime,
  readTail,
  readTranscript,
  settingsOf,
  transcriptCwd,
  transcriptLine,
  transcriptTimes,
  TranscriptTail,
  type ObservedSettings,
} from "./transcript.js";

const execFileAsync = promisify(execFile);

/** How the adapter's Claude marks the transcript lines it writes. */
const REMOTE_ENTRYPOINT = '"entrypoint":"sdk-ts"';
/** Grace window after `session/close` for late SDK JSONL flushes to disk. */
const LATE_FLUSH_GRACE_MS = 2000;
/** How long a background agent of a session no Claude holds may stay silent before it counts as gone. */
const LOST_AGENT_QUIET_MS = 2 * 60_000;
/** Driver state: the background agents already ended as gone, so a re-import doesn't bring them back as working. */
const LOST_AGENTS = "lostAgents";
/** Driver state: the sub-agent ends this session's log may lack were sent (see settledSubturns, settledSpawnCards). */
const SUBAGENTS_SETTLED = "subagentsSettled";
/**
 * Driver state: the Agent calls whose agents ran as ACP child sessions. Each has its card from the
 * child session (`acp:subagent:<id>`), so the transcript's copy of the same agent (the call, its
 * work, its end) is left out: one agent, one card, in the count, the list and the detail.
 */
const ACP_AGENTS = "acpAgents";
/** What Claude answers an Agent call that started in the background: internal, never shown. */
const ASYNC_LAUNCH = /^Async agent launched\b/;

function lostAgents(store: { get(key: string): string | undefined }): Set<string> {
  try {
    const value: unknown = JSON.parse(store.get(LOST_AGENTS) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  } catch {
    return new Set();
  }
}

interface StreamWindow {
  from: number;
  closedAt: number;
  until: number;
  ids: Set<string>;
  agentMessageIds: Set<string>;
  userTexts: Set<string>;
  externalTurnAfterClose?: boolean;
}

/** A message in the transcript that some other Claude (the desktop app, a terminal) wrote. */
function writtenByAnotherClaude(line: string): boolean {
  return line.includes('"entrypoint":"') && !line.includes(REMOTE_ENTRYPOINT) && /"type":"(user|assistant)"/.test(line);
}

interface TranscriptMessage {
  type?: string;
  isSidechain?: boolean;
  message?: { stop_reason?: string | null; content?: unknown };
}

/** The transcript's last prompt, reply or tool result in the main conversation, with its raw line. */
function lastMessage(path: string): { line: string; entry: TranscriptMessage } | undefined {
  const { size } = statSync(path);
  // Lines can be megabytes (a screenshot in a tool result): widen the look until one is whole.
  for (const bytes of [512 * 1024, 8 * 1024 * 1024, size]) {
    const tail = readTail(path, Math.min(size, bytes));
    const lines = (bytes >= size ? tail : tail.slice(tail.indexOf("\n") + 1)).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (!/"type":"(user|assistant)"/.test(line)) continue;
      let entry: TranscriptMessage;
      try {
        entry = JSON.parse(line) as TranscriptMessage;
      } catch {
        continue;
      }
      if (entry.isSidechain || (entry.type !== "user" && entry.type !== "assistant")) continue;
      return { line, entry };
    }
    if (bytes >= size) break;
  }
  return undefined;
}

/**
 * Whether another Claude is in the middle of a turn, going by the transcript's
 * last message: a prompt or a tool result with no final reply after it. A turn
 * that has written nothing for `stalledMs` no longer counts.
 *
 * Only for a Claude that doesn't say what it is doing (see holdersWorking):
 * silence proves nothing. A long command or a permission prompt keeps a turn
 * quiet for longer than any window, and writing to its session then loses
 * messages on one side.
 */
function turnInProgress(path: string, stalledMs: number): boolean {
  if (Date.now() - statSync(path).mtimeMs > stalledMs) return false;
  const last = lastMessage(path);
  if (!last || last.line.includes(REMOTE_ENTRYPOINT)) return false;
  const { entry } = last;
  if (entry.type === "assistant") return entry.message?.stop_reason == null || entry.message.stop_reason === "tool_use";
  return !JSON.stringify(entry.message?.content ?? "").includes("[Request interrupted");
}

/** An AskUserQuestion that another Claude's turn stopped on: it waits for an answer typed at the computer. */
interface WaitingAsk {
  toolCallId: string;
  questions: AsyncQuestion[];
}

/**
 * The question the transcript ends on, unanswered, if another Claude asked it.
 * However long ago: that turn waits for the answer, not for time.
 */
function waitingAsk(path: string): WaitingAsk | undefined {
  const last = lastMessage(path);
  if (!last || last.line.includes(REMOTE_ENTRYPOINT) || last.entry.type !== "assistant") return undefined;
  const content = Array.isArray(last.entry.message?.content) ? (last.entry.message.content as Record<string, unknown>[]) : [];
  const call = content.find((block) => block?.type === "tool_use" && block.name === "AskUserQuestion" && typeof block.id === "string");
  const input = call?.input as { questions?: unknown } | undefined;
  if (!call || !Array.isArray(input?.questions)) return undefined;
  const questions = input.questions.flatMap((raw, index): AsyncQuestion[] => {
    const question = raw as { question?: unknown; options?: unknown } | null;
    if (typeof question?.question !== "string" || !question.question.trim()) return [];
    const options = Array.isArray(question.options)
      ? question.options.flatMap((option) => (typeof (option as { label?: unknown })?.label === "string" ? [(option as { label: string }).label] : []))
      : [];
    return [{ id: `${call.id as string}:${index}`, title: question.question.trim(), options }];
  });
  return questions.length > 0 ? { toolCallId: call.id as string, questions } : undefined;
}

/**
 * What a device sent, as Claude gets it when it answers the question that
 * Claude's turn stopped on: answers picked on a question card read as the
 * question and its answer; anything else typed is the answer as it stands.
 */
function answerContent(content: ContentBlock[], ask: WaitingAsk): ContentBlock[] {
  const [block] = content;
  const replies = content.length === 1 && block?.type === "text" ? questionReplies(block.text) : undefined;
  if (!replies) return content;
  const answered = replies.map((reply) => `> ${reply.question}\n\n${reply.answer || "（跳过了这个问题）"}`);
  const rest = ask.questions.length - replies.length;
  if (rest > 0) answered.push(`（其余 ${rest} 个问题没有回答）`);
  return [{ type: "text", text: answered.join("\n\n") }];
}

/**
 * The SDK's query with the side question it has but doesn't declare: the
 * CLI's `side_question`, what `/btw` asks.
 */
interface SideQuery extends AsyncIterable<unknown> {
  askSideQuestion(question: string, options?: { history?: { question: string; response: string }[] }): Promise<{ response: string; synthetic?: boolean } | null>;
  close(): void;
}

/** Taking a session over answers within this, under the device's 60 s, so it hears why. */
const TAKEOVER_BUDGET_MS = 55_000;
/** Short TTL for explicit model-picker refreshes when local Claude files haven't changed (picks up server-side model rollouts). */
const CLAUDE_OPTIONS_TTL_MS = 15_000;
/** TTL for desktop-session template refreshes when local Claude files haven't changed. */
const CLAUDE_TEMPLATE_TTL_MS = 60_000;

function fileStamp(path: string): string {
  try {
    const info = statSync(path);
    return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch {
    return "-";
  }
}

function claudeGlobalStatePath(configDir: string, env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR ? join(configDir, ".claude.json") : join(dirname(configDir) || homedir(), ".claude.json");
}

function managedSettingsPath(): string {
  if (process.platform === "darwin") return "/Library/Application Support/ClaudeCode/managed-settings.json";
  if (process.platform === "win32") return join(process.env.ProgramData || "C:\\ProgramData", "ClaudeCode", "managed-settings.json");
  return "/etc/claude-code/managed-settings.json";
}

function isExistingDir(path: string | undefined): path is string {
  if (!path || !isAbsolute(path)) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function sameModelOption(a: readonly SourcedConfigOption[] | undefined, b: readonly SourcedConfigOption[] | undefined): boolean {
  const ma = a?.find((option) => option.category === "model");
  const mb = b?.find((option) => option.category === "model");
  if (!ma || !mb) return ma === mb;
  if (ma.values.length !== mb.values.length) return false;
  return ma.values.every((entry, index) => {
    const other = mb.values[index]!;
    return entry.value === other.value && entry.name === other.name && entry.description === other.description;
  });
}

/** Finds an executable on the given PATH (the adapter needs an absolute path). */
export function resolveExecutable(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const path = env.PATH ?? (process.platform === "win32" ? Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] : undefined) ?? "";
  const extensions = process.platform === "win32" && !extname(name) ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const dir of isAbsolute(name) ? [dirname(name)] : path.split(delimiter)) {
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = (isAbsolute(name) ? name : join(dir, name)) + extension;
      try {
        accessSync(candidate, constants.X_OK);
        if (!statSync(candidate).isFile()) continue;
        // The SDK accepts native executables or JS, but cannot exec a Windows npm cmd shim.
        if (process.platform === "win32" && /\.(cmd|bat)$/i.test(candidate)) {
          for (const entry of [join(dirname(candidate), "node_modules/@anthropic-ai/claude-code/cli.js"), join(dirname(candidate), "../@anthropic-ai/claude-code/cli.js")]) {
            if (existsSync(entry)) return entry;
          }
          continue;
        }
        return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

/** The bundled claude-agent-acp, or undefined if it isn't installed. */
function defaultAdapter(): { command: string; args: string[] } | undefined {
  try {
    const require = createRequire(import.meta.url);
    const manifest = require.resolve("@agentclientprotocol/claude-agent-acp/package.json");
    // The adapter exports its manifest, but not its private dist/ subpaths.
    const entry = require(manifest).bin["claude-agent-acp"] as string;
    return { command: process.execPath, args: [require.resolve(join(dirname(manifest), entry))] };
  } catch {
    return undefined;
  }
}

/** Which process may write the session right now. */
type Mode = "idle" | "desktop" | "remote";

/**
 * Who wrote the session last, kept across host restarts: "remote" (this host,
 * through ACP) or "desktop" (a TUI started by `linkshell claude`). Anything else
 * means an unmanaged `claude` may be using it.
 */
type Writer = "remote" | "desktop";

function driverOf(mode: Mode): "desktop" | "remote" | "none" {
  return mode === "idle" ? "none" : mode;
}

export interface ClaudeDriverOptions {
  env?: NodeJS.ProcessEnv;
  hostVersion: string;
  /** The user's Claude Code CLI; the TUI and the adapter both run this binary. */
  claudeCommand?: string;
  /** How to start the ACP adapter; defaults to the bundled claude-agent-acp. */
  adapter?: { command: string; args: string[] };
  /** A turn of a Claude that doesn't record what it is doing (an older one) no longer counts as running once it has written nothing for this long. */
  busyWindowMs?: number;
  /** How often to check that a session driven from a device wasn't reopened on the computer. */
  holderCheckMs?: number;
  /** Where the Claude desktop app keeps its session records; defaults to both builds' places for this user. */
  appSessionRoots?: string[];
}

/**
 * Claude Code, tier handoff. On the desktop the native TUI owns the session
 * (`linkshell claude` runs it); a device can take over, and the session then
 * continues headlessly through the ACP adapter under the same id. Claude has
 * no write lock, so the host guarantees one writer at a time.
 *
 * History and desktop activity come from the transcript file; remote turns
 * stream through ACP. Both carry the same message and tool ids.
 */
export class ClaudeDriver extends AcpDriver {
  override get behavior(): DriverBehavior {
    // The transcript and SDK own these capabilities even before ACP initializes.
    return { ...super.behavior, desktop: "handoff", history: "native-snapshot", fork: "native-turn" };
  }

  private readonly modes = new Map<string, Mode>();
  private readonly unwrittenSessions = new Set<string>();
  /** Sessions whose prior model choice predates a provider switch and should adopt the new provider default. */
  private readonly providerResetSessions = new Set<string>();
  private accountState?: { stamp: string; fingerprint: string };
  private providerIdentity?: string;
  private readonly desktopResumes = new Map<string, Promise<void>>();
  private readonly tails = new Map<string, TranscriptTail>();
  private readonly tasks = new Map<string, ClaudeTasks>();
  private readonly activity = new Map<string, ClaudeActivity>();
  /**
   * The settings Claude offers (model, effort, permission mode…), as the
   * adapter reported them for a directory: invalidated whenever Claude's
   * settings files, global state cache or CLI binary change.
   */
  private readonly optionsCache = new Map<string, { options: SourcedConfigOption[]; fingerprint: string; at: number }>();
  private readonly optionsLoading = new Map<string, Promise<SourcedConfigOption[] | undefined>>();
  private template?: SourcedConfigOption[];
  /** Options fingerprint when each loaded remote session was opened, so idle sessions pick up settings/CLI changes. */
  private readonly remoteConfigFingerprints = new Map<string, string>();
  /** Unmatched observed model ids we already triggered a live options refresh for, per session. */
  private readonly refreshedObservedModels = new Map<string, string>();
  /** Desktop-driven sessions: the model of the latest reply, from the transcript. */
  /** Per session: the settings its transcript shows it running with (what the Claude on the computer is set to). */
  private readonly observed = new Map<string, ObservedSettings>();
  private readonly reportedStates = new Map<string, SessionState>();
  private readonly reportedQuestions = new Map<string, string>();
  /** Per session: TodoWrite calls shown as the plan, whose results the tail skips. */
  private readonly hiddenTools = new Map<string, Set<string>>();
  /** Per session: calls that started an agent in the background and haven't heard back (see transcriptLine). */
  private readonly backgroundAgents = new Map<string, Set<string>>();
  /** Ids of the transcript lines read lately: Claude writes some again after compacting. */
  private readonly seenLines = new Map<string, Set<string>>();
  /** Native message times and ids covered by this host's ACP stream, including late disk flushes. */
  private readonly streamedTranscripts = new Map<string, StreamWindow[]>();
  /** Per session: the Agent calls that ran as ACP child sessions (see ACP_AGENTS). */
  private readonly acpAgentCalls = new Map<string, Set<string>>();
  /** Per session: the transcript's tool calls under those agents, left out with them. */
  private readonly acpAgentCopies = new Map<string, Set<string>>();
  private readonly claudeCommand: string;
  private readonly configDir: string;
  private readonly transcriptIndex: ClaudeTranscriptIndex;
  private readonly lateCwds = new ClaudeLateCwds();
  /** The desktop app's records: which session started, or was forked from, which, and which it has archived. */
  private readonly appSessions: ClaudeAppSessions;
  private readonly appSessionRoots: string[];
  private readonly busyWindowMs: number;
  private readonly holderCheckMs: number;
  private claudePath?: string;

  constructor(options: ClaudeDriverOptions) {
    const env = options.env ?? process.env;
    const claudeCommand = options.claudeCommand ?? "claude";
    const adapter = options.adapter ?? defaultAdapter();
    const claudePath = resolveExecutable(claudeCommand, env);
    const resolvedRef = { path: claudePath };
    const adapterMissing = !adapter;
    super(
      {
        id: "claude",
        label: "Claude",
        tier: "handoff",
        discover: true,
        command: adapter?.command ?? process.execPath,
        args: adapter?.args ?? [],
        version: { command: claudePath ?? claudeCommand, args: ["--version"] },
        // Run the user's own Claude Code, not the SDK's bundled copy, so the TUI
        // and remote turns read and write the same transcript format.
        env: claudePath ? { CLAUDE_CODE_EXECUTABLE: claudePath } : {},
        authStatus: async (runEnv) =>
          parseClaudeAuthStatus(await runStatusCommand(resolvedRef.path ?? claudeCommand, ["auth", "status", "--json"], runEnv)),
      },
      { env: options.env, hostVersion: options.hostVersion },
    );
    this.claudeCommand = claudeCommand;
    this.claudePath = claudePath;
    this.resolvedRef = resolvedRef;
    this.configDir = claudeConfigDir(env);
    this.transcriptIndex = new ClaudeTranscriptIndex(this.configDir);
    this.appSessionRoots = options.appSessionRoots ?? claudeAppSessionRoots(env);
    this.appSessions = new ClaudeAppSessions(this.appSessionRoots, (ids) => this.host?.nativeRecordsChanged?.(this.id, ids));
    this.busyWindowMs = options.busyWindowMs ?? 10 * 60_000;
    this.holderCheckMs = options.holderCheckMs ?? 3000;
    this.adapterMissing = adapterMissing;
    this.capabilityState = { ...this.capabilityState, models: true, modes: true };
  }

  private readonly adapterMissing: boolean;
  private readonly resolvedRef: { path?: string };
  /** MCP tools with pages (StupidMirror, Figma), through the host's own connection to the user's servers. */
  readonly mcpApps: ClaudeMcpApps = new ClaudeMcpApps({
    env: () => this.env,
    configDir: claudeConfigDir(this.options.env ?? process.env),
    cwdOf: (nativeId) => this.sessions.get(nativeId)?.cwd,
    lateDetail: (nativeId, toolCallId, detail, parentToolCallId) =>
      this.host?.update(this.id, nativeId, { sessionUpdate: "tool_call_update", toolCallId, ...(parentToolCallId ? { parentToolCallId } : {}), detail }),
    log: (message) => this.host?.log(message),
  });
  /** Per session: the API of the Claude on the computer, where it isn't the host's (see followHolder). In memory only: it holds credentials. */
  private readonly routes = new Map<string, ClaudeRouting>();
  /** Sent from a device while another Claude was mid-turn in the session; goes out when that turn ends. */
  private readonly waiting = new Map<string, { content: ContentBlock[]; clientMessageId: string; context?: string }[]>();
  /** Checks that sessions driven from a device haven't been reopened on the computer. */
  private remoteWatch?: ReturnType<typeof setInterval>;
  private remoteWatchRun?: Promise<void>;
  private readonly watchCache = new Map<string, { mtimeMs: number; size: number; checkedAt: number }>();
  private readonly waitingPolls = new Map<string, { path: string; stamp: string; ticks: number; session: DiscoveredSession }>();
  private waitingPollTimer?: ReturnType<typeof setInterval>;
  private waitingPolling = false;
  private readonly attentionRefreshes = new Set<string>();
  private tickHolders?: Map<string, SessionHolder[]>;
  private tickPsLines?: string[];

  protected override get env(): NodeJS.ProcessEnv {
    const base = super.env;
    return this.claudePath ? { ...base, CLAUDE_CODE_EXECUTABLE: this.claudePath } : base;
  }

  protected override probeCandidates(): string[] {
    return [this.claudeCommand];
  }

  protected override async detectVersion(): Promise<string | undefined> {
    const latestPath = resolveExecutable(this.claudeCommand, super.env);
    this.claudePath = latestPath;
    this.resolvedRef.path = latestPath;
    this.spec.version = { command: latestPath ?? this.claudeCommand, args: ["--version"] };
    return super.detectVersion();
  }

  override refreshInstallation(options?: { force?: boolean }): Promise<boolean> {
    if (this.adapterMissing) return Promise.resolve(false);
    return super.refreshInstallation(options);
  }

  override async start(host: import("../types.js").DriverHost) {
    this.providerIdentity = this.currentProviderIdentity();
    if (!this.adapterMissing) return super.start(host);
    this.host = host;
    const version = await this.detectVersion();
    this.current =
      version === undefined
        ? { installed: false }
        : { installed: true, version: version || undefined, problem: "LinkShell 缺少 Claude 适配器（@agentclientprotocol/claude-agent-acp），请重新安装 linkshell" };
    return this.current;
  }

  override async stop(): Promise<void> {
    for (const key of [...this.sideClaudes.keys()]) this.closeSideClaude(key);
    clearInterval(this.remoteWatch);
    this.remoteWatch = undefined;
    clearInterval(this.waitingPollTimer);
    this.waitingPollTimer = undefined;
    this.waitingPolls.clear();
    this.attentionRefreshes.clear();
    await this.remoteWatchRun;
    for (const tail of this.tails.values()) tail.stop();
    this.tails.clear();
    for (const follower of this.activity.values()) follower.stop();
    this.activity.clear();
    this.tasks.clear();
    this.unwrittenSessions.clear();
    this.optionsCache.clear();
    this.optionsLoading.clear();
    this.template = undefined;
    this.remoteConfigFingerprints.clear();
    this.refreshedObservedModels.clear();
    this.transcriptIndex.invalidate();
    await this.mcpApps.stop();
    await super.stop();
  }

  protected override async resetManagedConnectionForUpgrade(): Promise<void> {
    this.optionsCache.clear();
    this.optionsLoading.clear();
    this.template = undefined;
    this.remoteConfigFingerprints.clear();
    this.refreshedObservedModels.clear();
    await super.resetManagedConnectionForUpgrade();
  }

  /** A session id is the Claude Code one, which the desktop app's records name too. */
  lineage(nativeId: string): SessionLineage | undefined {
    const lineage = this.appSessions.lineage(nativeId);
    const appId = this.appSessions.appId(nativeId);
    return lineage || appId ? { ...lineage, ...(appId ? { appId } : {}) } : undefined;
  }

  appArchive(nativeId: string): { archived: boolean; at: number } | undefined {
    return this.appSessions.archive(nativeId);
  }

  /** Answers for a session in a turn too: who holds a session is followed here, so its transcript is not the only evidence. */
  override nativeSessionAvailability(nativeId: string, cwd: string): NativeSessionAvailability {
    const found = this.transcriptIndex.locate(nativeId, cwd);
    if (found.status === "available") this.unwrittenSessions.delete(nativeId);
    if (found.status !== "missing") return found.status;
    return this.canAwaitTranscript(nativeId) ? "available" : "missing";
  }

  private canAwaitTranscript(nativeId: string): boolean {
    const state = this.sessions.get(nativeId);
    return this.unwrittenSessions.has(nativeId)
      || !!(state?.turnActive || state?.inflight || state?.queue.length || state?.permissions.size || state?.questions.size)
      || !!this.waiting.get(nativeId)?.length
      || !!this.host?.desktop(this.id, nativeId)
      || sessionHolders(this.configDir, nativeId).length > 0;
  }

  override async attach(nativeId: string, context: AttachContext): Promise<HistoryItem[]> {
    const state = this.stateFor(nativeId, context.cwd);
    this.transcriptIndex.invalidate();
    const located = this.transcriptIndex.locate(nativeId, context.cwd);
    const path = located.status === "available" ? located.path : undefined;
    if (path) {
      this.unwrittenSessions.delete(nativeId);
      // (Moved while nobody followed it: the host still has the directory it was in.)
      this.adoptLocation(nativeId, path);
    }
    if (located.status === "unknown") {
      throw RpcError.app("history_unavailable", "暂时无法读取这个 Claude 会话的原始记录；已缓存的消息仍可查看。");
    }
    // New sessions write no transcript until the first message. An old unknown
    // session with no file must remain retryable instead of attaching an empty tail forever.
    if (!path && !this.canAwaitTranscript(nativeId)) {
      throw RpcError.app("history_unavailable", "找不到这个 Claude 会话的原始记录，可能已被移动或删除；已缓存的消息仍可查看。");
    }
    let history: HistoryItem[] = [];
    let offset = 0;
    this.activity.get(nativeId)?.stop();
    let importing = true;
    const nested: SessionUpdate[] = [];
    const tasks = new ClaudeTasks((task) => { if (!importing) this.emit(nativeId, { sessionUpdate: "ls_task", task }); });
    this.tasks.set(nativeId, tasks);
    const activity = new ClaudeActivity({
      configDir: this.configDir,
      locate: () => findTranscript(this.configDir, nativeId, state.cwd),
      onLine: (raw) => tasks.observe(raw),
      desktop: () => importing || this.modes.get(nativeId) !== "remote",
      onUpdate: (update, ts) => {
        if (importing) {
          if (ts !== undefined) transcriptTimes.set(update, ts);
          nested.push(update);
        } else this.emit(nativeId, update);
      },
      onError: (error) => this.host?.log(`[claude] child transcript: ${String(error)}`),
    });
    this.activity.set(nativeId, activity);
    if (path) {
      const transcript = readTranscript(path, { includeSubagents: false, onLine: (raw) => activity.observe(raw) });
      activity.poll();
      if (!(this.modes.get(nativeId) === "remote" && state.loaded) && sessionHolders(this.configDir, nativeId).length === 0) activity.lostHolder();
      state.tracker = new AcpItemTracker();
      // What is under way on the computer isn't history yet: a turn's start and
      // the tool calls still running, and agents working in the background
      // (which outlive the turn that started them). They go out as what is
      // happening now (after the history; the hub holds them until then), so
      // the session shows as working and results have a card to land on.
      const underway: SessionUpdate[] = [];
      const ordered = byTime(nested);
      history = toHistory(mergeByTime(transcript.updates, ordered), state.tracker, (update) => transcriptTimes.get(update), underway)
        .map((item) => ({ ...item, updates: item.updates.filter((update) => !this.acpAgentCopy(nativeId, update)).map((update) => this.withPage(nativeId, update)) }))
        .filter((item) => item.updates.length > 0);
      const working = (await this.discoveredState(nativeId, context.cwd)) === "running";
      let fallbackTs: number | undefined;
      try {
        fallbackTs = Math.floor(statSync(path).mtimeMs);
      } catch {
        fallbackTs = history.at(-1)?.ts;
      }
      // Background agents already ended as gone (see settleLostAgents) stay ended.
      const gone = this.host ? lostAgents(this.host.state(this.id, nativeId)) : new Set<string>();
      for (const call of gone) transcript.agents.delete(call);
      for (const call of this.acpAgentsOf(nativeId)) transcript.agents.delete(call);
      for (const update of underway) {
        if (this.acpAgentCopy(nativeId, update)) continue;
        const call = (update as { parentToolCallId?: string; toolCallId?: string }).parentToolCallId ?? (update as { toolCallId?: string }).toolCallId;
        const own = (update as { toolCallId?: string }).toolCallId;
        if ((call && gone.has(call)) || (own && gone.has(own))) continue;
        if (working || (call && (transcript.agents.has(call) || activity.isRunning(call)))) {
          this.host?.update(this.id, nativeId, update, undefined, transcriptTimes.get(update) ?? fallbackTs);
        }
      }
      // A terminal tool item is deduplicated during history import. Its workflow
      // sidecars can still have changed while the host was down, so reconcile the
      // current metadata separately, without replaying any conversation text.
      const snapshots = nested.filter((update): update is Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }> =>
        update.sessionUpdate === "tool_call_update" && update.detail?.type === "subagent" && (!!update.detail.workflow || !!update.detail.state));
      const calls = new Set(snapshots.map((update) => update.toolCallId));
      const turns = new Map<string, Extract<SessionUpdate, { sessionUpdate: "ls_turn" }>>();
      for (const update of ordered) {
        if (update.sessionUpdate === "ls_turn" && update.parentToolCallId && calls.has(update.parentToolCallId)) turns.set(update.parentToolCallId, update);
      }
      for (const update of [...snapshots, ...turns.values()]) {
        if (this.acpAgentCopy(nativeId, update)) continue;
        this.host?.update(this.id, nativeId, update, undefined, transcriptTimes.get(update) ?? fallbackTs);
      }
      for (const update of settledCalls(history, this.host?.openToolCalls?.(this.id, nativeId))) {
        if (this.acpAgentCopy(nativeId, update.update)) continue;
        this.host?.update(this.id, nativeId, update.update, undefined, update.ts ?? fallbackTs);
      }
      // Logs written before foreground agents' ends were read lack them: once per session, send what the history ends.
      const store = this.host?.state(this.id, nativeId);
      if (store && store.get(SUBAGENTS_SETTLED) !== "1") {
        for (const update of [...settledSpawnCards(history, calls), ...settledSubturns(history)]) if (!this.acpAgentCopy(nativeId, update.update)) this.host?.update(this.id, nativeId, update.update, undefined, update.ts ?? fallbackTs);
        store.set(SUBAGENTS_SETTLED, "1");
      }
      offset = transcript.size;
      this.backgroundAgents.set(nativeId, transcript.agents);
      this.settleLostAgents(nativeId);
      this.seenLines.set(nativeId, transcript.seen);
      this.observed.set(nativeId, transcript.settings);
      if (transcript.title) this.host?.update(this.id, nativeId, { sessionUpdate: "session_info_update", title: transcript.title });
    }
    if (!(this.modes.get(nativeId) === "remote" && state.loaded) && sessionHolders(this.configDir, nativeId).length === 0) tasks.lostHolder();
    importing = false;
    const storedTasks = new Map((this.host?.tasks(this.id, nativeId) ?? []).map(({ lastSeq: _, ...task }) => [task.id, task]));
    for (const task of tasks.records.values()) {
      if (JSON.stringify(storedTasks.get(task.id)) !== JSON.stringify(task)) this.emit(nativeId, { sessionUpdate: "ls_task", task });
    }
    this.startWatch();
    activity.followFrom(offset);
    this.startTail(nativeId, state.cwd, offset);
    activity.start();
    const mode = this.modes.get(nativeId) ?? "idle";
    this.reportDriver(nativeId, mode);
    this.reportState(nativeId, await this.discoveredState(nativeId, state.cwd));
    // (Forced: the turn just replayed as under way cleared what the hub had.)
    await this.reportQuestions(nativeId, true);
    if (mode === "remote") {
      const loadedFingerprint = this.remoteConfigFingerprints.get(nativeId);
      if (loadedFingerprint && loadedFingerprint !== this.optionsFingerprint(this.probeDir(state.cwd))) {
        await this.refreshStaleRemoteSession(nativeId);
      } else {
        this.emitConfig(nativeId, state);
        for (const notice of state.pendingNotices?.splice(0) ?? []) this.emit(nativeId, notice);
      }
    } else void this.loadTemplate(state.cwd).then(() => this.emitDesktopConfig(nativeId));
    return history;
  }

  protected override async discoveredState(nativeId: string, cwd: string): Promise<SessionState> {
    if (this.modes.get(nativeId) === "remote" && this.sessions.get(nativeId)?.loaded) return this.localState(nativeId);
    const path = findTranscript(this.configDir, nativeId, cwd);
    if (!path) return this.modes.has(nativeId) || this.host?.desktop(this.id, nativeId) ? "idle" : "offline";
    try {
      const holders = this.holdersOf(nativeId);
      if (this.host?.desktop(this.id, nativeId) || holders.length > 0) {
        // Stopped on the user, by its question in the transcript or by its own word (a permission
        // prompt in its window leaves nothing in the transcript): shown as a session of this host's that waits.
        if (waitingAsk(path) || holdersActivity(holders) === "waiting") return "waiting";
        return this.holdersWorking(holders, path) ? "running" : "idle";
      }
      if (this.hasHolderRecords()) return "idle";
      const other = await this.elsewhere(nativeId);
      return other && waitingAsk(path) ? "waiting" : other?.working ? "running" : "idle";
    } catch {
      // The transcript can disappear between discovery and the bounded read.
      return "offline";
    }
  }

  /**
   * The question another Claude stopped on, unanswered, while it has the
   * session open (a `linkshell claude` terminal, the desktop app, a `claude`
   * somewhere): the phone can answer it (see prompt).
   */
  private async waitingQuestion(nativeId: string): Promise<WaitingAsk | undefined> {
    if (this.modes.get(nativeId) === "remote") return undefined;
    const path = findTranscript(this.configDir, nativeId, this.sessions.get(nativeId)?.cwd ?? "");
    if (!path) return undefined;
    try {
      // (The transcript first: looking for the processes that hold a session can mean running ps.)
      const ask = waitingAsk(path);
      if (!ask || (!this.host?.desktop(this.id, nativeId) && !(await this.elsewhere(nativeId)))) return undefined;
      return ask;
    } catch {
      return undefined;
    }
  }

  /**
   * Transcripts (what session/list and the index read), the running Claudes'
   * records (who holds a session, and whether it waits) and the desktop app's
   * records. A folder not there yet is left out; none there: listed every tick.
   */
  override discoveryWatch(): DiscoveryWatch[] | undefined {
    const dirs = [join(this.configDir, "projects"), join(this.configDir, "sessions"), ...this.appSessionRoots].filter((dir) => existsSync(dir));
    return dirs.length ? dirs.map((dir) => ({ dir })) : undefined;
  }

  /** With the questions Claudes on the computer wait on, so lists, the watch and Live Activities can answer them unopened. */
  override async listSessions(limit: number): Promise<DiscoveredSession[]> {
    this.transcriptIndex.invalidate();
    // Read first, so a session found now starts out archived if the desktop app has it so; and so the app's changes are seen with nobody looking.
    await this.appSessions.refresh();
    const listed = await super.listSessions(limit);
    const found = [...listed, ...await this.unplacedSessions(listed, limit)].map((session) => this.placed(session));
    const results = await Promise.all(found.map(async (session) => {
      if (this.modes.get(session.nativeId) === "remote") return session;
      const asyncQuestions = session.state === "waiting" ? (await this.waitingQuestion(session.nativeId))?.questions ?? [] : [];
      const enriched = { ...session, asyncQuestions };
      if (asyncQuestions.length > 0 && !this.tails.has(session.nativeId)) {
        const path = findTranscript(this.configDir, session.nativeId, session.cwd);
        if (path) {
          let stamp = "";
          try {
            const st = statSync(path);
            stamp = `${st.mtimeMs}:${st.size}`;
          } catch {}
          this.waitingPolls.set(session.nativeId, { path, stamp, ticks: 0, session: enriched });
        }
      } else {
        this.waitingPolls.delete(session.nativeId);
      }
      return enriched;
    }));
    this.reconcileWaitingPollTimer();
    this.reportUnknowns();
    return results;
  }

  /**
   * A listed session in the directory Claude files it under now. The list
   * names the one it started in; after a move (see adoptLocation) the host
   * would be told the old directory again at every discovery.
   */
  private placed(session: DiscoveredSession): DiscoveredSession {
    const located = this.transcriptIndex.locate(session.nativeId, session.cwd);
    const cwd = located.status === "available" ? movedTo(located.path, session.cwd) : undefined;
    return cwd && cwd !== session.cwd ? { ...session, cwd } : session;
  }

  /** What was read of Claude's files and not known reaches the log once per new kind, with the counts so far. */
  private reportUnknowns(): void {
    const report = unknownsReport();
    if (report) this.host?.log(`[claude] read in Claude's files and not known to this driver (the cautious reading was taken): ${report}`);
  }

  private reconcileWaitingPollTimer(): void {
    if (this.waitingPolls.size > 0 && this.host) {
      if (!this.waitingPollTimer) {
        this.waitingPollTimer = setInterval(() => void this.pollWaitingQuestions(), 1500);
        this.waitingPollTimer.unref?.();
      }
    } else if (this.waitingPollTimer) {
      clearInterval(this.waitingPollTimer);
      this.waitingPollTimer = undefined;
    }
  }

  /** An answered desktop AskUserQuestion on an unopened Claude session must not wait 30s for full discovery. */
  private async pollWaitingQuestions(): Promise<void> {
    if (this.waitingPolling) return;
    this.waitingPolling = true;
    try {
      for (const [nativeId, entry] of [...this.waitingPolls.entries()]) {
        if (this.tails.has(nativeId) || this.modes.get(nativeId) === "remote") {
          this.waitingPolls.delete(nativeId);
          continue;
        }
        let stamp = "";
        try {
          const st = statSync(entry.path);
          stamp = `${st.mtimeMs}:${st.size}`;
        } catch {
          stamp = "";
        }
        entry.ticks += 1;
        if (stamp === entry.stamp && entry.ticks % 4 !== 0) continue;
        entry.stamp = stamp;
        const state = await this.discoveredState(nativeId, entry.session.cwd);
        const questions = state === "waiting" ? (await this.waitingQuestion(nativeId))?.questions ?? [] : [];
        const prevKey = JSON.stringify(entry.session.asyncQuestions ?? []);
        const nextKey = JSON.stringify(questions);
        if (state !== entry.session.state || prevKey !== nextKey) {
          entry.session = { ...entry.session, state, asyncQuestions: questions, updatedAt: Date.now() };
          this.host?.sessionSeen(this.id, entry.session);
        }
        if (questions.length === 0) {
          this.waitingPolls.delete(nativeId);
        }
      }
    } finally {
      this.waitingPolling = false;
      this.reconcileWaitingPollTimer();
    }
  }

  /**
   * The sessions Claude's list leaves out for want of a cwd: it looks for one
   * in a transcript's first 64 KB only, and a first prompt with a large
   * picture or paste pushes it past (the desktop app's sessions then never
   * show, running or not). The transcript names it further on; listed again
   * for that directory, the adapter places them and says what it says of any
   * session (its title, whether to list it at all).
   */
  private async unplacedSessions(listed: DiscoveredSession[], limit: number): Promise<DiscoveredSession[]> {
    if (!this.canList) return [];
    const known = new Set(listed.map((session) => session.nativeId));
    // No older than what the list returned: it cut those for the limit anyway.
    const since = listed.length >= limit ? Math.min(...listed.map((session) => session.updatedAt)) : 0;
    const byCwd = new Map<string, Set<string>>();
    for (const [nativeId, paths] of this.transcriptIndex.all()) {
      if (known.has(nativeId)) continue;
      for (const path of paths) {
        let size: number;
        try {
          const info = statSync(path);
          if (info.mtimeMs < since) continue;
          size = info.size;
        } catch {
          continue;
        }
        const cwd = this.lateCwds.get(path, size);
        if (cwd) byCwd.set(cwd, (byCwd.get(cwd) ?? new Set()).add(nativeId));
      }
    }
    const found: DiscoveredSession[] = [];
    for (const [cwd, ids] of byCwd) {
      try {
        for (const session of await this.listed(ids.size, cwd, (nativeId) => ids.has(nativeId) && !known.has(nativeId))) {
          known.add(session.nativeId);
          found.push(session);
        }
      } catch (error) {
        this.host?.log(`[claude] couldn't list the sessions in ${cwd}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return found;
  }

  /** Puts the question a Claude on the computer waits on in front of the phone, as an async question card. */
  private async reportQuestions(nativeId: string, force = false): Promise<void> {
    const questions = (await this.waitingQuestion(nativeId))?.questions ?? [];
    const key = JSON.stringify(questions);
    if (!force && (this.reportedQuestions.get(nativeId) ?? "[]") === key) return;
    this.reportedQuestions.set(nativeId, key);
    this.host?.update(this.id, nativeId, { sessionUpdate: "ls_async_questions", questions });
  }

  private reportState(nativeId: string, state: SessionState): void {
    if (this.reportedStates.get(nativeId) === state) return;
    this.reportedStates.set(nativeId, state);
    this.host?.update(this.id, nativeId, { sessionUpdate: "ls_status", state, turnActive: state === "running" || state === "waiting" });
  }

  private probeDir(cwd?: string): string {
    const trimmed = cwd?.trim();
    if (isExistingDir(trimmed)) return trimmed;
    for (const candidate of [homedir(), process.cwd(), tmpdir()]) {
      if (isExistingDir(candidate)) return candidate;
    }
    return trimmed || homedir();
  }

  // Claude rewrites .claude.json during ordinary turns (project history,
  // usage, profile refreshes). Only an account change should invalidate ACP.
  private accountFingerprint(env: NodeJS.ProcessEnv): string {
    const path = claudeGlobalStatePath(this.configDir, env);
    const stamp = fileStamp(path);
    if (this.accountState?.stamp === stamp) return this.accountState.fingerprint;
    try {
      const state = stamp === "-" ? {} : JSON.parse(readFileSync(path, "utf8"));
      const fingerprint = configEpochHash(JSON.stringify([
        state.oauthAccount?.accountUuid, state.oauthAccount?.organizationUuid, state.primaryApiKey,
      ]));
      this.accountState = { stamp, fingerprint };
      return fingerprint;
    } catch {
      // Retry an incomplete write instead of treating it as a sign-out.
      return this.accountState?.fingerprint ?? "";
    }
  }

  // Reload edited settings as before, but discard model choices only if the
  // account or API changed. Never persist or log the credential values.
  private currentProviderIdentity(): string | undefined {
    const env = this.env;
    const route = (source?: NodeJS.ProcessEnv) => CLAUDE_PROVIDER_KEYS.map((name) => source?.[name] || null);
    try {
      const settings = [join(this.configDir, "settings.json"), join(this.configDir, "settings.local.json"), managedSettingsPath()]
        .map((path) => {
          const config = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
          return [config.apiKeyHelper, route(config.env)];
        });
      return configEpochHash(JSON.stringify([this.accountFingerprint(env), route(env), settings]));
    } catch {
      return undefined;
    }
  }

  protected override providerConfigFingerprint(): string {
    const env = this.env;
    return [
      fileStamp(join(this.configDir, "settings.json")),
      fileStamp(join(this.configDir, "settings.local.json")),
      this.accountFingerprint(env),
      fileStamp(managedSettingsPath()),
      shellProfileFingerprint(env),
    ].join("|");
  }

  // An old transcript or queued model shouldn't override the new API's default.
  private resetProviderModels(): void {
    for (const nativeId of new Set([...this.sessions.keys(), ...this.tails.keys()])) {
      this.providerResetSessions.add(nativeId);
      const pending = this.pendingConfig(nativeId);
      if (pending.model !== undefined) {
        const nextPending = { ...pending };
        delete nextPending.model;
        this.host?.state(this.id, nativeId).set("pendingConfig", JSON.stringify(nextPending));
      }
      const obs = this.observed.get(nativeId);
      if (obs?.model) {
        const nextObs = { ...obs };
        delete nextObs.model;
        this.observed.set(nativeId, nextObs);
      }
    }
  }

  protected override async resetManagedConnectionForConfigChange(cwd?: string): Promise<void> {
    this.optionsCache.clear();
    this.template = undefined;
    this.clearCachedModels();
    // Clear stale holder routes whose terminal/desktop process already exited so they cannot
    // keep pinning an existing conversation to the old provider after switching via CC Switch.
    for (const nativeId of [...this.routes.keys()]) {
      if (!(await this.hasLiveDesktopHolder(nativeId))) {
        this.routes.delete(nativeId);
      }
    }
    const identity = this.currentProviderIdentity();
    const switched = identity !== undefined && this.providerIdentity !== undefined && identity !== this.providerIdentity;
    if (identity !== undefined) this.providerIdentity = identity;
    if (switched) this.resetProviderModels();
    const toRefresh: Array<{ nativeId: string; cwd: string }> = [];
    for (const [nativeId, state] of this.sessions) {
      if (this.modes.get(nativeId) !== "remote") continue;
      if (this.takingOver.has(nativeId) || this.desktopResumes.has(nativeId)) continue;
      if (this.waiting.get(nativeId)?.length) continue;
      if (state.turnActive || state.inflight > 0 || state.permissions.size > 0 || state.questions.size > 0 || state.queue.length > 0) continue;
      if (!findTranscript(this.configDir, nativeId, state.cwd)) continue;
      await this.leaveRemote(nativeId);
      this.remoteConfigFingerprints.delete(nativeId);
      toRefresh.push({ nativeId, cwd: state.cwd });
    }
    await super.resetManagedConnectionForUpgrade();
    // Re-probe via side-effect-free session/options (never opening dummy sessions) and push
    // fresh config to every watched conversation so their model pickers update immediately.
    const dirs = new Set<string>();
    if (cwd) dirs.add(this.probeDir(cwd));
    for (const item of toRefresh) dirs.add(this.probeDir(item.cwd));
    for (const nativeId of this.tails.keys()) {
      if (this.modes.get(nativeId) === "remote") continue;
      const sessionCwd = this.sessions.get(nativeId)?.cwd;
      if (sessionCwd) dirs.add(this.probeDir(sessionCwd));
    }
    for (const dir of dirs) {
      await this.probeOptions(dir, { maxAgeMs: 0, allowSessionFallback: false });
    }
    for (const nativeId of this.tails.keys()) {
      if (this.modes.get(nativeId) !== "remote") this.emitDesktopConfig(nativeId);
    }
  }

  private optionsFingerprint(cwd: string): string {
    const env = this.env;
    const cliPath = this.claudePath ?? "";
    return [
      cliPath,
      this.current.version ?? "",
      cliPath ? fileStamp(cliPath) : "-",
      fileStamp(join(this.configDir, "settings.json")),
      fileStamp(join(this.configDir, "settings.local.json")),
      this.accountFingerprint(env),
      fileStamp(managedSettingsPath()),
      fileStamp(join(cwd, ".claude", "settings.json")),
      fileStamp(join(cwd, ".claude", "settings.local.json")),
      shellProfileFingerprint(env),
    ].join("|");
  }

  private templateFor(cwd: string): SourcedConfigOption[] | undefined {
    return this.optionsCache.get(this.probeDir(cwd))?.options ?? this.template;
  }

  private recordFreshOptions(dir: string, fingerprint: string, options: SourcedConfigOption[]): void {
    if (options.length === 0) return;
    const copy = options.map((option) => ({ ...option }));
    this.optionsCache.set(dir, { options: copy, fingerprint, at: Date.now() });
    this.template = copy.map((option) => ({ ...option }));
    this.rememberModels(copy, true);
    for (const nativeId of this.tails.keys()) {
      if (this.modes.get(nativeId) === "remote") continue;
      const sessionCwd = this.sessions.get(nativeId)?.cwd;
      if (!sessionCwd || this.probeDir(sessionCwd) === dir || !this.optionsCache.has(this.probeDir(sessionCwd))) {
        this.emitDesktopConfig(nativeId);
      }
    }
  }

  /**
   * Reads Claude's live config options (models, effort, modes…) for `cwd`.
   * Prefers the adapter's side-effect-free `session/options` probe (no MCP
   * servers, no hooks, no transcript, no session); falls back to a throwaway
   * `session/new` + `session/close` only when `allowSessionFallback` is set
   * for older adapters that don't implement `session/options`.
   */
  private probeOptions(
    cwd?: string,
    opts: { maxAgeMs?: number; allowSessionFallback?: boolean; checkInstall?: boolean } = {},
  ): Promise<SourcedConfigOption[] | undefined> {
    const dir = this.probeDir(cwd);
    const fingerprint = this.optionsFingerprint(dir);
    const cached = this.optionsCache.get(dir);
    if (
      cached &&
      cached.fingerprint === fingerprint &&
      (opts.maxAgeMs === undefined || Date.now() - cached.at < opts.maxAgeMs)
    ) {
      return Promise.resolve(cached.options);
    }
    const key = `${dir}\0${fingerprint}\0${opts.allowSessionFallback ? "1" : "0"}`;
    const existing = this.optionsLoading.get(key);
    if (existing) return existing;
    const loading = (async (): Promise<SourcedConfigOption[] | undefined> => {
      try {
        if (opts.checkInstall) {
          const installCheck = this.maybeCheckInstallation(false, Math.min(this.installCheckIntervalMs, 10_000));
          if (installCheck) await installCheck;
        }
        if (this.adapterMissing || !this.current.installed) return undefined;
        await this.ensureStarted();
        const liveFingerprint = this.optionsFingerprint(dir);
        let response: Record<string, unknown> | undefined;
        if (this.supportsSessionOptions()) {
          try {
            response = await this.rpc<Record<string, unknown>>("session/options", { cwd: dir, ...this.sessionMeta() }, 30_000);
          } catch (error) {
            if (!this.notImplemented(this.connection, "options", error)) throw error;
          }
        }
        if (!response) {
          if (!opts.allowSessionFallback) return undefined;
          response = await this.rpc<Record<string, unknown>>("session/new", { cwd: dir, mcpServers: [], ...this.sessionMeta() });
          if (typeof response.sessionId === "string" && this.acpBehavior.detach === "protocol-close") {
            void this.rpc("session/close", { sessionId: response.sessionId }).catch(() => {});
          }
        }
        const options = toConfigOptions(response);
        if (options.length > 0) {
          this.recordFreshOptions(dir, liveFingerprint, options);
          return this.optionsCache.get(dir)?.options ?? options;
        }
        return undefined;
      } catch (error) {
        this.host?.log(`[claude] couldn't read Claude's settings: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    })().finally(() => {
      if (this.optionsLoading.get(key) === loading) this.optionsLoading.delete(key);
    });
    this.optionsLoading.set(key, loading);
    return loading;
  }

  /**
   * Claude's live model and config list: probes `session/options` whenever
   * Claude's settings, account or binary changed (or after a short
   * TTL for server-side model rollouts), falling back to the persisted cache
   * only on older adapters without `session/options`.
   */
  override async listModels(cwd?: string, model?: string): Promise<MethodResult<"agents.models">> {
    const configReload = this.maybeReloadForProviderConfig(cwd);
    if (configReload) await configReload;
    const options = await this.probeOptions(cwd, {
      maxAgeMs: CLAUDE_OPTIONS_TTL_MS,
      allowSessionFallback: false,
      checkInstall: !model,
    });
    const dir = this.probeDir(cwd);
    const fingerprint = this.optionsFingerprint(dir);
    for (const [nativeId, loadedFingerprint] of [...this.remoteConfigFingerprints]) {
      const session = this.sessions.get(nativeId);
      if (!session) continue;
      if (cwd && this.probeDir(session.cwd) !== dir) continue;
      const fingerprintChanged = loadedFingerprint !== fingerprint;
      const modelsChanged = Boolean(options?.length && !sameModelOption(session.config, options));
      if (fingerprintChanged || modelsChanged) {
        await this.refreshStaleRemoteSession(nativeId);
      }
    }
    if (options?.length) {
      const result = this.configToAgentModels(options);
      return result.models.length > 0 ? { ...result, configEpoch: this.currentConfigEpoch(cwd) } : result;
    }
    return super.listModels(cwd, model);
  }

  /**
   * Claude's settings list without an open remote session: uses lightweight
   * `session/options` when the adapter supports it, or a throwaway session
   * closed at once on older adapters.
   */
  private loadTemplate(cwd: string, force = false): Promise<SourcedConfigOption[] | undefined> {
    return this.probeOptions(cwd, {
      maxAgeMs: force ? 0 : CLAUDE_TEMPLATE_TTL_MS,
      allowSessionFallback: true,
      checkInstall: force,
    });
  }

  /**
   * If a loaded remote session is completely idle and has a transcript on disk,
   * release its stale ACP subprocess when Claude's settings/CLI changed so its
   * picker updates immediately and the next message resumes with the new config.
   */
  private async refreshStaleRemoteSession(nativeId: string): Promise<boolean> {
    if (this.modes.get(nativeId) !== "remote") return false;
    if (this.takingOver.has(nativeId) || this.desktopResumes.has(nativeId)) return false;
    if (this.routes.has(nativeId)) {
      if (await this.hasLiveDesktopHolder(nativeId)) return false;
      this.routes.delete(nativeId);
    }
    if (this.waiting.get(nativeId)?.length) return false;
    const state = this.sessions.get(nativeId);
    if (!state?.loaded || state.turnActive || state.inflight > 0) return false;
    if (state.permissions.size > 0 || state.questions.size > 0 || state.queue.length > 0) return false;
    if (!findTranscript(this.configDir, nativeId, state.cwd)) return false;
    await this.leaveRemote(nativeId);
    this.remoteConfigFingerprints.delete(nativeId);
    await this.loadTemplate(state.cwd);
    this.emitDesktopConfig(nativeId);
    return true;
  }

  private pendingConfig(nativeId: string): Record<string, string> {
    try {
      return JSON.parse(this.host?.state(this.id, nativeId).get("pendingConfig") ?? "{}") as Record<string, string>;
    } catch {
      return {};
    }
  }

  /** A desktop-driven session's settings: the template, its model, and choices waiting for the phone. */
  private emitDesktopConfig(nativeId: string): void {
    const cwd = this.sessions.get(nativeId)?.cwd ?? "";
    const template = this.templateFor(cwd);
    if (!template || this.modes.get(nativeId) === "remote") return;
    const pending = this.pendingConfig(nativeId);
    const observed = this.observed.get(nativeId) ?? {};
    const skipObservedModel = this.providerResetSessions.has(nativeId);
    const options: SessionConfigOption[] = template.map(({ source: _source, ...option }) => {
      const fromObserved = skipObservedModel && option.category === "model" ? undefined : observedValue(option, observed);
      const current = pending[option.id] ?? fromObserved;
      return { ...option, current: current !== undefined && option.values.some((value) => value.value === current) ? current : option.current };
    });
    this.host?.update(this.id, nativeId, { sessionUpdate: "ls_config", options });
  }

  override async createSession(options: { cwd: string; model?: string }): Promise<DiscoveredSession> {
    // The model is set below: until the session is this host's, setConfig
    // would only keep the choice for later, as for a session the desktop has.
    const dir = this.probeDir(options.cwd);
    const created = await super.createSession({ cwd: options.cwd });
    // A new session's settings are Claude's defaults: the freshest template.
    // (Not a resumed or changed one's: those are that session's own. A copy,
    // so changing this session's settings leaves the defaults alone.)
    const config = this.sessions.get(created.nativeId)?.config;
    const fingerprint = this.optionsFingerprint(dir);
    if (config?.length) this.recordFreshOptions(dir, fingerprint, config);
    this.remoteConfigFingerprints.set(created.nativeId, fingerprint);
    // Born on a device: this host is the writer from the start.
    this.unwrittenSessions.add(created.nativeId);
    this.modes.set(created.nativeId, "remote");
    this.beginTranscriptStream(created.nativeId);
    this.setWriter(created.nativeId, "remote");
    if (options.model) {
      await this.setConfig(created.nativeId, (config && modelOption(config)?.id) ?? "model", options.model).catch((error: unknown) => {
        // Still a usable session; the user should just know it isn't on the model they picked (shown on attach).
        const state = this.sessions.get(created.nativeId);
        if (!state) return;
        (state.pendingNotices ??= []).push({
          sessionUpdate: "ls_notice", level: "warning", title: `所选模型 ${options.model} 不可用，已使用 ${this.label} 的默认模型`,
          detail: error instanceof Error ? error.message.slice(0, 200) : undefined,
        });
      });
    }
    return created;
  }

  /** The `linkshell claude` terminal went away (the user quit the TUI). */
  desktopDetached(nativeId: string): void {
    this.unwrittenSessions.delete(nativeId);
    if (this.modes.get(nativeId) === "desktop") this.setMode(nativeId, "idle");
  }

  /** Each attached session polls its transcript and its agents' (see SessionHub.detachWhenIdle). */
  readonly detachWhenIdle = true;

  override async detach(nativeId: string): Promise<void> {
    this.tails.get(nativeId)?.stop();
    this.tails.delete(nativeId);
    this.activity.get(nativeId)?.stop();
    this.activity.delete(nativeId);
    this.reportedStates.delete(nativeId);
    this.reportedQuestions.delete(nativeId);
    this.seenLines.delete(nativeId);
    this.hiddenTools.delete(nativeId);
    this.backgroundAgents.delete(nativeId);
    this.observed.delete(nativeId);
    this.tasks.delete(nativeId);
    this.routes.delete(nativeId);
    this.watchCache.delete(nativeId);
    this.waitingPolls.delete(nativeId);
    this.reconcileWaitingPollTimer();
    // Detach closes the remote ACP session (loaded = false). Reset stale "remote" mode so
    // subsequent desktop turns and AskUserQuestion prompts are discovered normally.
    if (this.modes.get(nativeId) === "remote") this.modes.delete(nativeId);
    await super.detach(nativeId);
    this.unwrittenSessions.delete(nativeId);
    this.remoteConfigFingerprints.delete(nativeId);
    this.refreshedObservedModels.delete(nativeId);
    this.streamedTranscripts.delete(nativeId);
    this.maybeStopWatch();
  }

  /**
   * A copy of the session's transcript under a new id (the SDK's fork), all of
   * it or through a turn. A fork that works somewhere else (a worktree) has
   * its transcript moved to that directory's project folder, where Claude
   * looks for the sessions of a directory.
   */
  override async fork(nativeId: string, options: ForkOptions): Promise<DiscoveredSession> {
    const source = findTranscript(this.configDir, nativeId, options.sourceCwd);
    if (!source) throw RpcError.app("not_ready", "这个 Claude 会话还没有任何消息，没有可分叉的内容");
    const upToMessageId = options.upTo ? turnEndUuid(source, options.upTo.itemId, options.upTo.turn) : undefined;
    if (options.upTo && !upToMessageId) throw RpcError.app("not_found", "找不到要分叉的那一轮");
    // Run in a child Node process with CLAUDE_CONFIG_DIR passed explicitly in env so we never
    // mutate global process.env across awaits and race concurrent host operations.
    const { sessionId: forked } = await runClaudeSdkOp<{ sessionId: string }>(
      this.configDir,
      this.env,
      "fork",
      { nativeId, dir: options.sourceCwd, upToMessageId },
    );
    if (options.cwd !== options.sourceCwd) {
      const made = findTranscript(this.configDir, forked, options.sourceCwd);
      if (!made) throw RpcError.app("not_found", "分叉出的会话没有写出来");
      const folder = join(this.configDir, "projects", encodeProjectDir(options.cwd));
      mkdirSync(folder, { recursive: true });
      renameSync(made, join(folder, `${forked}.jsonl`));
    }
    const now = Date.now();
    return { nativeId: forked, cwd: options.cwd, createdAt: now, updatedAt: now };
  }

  /** Claude's own title record (what /rename writes), so `claude --resume` shows it too. */
  async rename(nativeId: string, title: string): Promise<void> {
    await runClaudeSdkOp(this.configDir, this.env, "rename", { nativeId, title });
  }

  override async delete(nativeId: string): Promise<void> {
    const transcript = findTranscript(this.configDir, nativeId);
    // No transcript (never messaged): Claude has nothing to delete.
    if (transcript) await super.delete(nativeId);
    else this.sessions.delete(nativeId);
    this.modes.delete(nativeId);
    this.routes.delete(nativeId);
    this.watchCache.delete(nativeId);
    this.unwrittenSessions.delete(nativeId);
    this.streamedTranscripts.delete(nativeId);
    this.hiddenTools.delete(nativeId);
    this.backgroundAgents.delete(nativeId);
    this.activity.get(nativeId)?.stop();
    this.activity.delete(nativeId);
    this.tasks.get(nativeId)?.lostHolder();
    this.tasks.delete(nativeId);
    this.maybeStopWatch();
    if (transcript) sweepTranscript(transcript);
  }

  override async prompt(nativeId: string, content: ContentBlock[], clientMessageId: string, context?: string): Promise<"started" | "steered" | "queued"> {
    await this.reconcileDesktopWriter(nativeId);
    const existing = this.sessions.get(nativeId);
    if (existing && !existing.turnActive && existing.inflight === 0) {
      const configReload = this.maybeReloadForProviderConfig(existing.cwd);
      if (configReload) await configReload;
      if (this.modes.get(nativeId) === "remote") {
        const loadedFingerprint = this.remoteConfigFingerprints.get(nativeId);
        if (loadedFingerprint && loadedFingerprint !== this.optionsFingerprint(this.probeDir(existing.cwd))) {
          await this.refreshStaleRemoteSession(nativeId);
        }
      }
    }
    // That turn stopped on a question and waits for its answer, not for time:
    // what the phone sends is the answer. Claude takes answers to AskUserQuestion
    // only from its own window, so that window's turn is stopped and the answer
    // goes in as the next message, which Claude reads against its question.
    const ask = await this.waitingQuestion(nativeId);
    if (ask) {
      await this.interruptElsewhere(nativeId, ask);
      await this.ensureRemote(nativeId);
      // The question's card would otherwise run forever: its answer is the message below.
      this.emit(nativeId, { sessionUpdate: "tool_call_update", toolCallId: ask.toolCallId, status: "completed" });
      return super.prompt(nativeId, answerContent(content, ask), clientMessageId, context);
    }
    // Another Claude is in the middle of a turn here: the message waits for it to finish.
    if (this.waiting.get(nativeId)?.length || (await this.elsewhere(nativeId))?.working) {
      const waiting = this.waiting.get(nativeId) ?? [];
      waiting.push({ content, clientMessageId, context });
      this.waiting.set(nativeId, waiting);
      this.reportWaiting(nativeId);
      this.startWatch();
      return "queued";
    }
    // Sending from a device is taking the session over.
    await this.ensureRemote(nativeId);
    return super.prompt(nativeId, content, clientMessageId, context);
  }

  override unqueue(nativeId: string, clientMessageId: string): boolean {
    const waiting = this.waiting.get(nativeId);
    const index = waiting?.findIndex((entry) => entry.clientMessageId === clientMessageId) ?? -1;
    if (!waiting || index < 0) return super.unqueue(nativeId, clientMessageId);
    waiting.splice(index, 1);
    if (waiting.length === 0) this.waiting.delete(nativeId);
    this.reportWaiting(nativeId);
    return true;
  }

  override reorderQueue(nativeId: string, clientMessageIds: string[]): void {
    const waiting = this.waiting.get(nativeId);
    if (!waiting) return super.reorderQueue(nativeId, clientMessageIds);
    this.waiting.set(nativeId, inOrder(waiting, clientMessageIds));
    this.reportWaiting(nativeId);
  }

  private reportWaiting(nativeId: string): void {
    this.host?.queue(
      this.id,
      nativeId,
      (this.waiting.get(nativeId) ?? []).map((entry) => {
        const attachments = entry.content.filter((block) => block.type !== "text").length;
        return {
          clientMessageId: entry.clientMessageId,
          text: entry.content.map((block) => (block.type === "text" ? block.text : "")).join("").trim(),
          images: entry.content.filter((block) => block.type === "image").length,
          ...(attachments > 0 ? { attachments } : {}),
        };
      }),
    );
  }

  /** Sends what waited for another Claude's turn, now that it has ended. */
  private async sendWaiting(nativeId: string): Promise<void> {
    if (!this.waiting.get(nativeId)?.length || (await this.elsewhere(nativeId))?.working) return;
    // Taken only after that check: "send now" and the watcher can both be in it, and only one may send.
    const waiting = this.waiting.get(nativeId);
    if (!waiting?.length) return;
    this.waiting.delete(nativeId);
    this.reportWaiting(nativeId);
    let sent = 0;
    try {
      await this.ensureRemote(nativeId);
      for (const entry of waiting) {
        await super.prompt(nativeId, entry.content, entry.clientMessageId, entry.context);
        sent++;
      }
    } catch (error) {
      // Release unsent claims so retrying those clientMessageIds is not rejected as duplicate for 30 days.
      for (const unsent of waiting.slice(sent)) {
        this.host?.releaseClientMessage?.(this.id, nativeId, unsent.clientMessageId);
      }
      this.emit(nativeId, {
        sessionUpdate: "ls_error",
        code: error instanceof RpcError ? (error.appCode ?? "send_failed") : "send_failed",
        message: `排队的消息没能发出：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  override async cancel(nativeId: string): Promise<void> {
    await this.reconcileDesktopWriter(nativeId);
    if (this.modes.get(nativeId) === "remote") return super.cancel(nativeId);
    // Stopping stops what's waiting too; the apps put queued text back in the composer.
    const dropped = this.waiting.get(nativeId);
    if (dropped && this.waiting.delete(nativeId)) {
      for (const entry of dropped) this.host?.releaseClientMessage?.(this.id, nativeId, entry.clientMessageId);
      this.reportWaiting(nativeId);
    }
    // The turn runs in a Claude on the computer. A `linkshell claude` terminal
    // steps aside (which ends its turn); any other Claude is interrupted.
    if (this.host?.desktop(this.id, nativeId)) await this.ensureRemote(nativeId);
    else await this.interruptElsewhere(nativeId);
  }

  override async sendQueuedNow(nativeId: string, clientMessageId?: string): Promise<void> {
    const waiting = this.waiting.get(nativeId);
    if (!waiting?.length) return super.sendQueuedNow(nativeId, clientMessageId);
    if (clientMessageId) {
      const index = waiting.findIndex((entry) => entry.clientMessageId === clientMessageId);
      if (index > 0) {
        const [picked] = waiting.splice(index, 1);
        waiting.unshift(picked!);
        this.reportWaiting(nativeId);
      }
    }
    await this.interruptElsewhere(nativeId);
    await this.sendWaiting(nativeId);
  }

  /**
   * Stops the turn another Claude (the desktop app, a `claude` in a terminal)
   * is running in this session, the way Ctrl-C would. Never escalates to SIGTERM,
   * so an unmanaged user terminal or desktop app process is never terminated.
   */
  private async interruptElsewhere(nativeId: string, ask?: WaitingAsk): Promise<void> {
    // A turn waiting on a question is stopped however long it has waited; it is
    // over once the question is no longer what the transcript ends on.
    const busy = async () => {
      const other = await this.elsewhere(nativeId);
      if (!ask) return !!other?.working;
      const path = other && findTranscript(this.configDir, nativeId, this.sessions.get(nativeId)?.cwd ?? "");
      return !!path && waitingAsk(path)?.toolCallId === ask.toolCallId;
    };
    if (!(await busy())) return;
    // On Windows `process.kill(pid, "SIGINT")` invokes TerminateProcess and hard-kills the desktop app.
    if (process.platform === "win32") {
      throw RpcError.app("busy", "Windows 上无法从 LinkShell 中断电脑端正在运行的 Claude 回合：请在电脑上按 Esc 停止它");
    }
    const recorded = await this.foreignHolders(nativeId);
    // Asked again at the moment of the signal: a record can outlive its process, and the system
    // hands a dead Claude's pid to something else, which must never get this session's Ctrl-C.
    const pids = recorded.length > 0 || this.hasHolderRecords()
      ? recorded.filter((holder) => holdsSession(this.configDir, nativeId, holder)).map((holder) => holder.pid)
      : await this.commandLineHolders(nativeId, true);
    const stopped = async (ms: number) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        // Over once that Claude says so too: its record follows the transcript by a moment, and
        // the takeover that comes next is refused while it still calls itself busy.
        if (!(await busy()) && !(await this.elsewhere(nativeId))?.working) return true;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return false;
    };
    for (const pid of new Set(pids)) {
      try {
        process.kill(pid, "SIGINT");
      } catch {
        // Already gone.
      }
    }
    if (await stopped(6000)) return;
    throw RpcError.app("busy", "没能停下电脑上的这一轮：请在电脑上按 Esc 停止它");
  }

  override async setConfig(nativeId: string, optionId: string, value: string): Promise<void> {
    if (optionId === "model") this.providerResetSessions.delete(nativeId);
    const state = this.sessions.get(nativeId);
    if (this.modes.get(nativeId) === "remote" && state?.loaded) {
      const option = state.config.find((entry) => entry.id === optionId);
      if (!option || !option.values.some((entry) => entry.value === value)) {
        if (await this.refreshStaleRemoteSession(nativeId)) {
          await this.setConfig(nativeId, optionId, value);
          return;
        }
      }
      await super.setConfig(nativeId, optionId, value);
      return;
    }
    // The desktop has it (or nobody): choosing a model mustn't take the session
    // from the terminal. Remember it; it applies when the phone next drives.
    const cwd = state?.cwd ?? "";
    let option = this.templateFor(cwd)?.find((entry) => entry.id === optionId);
    if (!option || !option.values.some((entry) => entry.value === value)) {
      await this.loadTemplate(cwd, true);
      option = this.templateFor(cwd)?.find((entry) => entry.id === optionId);
    }
    if (!option || !option.values.some((entry) => entry.value === value)) throw RpcError.app("invalid_params", `未知设置：${optionId}=${value}`);
    if (option.category === "mode" && (await this.elsewhere(nativeId))?.working) {
      throw RpcError.app("not_supported", "这一轮由电脑上的另一个 Claude 窗口运行，无法从这里立即切换权限；请在那个窗口修改，或等本轮结束后再切换。");
    }
    this.host?.state(this.id, nativeId).set("pendingConfig", JSON.stringify({ ...this.pendingConfig(nativeId), [optionId]: value }));
    this.emitDesktopConfig(nativeId);
  }

  async takeover(nativeId: string): Promise<void> {
    await this.ensureRemote(nativeId);
  }

  // ── side questions (/btw) ─────────────────────────────────────────

  /** Per side conversation: a Claude of its own on the session, kept open between questions. */
  private readonly sideClaudes = new Map<string, { query: SideQuery; end: () => void; child?: ChildProcess; idle?: ReturnType<typeof setTimeout> }>();
  private readonly takingOver = new Map<string, Promise<void>>();

  protected override hasSide(): boolean {
    return true;
  }

  protected override sessionMeta(): Record<string, unknown> {
    // Raw Goal messages preserve the normal sub-agent stream. AIR opt-in changes
    // parentToolUseId/toolName metadata and is incompatible with our mapper.
    return { _meta: { claudeCode: { emitRawSDKMessages: [{ type: "active_goal" }] } } };
  }

  protected override childSpawnCall(parent: string, _child: string, toolCallId: string): void {
    const calls = this.acpAgentsOf(parent);
    if (calls.has(toolCallId)) return;
    calls.add(toolCallId);
    this.backgroundAgents.get(parent)?.delete(toolCallId);
    this.host?.state(this.id, parent).set(ACP_AGENTS, JSON.stringify([...calls]));
  }

  protected override recordedSpawnCall(parent: string, toolCallId: string): boolean {
    return this.acpAgentsOf(parent).has(toolCallId);
  }

  protected override internalSessionMessage(update: Extract<SessionUpdate, { sessionUpdate: "ls_message" }>): boolean {
    const text = (update.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
    return ASYNC_LAUNCH.test(text.trimStart());
  }

  private acpAgentsOf(nativeId: string): Set<string> {
    let calls = this.acpAgentCalls.get(nativeId);
    if (calls) return calls;
    calls = new Set();
    try {
      const stored: unknown = JSON.parse(this.host?.state(this.id, nativeId).get(ACP_AGENTS) ?? "[]");
      if (Array.isArray(stored)) for (const entry of stored) if (typeof entry === "string") calls.add(entry);
    } catch {
      // Unreadable: the transcript's copies show, as before this was kept.
    }
    this.acpAgentCalls.set(nativeId, calls);
    return calls;
  }

  /** The transcript's update of an agent whose card is its ACP child session's (see ACP_AGENTS). */
  private acpAgentCopy(nativeId: string, update: SessionUpdate): boolean {
    const calls = this.acpAgentsOf(nativeId);
    if (calls.size === 0) return false;
    const own = update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" ? update.toolCallId : undefined;
    if (own && calls.has(own)) return true;
    const parent = (update as { parentToolCallId?: string }).parentToolCallId;
    const copies = this.acpAgentCopies.get(nativeId);
    if (!parent || !(calls.has(parent) || copies?.has(parent))) return false;
    if (own) {
      if (copies) copies.add(own);
      else this.acpAgentCopies.set(nativeId, new Set([own]));
    }
    return true;
  }

  protected override exemptNote(): string {
    return "当前是「跳过所有确认」，Claude 仍要求确认这一步：删除类命令、受保护的目录（如 .git、.claude）和 Claude 设置里的 ask 规则不受这个模式影响。";
  }

  /**
   * Claude's `/btw`: a question answered from the session's conversation, not
   * added to it, while the session goes on (on the computer or here). It is
   * asked of a Claude started for it on the session's transcript, which writes
   * nothing, so it never becomes a writer of the session.
   */
  override async sideAsk(nativeId: string, request: SideRequest, out: SideOutput, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    if (!findTranscript(this.configDir, nativeId, request.cwd)) throw RpcError.app("not_ready", "这个 Claude 会话还没有任何消息：先发一条再问");
    const key = `${nativeId}\n${request.sideId}`;
    if (!this.sideClaudes.has(key) && this.modes.get(nativeId) !== "remote") await this.followHolder(nativeId);
    if (signal.aborted) return;
    const side = this.sideClaudes.get(key) ?? (await this.openSideClaude(key, nativeId, request.cwd));
    if (signal.aborted) {
      this.closeSideClaude(key);
      return;
    }
    clearTimeout(side.idle);
    const stop = () => this.closeSideClaude(key);
    signal.addEventListener("abort", stop, { once: true });
    try {
      const answer = await side.query.askSideQuestion(request.question, { history: request.history.map((turn) => ({ question: turn.question, response: turn.answer })) });
      if (signal.aborted) return;
      if (!answer?.response) throw new Error("Claude 没有回答这个问题，可以再问一次");
      out.text(answer.response);
    } catch (error) {
      if (signal.aborted) return;
      this.closeSideClaude(key);
      throw error;
    } finally {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) {
        this.closeSideClaude(key);
      } else {
        // Follow-up questions within a few minutes reuse it; then it goes.
        const kept = this.sideClaudes.get(key);
        if (kept) {
          clearTimeout(kept.idle);
          kept.idle = setTimeout(() => this.closeSideClaude(key), 5 * 60_000);
          kept.idle.unref?.();
        }
      }
    }
  }

  async sideClose(_nativeId: string, sideId: string): Promise<void> {
    for (const key of this.sideClaudes.keys()) if (key.endsWith(`\n${sideId}`)) this.closeSideClaude(key);
  }

  private async openSideClaude(key: string, nativeId: string, cwd: string): Promise<{ query: SideQuery; end: () => void; child?: ChildProcess; idle?: ReturnType<typeof setTimeout> }> {
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    let end!: () => void;
    let spawnedChild: ChildProcess | undefined;
    const ended = new Promise<void>((resolve) => (end = resolve));
    // A prompt that never says anything: the session is only asked side questions.
    const prompt = (async function* () { await ended; yield* []; })();
    const started = query({
      prompt,
      options: {
        cwd,
        resume: nativeId,
        // Reads the transcript, writes nothing: the session stays as the computer left it.
        persistSession: false,
        pathToClaudeCodeExecutable: this.claudePath,
        env: { ...this.env, ...this.routes.get(nativeId), CLAUDE_CONFIG_DIR: this.configDir },
        // A side answer uses no tools: no MCP servers to start for it.
        strictMcpConfig: true,
        mcpServers: {},
        stderr: (data: string) => this.host?.log(`[claude] side: ${data.trim().slice(0, 300)}`),
        spawnClaudeCodeProcess: (spawnOpts) => {
          const grouped = process.platform !== "win32";
          const child = spawn(spawnOpts.command, spawnOpts.args, {
            cwd: spawnOpts.cwd,
            env: spawnOpts.env as NodeJS.ProcessEnv,
            signal: spawnOpts.signal,
            stdio: ["pipe", "pipe", "pipe"],
            detached: grouped,
            windowsHide: true,
          });
          spawnedChild = child;
          const existing = this.sideClaudes.get(key);
          if (existing) existing.child = child;
          child.on("error", () => {});
          child.stderr.setEncoding("utf8");
          child.stderr.on("data", (data: string) => this.host?.log(`[claude] side: ${data.trim().slice(0, 300)}`));
          trackChild(child, "claude side", spawnOpts.command, spawnOpts.args, grouped);
          return child;
        },
      },
    }) as unknown as SideQuery;
    if (typeof started.askSideQuestion !== "function") {
      end();
      started.close();
      if (spawnedChild) killDetachedProcess(spawnedChild);
      throw RpcError.app("not_supported", "LinkShell 里的 Claude SDK 不支持 /btw：请更新 LinkShell");
    }
    // Its messages aren't read; the generator still has to be drained for the process to run.
    void (async () => { try { for await (const _ of started) { /* nothing to show */ } } catch { /* closed */ } })();
    const side = { query: started, end, child: spawnedChild };
    this.sideClaudes.set(key, side);
    return side;
  }

  private closeSideClaude(key: string): void {
    const side = this.sideClaudes.get(key);
    if (!side) return;
    this.sideClaudes.delete(key);
    clearTimeout(side.idle);
    side.end();
    side.query.close();
    if (side.child) killDetachedProcess(side.child);
  }

  async reclaim(nativeId: string, _context: DesktopLaunchContext): Promise<LaunchSpec> {
    await this.leaveRemote(nativeId);
    this.setMode(nativeId, "desktop");
    this.setWriter(nativeId, "desktop");
    const policy = this.storedLaunchPolicy(nativeId);
    return this.launchSpec(["--resume", nativeId, ...(policy?.reclaimArgs ?? [])]);
  }

  async desktopLaunch(args: string[], nativeId: string | undefined, context: DesktopLaunchContext): Promise<DesktopLaunch> {
    const parsed = this.parseSessionArgs(args);
    // `-c`/`--continue` or bare `-r`/`--resume` pick a session inside Claude CLI itself;
    // injecting `--session-id` would collide or tail the wrong UUID.
    if ((parsed.continueLatest || parsed.resumePicker) && !nativeId && !parsed.resumeId && !parsed.sessionId) {
      return { ...this.launchSpec(args), cwd: context.cwd };
    }
    const sourceId = nativeId ?? parsed.resumeId;
    if (parsed.forkSession) {
      // Forking writes to a new UUID rather than the source session; only bind a nativeId when
      // the caller pinned `--session-id` explicitly.
      const forkTarget = parsed.sessionId;
      const launchArgs = [
        ...(sourceId ? ["--resume", sourceId] : []),
        ...(forkTarget ? ["--session-id", forkTarget] : []),
        ...parsed.rest,
      ];
      if (!forkTarget) return { ...this.launchSpec(launchArgs), cwd: context.cwd };
      this.unwrittenSessions.add(forkTarget);
      this.modes.set(forkTarget, "desktop");
      this.setWriter(forkTarget, "desktop");
      this.persistLaunchPolicy(forkTarget, parseClaudeLaunchPolicy(parsed.rest, { cwd: context.cwd }));
      return { ...this.launchSpec(launchArgs), nativeId: forkTarget, cwd: context.cwd };
    }
    let id = sourceId ?? parsed.sessionId;
    const rawPolicyArgs = parsed.rest;
    let rest = rawPolicyArgs;
    if (id) {
      await this.leaveRemote(id);
      rest = ["--resume", id, ...rest];
    } else {
      id = randomUUID();
      this.unwrittenSessions.add(id);
      rest = ["--session-id", id, ...rest];
    }
    if (sourceId ?? parsed.sessionId) this.setMode(id, "desktop");
    else this.modes.set(id, "desktop"); // brand new: not registered yet, attach() reports it
    this.setWriter(id, "desktop");
    this.persistLaunchPolicy(id, parseClaudeLaunchPolicy(rawPolicyArgs, { cwd: context.cwd }));
    return { ...this.launchSpec(rest), nativeId: id, cwd: context.cwd };
  }

  // ── internals ──────────────────────────────────────────────────────

  private launchSpec(args: string[]): LaunchSpec {
    return { command: this.claudePath ?? this.claudeCommand, args };
  }

  /** Pulls session flags out of `--resume`/`-r`, `--session-id`, `-c`/`--continue`, and `--fork-session`. */
  private parseSessionArgs(args: string[]): {
    resumeId?: string;
    sessionId?: string;
    continueLatest: boolean;
    forkSession: boolean;
    resumePicker: boolean;
    rest: string[];
  } {
    const rest: string[] = [];
    let resumeId: string | undefined;
    let sessionId: string | undefined;
    let continueLatest = false;
    let forkSession = false;
    let resumePicker = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      const next = args[i + 1];
      if (arg === "--resume" || arg === "-r") {
        if (next && !next.startsWith("-")) {
          resumeId = next;
          i += 1;
        } else {
          resumePicker = true;
          rest.push(arg);
        }
      } else if (arg.startsWith("--resume=")) {
        resumeId = arg.slice(arg.indexOf("=") + 1);
      } else if (arg === "--session-id" && next && !next.startsWith("-")) {
        sessionId = next;
        i += 1;
      } else if (arg.startsWith("--session-id=")) {
        sessionId = arg.slice(arg.indexOf("=") + 1);
      } else if (arg === "-c" || arg === "--continue") {
        continueLatest = true;
        rest.push(arg);
      } else if (arg === "--fork-session") {
        forkSession = true;
        rest.push(arg);
      } else {
        rest.push(arg);
      }
    }
    return { resumeId, sessionId, continueLatest, forkSession, resumePicker, rest };
  }

  private writer(nativeId: string): Writer | undefined {
    const value = this.host?.state(this.id, nativeId).get("writer");
    return value === "remote" || value === "desktop" ? value : undefined;
  }

  private setWriter(nativeId: string, writer: Writer): void {
    this.host?.state(this.id, nativeId).set("writer", writer);
  }

  private setMode(nativeId: string, mode: Mode, handedOver = false): void {
    if (this.modes.get(nativeId) === mode) return;
    this.modes.set(nativeId, mode);
    this.reportDriver(nativeId, mode, handedOver);
  }

  /**
   * Says who drives the session. This host's own Claude closing (the session went idle, settings
   * or the account changed, the host restarted) leaves the session LinkShell's: that is not a
   * handoff, so it is not reported as one. Only the terminal taking the session or giving it back,
   * or another Claude writing to it (`handedOver`), changes hands.
   */
  private reportDriver(nativeId: string, mode: Mode, handedOver = false): void {
    const driver = driverOf(mode);
    const last = this.host?.sessionDriver?.(this.id, nativeId);
    if (last === driver || (driver === "none" && !handedOver && last === "remote")) return;
    this.host?.update(this.id, nativeId, { sessionUpdate: "ls_driver", driver });
  }

  private startTail(nativeId: string, cwd: string, offset: number): void {
    this.tails.get(nativeId)?.stop();
    const tail = new TranscriptTail({
      locate: () => findTranscript(this.configDir, nativeId, this.sessions.get(nativeId)?.cwd ?? cwd),
      offset,
      onLine: (line) => this.onTranscriptLine(nativeId, line),
      onMoved: (path) => this.adoptLocation(nativeId, path),
    });
    if (this.modes.get(nativeId) === "remote") tail.pause();
    this.tails.set(nativeId, tail);
    tail.start();
  }

  /**
   * The session's transcript is at `path`. When that is the project folder of
   * another directory than the session is known to work in, Claude moved it
   * there (`/cd`, into or out of a worktree): the session works in that
   * directory now, and a takeover must resume it there, or Claude would open
   * the copy the move left behind. Returns the session's directory.
   */
  private adoptLocation(nativeId: string, path: string): string | undefined {
    const state = this.sessions.get(nativeId);
    if (!state || basename(dirname(path)) === encodeProjectDir(state.cwd)) return state?.cwd;
    const cwd = movedTo(path, state.cwd);
    if (!cwd) {
      // Followed all the same; only its directory stays what it was.
      this.host?.log(`[claude] ${nativeId}: its transcript is now in ${basename(dirname(path))}, which names no directory this driver can read; keeping ${state.cwd}`);
      return state.cwd;
    }
    if (cwd === state.cwd) return cwd;
    this.host?.log(`[claude] ${nativeId}: moved from ${state.cwd} to ${cwd}`);
    state.cwd = cwd;
    this.host?.sessionSeen(this.id, { nativeId, cwd, createdAt: 0, updatedAt: 0 });
    return cwd;
  }

  /** Desktop activity: what the TUI (or a plain `claude`) writes to the transcript. */
  private onTranscriptLine(nativeId: string, line: string): void {
    this.unwrittenSessions.delete(nativeId);
    this.reportedStates.delete(nativeId);
    let hidden = this.hiddenTools.get(nativeId);
    if (!hidden) this.hiddenTools.set(nativeId, (hidden = new Set()));
    let agents = this.backgroundAgents.get(nativeId);
    if (!agents) this.backgroundAgents.set(nativeId, (agents = new Set()));
    let seen = this.seenLines.get(nativeId);
    if (!seen) this.seenLines.set(nativeId, (seen = new Set()));
    const result = transcriptLine(line, { hidden, agents, seen });
    // Claude may flush SDK messages after session/close has returned and the
    // desktop has reclaimed it. Still record their UUIDs, but don't echo them.
    if (line.includes(REMOTE_ENTRYPOINT) && this.isStreamedTranscriptLine(nativeId, line, result)) return;
    if (result.title) this.host?.update(this.id, nativeId, { sessionUpdate: "session_info_update", title: result.title });
    for (const update of result.updates) this.emit(nativeId, update);
    // Changed on the computer (another model, effort, permission mode): the phone shows it.
    const settings = mergeSettings(this.observed.get(nativeId) ?? {}, settingsOf(line));
    if (settings) {
      this.observed.set(nativeId, settings);
      this.emitDesktopConfig(nativeId);
      if (settings.model && this.modes.get(nativeId) !== "remote") {
        const cwd = this.sessions.get(nativeId)?.cwd ?? "";
        const currentModel = this.templateFor(cwd)?.find((option) => option.category === "model");
        if ((!currentModel || !matchModel(currentModel, settings.model)) && this.refreshedObservedModels.get(nativeId) !== settings.model) {
          this.refreshedObservedModels.set(nativeId, settings.model);
          void this.loadTemplate(cwd, true).then(() => this.emitDesktopConfig(nativeId));
        }
      }
    }
    if (
      this.modes.get(nativeId) !== "remote" &&
      (line.includes("AskUserQuestion") ||
        ((this.reportedQuestions.get(nativeId) ?? "[]") !== "[]" &&
          (line.includes('"tool_result"') || /"type":"(user|assistant)"/.test(line))))
    ) {
      this.scheduleDesktopAttentionRefresh(nativeId);
    }
  }

  private scheduleDesktopAttentionRefresh(nativeId: string): void {
    if (this.attentionRefreshes.has(nativeId)) return;
    this.attentionRefreshes.add(nativeId);
    void (async () => {
      try {
        if (!this.tails.has(nativeId) || this.modes.get(nativeId) === "remote") return;
        const cwd = this.sessions.get(nativeId)?.cwd ?? "";
        const state = await this.discoveredState(nativeId, cwd);
        if (this.modes.get(nativeId) !== "remote") {
          this.reportState(nativeId, state);
          await this.reportQuestions(nativeId);
        }
      } catch {
        // Best-effort fast path; watchRemoteSessions reconciles on its next tick.
      } finally {
        this.attentionRefreshes.delete(nativeId);
      }
    })();
  }

  /** Makes this host the session's only writer, taking it from the desktop if needed. */
  private async ensureRemote(nativeId: string): Promise<void> {
    const inflight = this.takingOver.get(nativeId);
    if (inflight) return inflight;
    const pending = this.performEnsureRemote(nativeId).finally(() => {
      if (this.takingOver.get(nativeId) === pending) this.takingOver.delete(nativeId);
    });
    this.takingOver.set(nativeId, pending);
    return pending;
  }

  private async performEnsureRemote(nativeId: string): Promise<void> {
    const deadline = Date.now() + TAKEOVER_BUDGET_MS;
    await this.reconcileDesktopWriter(nativeId);
    const state = this.sessions.get(nativeId);
    if (this.modes.get(nativeId) === "remote" && state?.loaded) return;
    const transcript = findTranscript(this.configDir, nativeId, state?.cwd ?? "");
    // Claude writes nothing until the first message, and there is nothing to
    // resume without it: say so before the terminal gives the session up.
    if (!state?.loaded && !transcript) {
      if (this.unwrittenSessions.has(nativeId) && this.providerResetSessions.has(nativeId)) {
        throw RpcError.app("not_ready", "你已切换供应商，这个尚未发送消息的 Claude 会话无法续接，请新建对话以使用新配置");
      }
      throw RpcError.app("not_ready", "这个 Claude 会话还没有任何消息：先在电脑上发一条");
    }
    // Claude resumes a session from the project folder of the directory it is given: the one its transcript is in now.
    const cwd = (transcript ? this.adoptLocation(nativeId, transcript) : undefined) ?? state?.cwd ?? "";
    // Before a `linkshell claude` terminal steps aside: its Claude is the one to read.
    if (!state?.loaded) await this.followHolder(nativeId);
    const desktop = this.host?.desktop(this.id, nativeId);
    const policy = await this.resolveLaunchPolicy(nativeId, cwd, Boolean(desktop));
    // C2: Refuse remote takeover BEFORE yielding desktop when unrepresentable CLI restrictions apply.
    assertRemoteTakeoverCompatible(policy);
    // (They go back to the terminal as written, on reclaim; what they mean isn't known, so they can't be given to the adapter's Claude.)
    if (policy?.unknownFlags?.length) this.host?.log(`[claude] ${nativeId}: taken over without the launch flags this driver doesn't know (${policy.unknownFlags.join(" ")})`);
    let alsoOpenIn: "app" | "terminal" | undefined;
    if (desktop) {
      const outcome = await desktop.yield();
      // C1: Never resume concurrently with a still-running desktop writer.
      if (outcome === "timeout") {
        throw RpcError.app("handoff_timeout", "电脑上的 Claude 没能在限定时间内退出，已保留电脑端控制权；请稍后重试。");
      }
      if (outcome !== "yielded") {
        const clear = await this.waitForNoLiveHolders(nativeId);
        if (!clear) {
          throw RpcError.app(
            "handoff_timeout",
            "电脑上的 Claude 进程仍在运行，为避免同时写入会话记录已中止接管；请关闭电脑端 Claude 后重试。",
          );
        }
      }
    } else if (this.modes.get(nativeId) !== "remote") {
      const other = await this.elsewhere(nativeId);
      // Two Claudes writing one turn at once would garble it; a message sent now waits instead (see prompt).
      if (other?.working) throw RpcError.app("busy", "电脑上的 Claude 正在跑这一轮。直接发消息即可：会排队，等它结束后发出。");
      alsoOpenIn = other?.where;
    }
    // Take in the TUI's last lines, then stop following: ACP streams from here on.
    const tail = this.tails.get(nativeId);
    tail?.poll();
    tail?.pause();
    let handoffComplete = false;
    try {
      if (!findTranscript(this.configDir, nativeId, cwd) && !state?.loaded) {
        tail?.resumeAtEnd();
        throw RpcError.app("not_ready", "这个 Claude 会话还没有任何消息：先在电脑上发一条");
      }
      const target = this.stateFor(nativeId, cwd);
      if (!target.loaded) {
        this.restoreMessageAliases(nativeId, target);
        const baseParams = await this.sessionParameters(cwd, target.settings);
        const routed = this.routedMeta(nativeId, policy) as { _meta?: Record<string, unknown> };
        const mergedMeta = baseParams._meta || routed._meta
          ? { _meta: mergeMetaObjects(baseParams._meta as Record<string, unknown> | undefined, routed._meta) }
          : {};
        // Leaves a little of the budget for the settings below; omit replayFrom because the transcript owns history.
        const response = await this.rpc<Record<string, unknown>>("session/resume", { ...baseParams, ...mergedMeta, sessionId: nativeId }, Math.max(5000, deadline - Date.now() - 8000))
          .catch((error: unknown) => {
            if (error instanceof RpcError && error.appCode === "timeout") {
              throw RpcError.app("timeout", "电脑上的 Claude 没能及时打开这个会话：它可能连不上网络或代理、或某个 MCP 服务启动卡住。详情见电脑上的 ~/.linkshell/host.log");
            }
            throw error;
          });
        target.config = toConfigOptions(response);
        this.rememberModels(target.config, false);
        this.remoteConfigFingerprints.set(nativeId, this.optionsFingerprint(this.probeDir(cwd)));
        target.loaded = true;
      }
      // The session keeps the settings it ran with on the computer, except where
      // the phone chose otherwise while the desktop had it — and never re-applies an old
      // transcript's model after the user switched providers.
      const observed = this.observed.get(nativeId) ?? {};
      const providerReset = this.providerResetSessions.delete(nativeId);
      const kept = Object.fromEntries(
        target.config
          .flatMap((option) => [
            [option.id, providerReset && option.category === "model" ? undefined : observedValue(option, observed)],
          ])
          .filter(([, value]) => value !== undefined),
      );
      const pending = this.pendingConfig(nativeId);
      // Each change can take seconds (Claude may ask its service); all of them must still fit,
      // with the resume, in the device's 60 s. One that doesn't is left as it was, and said so.
      for (const [optionId, value] of Object.entries({ ...kept, ...pending } as Record<string, string>)) {
        const option = target.config.find((entry) => entry.id === optionId);
        if (option && option.current !== value && option.values.some((entry) => entry.value === value)) {
          const left = deadline - Date.now();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${Math.round(Math.max(0, left) / 1000)} s`)), Math.max(0, left)); });
          await Promise.race([super.setConfig(nativeId, optionId, value), late])
            .catch((error: unknown) => {
              this.host?.log(`[claude] couldn't apply ${optionId}: ${String(error)}`);
              // The settings shown next are what Claude runs with; this says why the choice isn't among them.
              this.emit(nativeId, { sessionUpdate: "ls_notice", level: "warning", title: "没能应用之前选的设置", detail: `${option.name} 仍是 Claude 原来的设置，可以再选一次。` });
            })
            .finally(() => clearTimeout(timer));
        }
      }
      if (Object.keys(pending).length) this.host?.state(this.id, nativeId).set("pendingConfig", "{}");
      this.beginTranscriptStream(nativeId);
      this.setWriter(nativeId, "remote");
      this.setMode(nativeId, "remote");
      handoffComplete = true;
      // From here Claude asks over ACP, in the phone's own question cards.
      await this.reportQuestions(nativeId);
      this.emitConfig(nativeId, target);
    } catch (error) {
      if (!handoffComplete && this.modes.get(nativeId) !== "remote") {
        tail?.resumeSkipping(() => false);
      }
      throw error;
    }
    if (alsoOpenIn) {
      // That Claude keeps its own copy of the conversation and can't be told about this one.
      this.emit(
        nativeId,
        alsoOpenIn === "app"
          ? {
              sessionUpdate: "ls_notice",
              level: "info",
              title: "已在手机上接着做",
              detail: "这个会话在 Claude 桌面 App 里也开着：App 要重启后才会显示手机上的消息。",
            }
          : {
              sessionUpdate: "ls_notice",
              level: "info",
              title: "已在手机上接着做",
              detail: `这个会话在电脑终端里也开着：那边要重新打开才会显示手机上的消息（用 linkshell claude --resume ${nativeId} 打开，之后可以随时接力）。`,
            },
      );
    }
    this.startWatch();
  }

  private startWatch(): void {
    this.remoteWatch ??= setInterval(() => {
      // Process inspection can outlast the poll interval. Two simultaneous
      // checks must not both take over and send the same queued prompt.
      this.remoteWatchRun ??= this.watchRemoteSessions()
        .catch((error: unknown) => this.host?.log(`[claude] session watch: ${String(error)}`))
        .finally(() => { this.remoteWatchRun = undefined; });
    }, this.holderCheckMs);
    this.remoteWatch.unref?.();
  }

  private maybeStopWatch(): void {
    if (this.tails.size > 0 || this.tasks.size > 0 || this.waiting.size > 0 || this.modes.size > 0) return;
    if (this.remoteWatch) {
      clearInterval(this.remoteWatch);
      this.remoteWatch = undefined;
    }
  }

  /**
   * Agents Claude started in the background run inside that Claude's process. With no Claude
   * holding the session any more (it exited, or was closed with agents still out), those agents
   * are gone and their notification never comes: their call would stay working for ever. What
   * they got to is unknown; the call ends failed (as a killed agent's does) and its turn ends with
   * that reason. Only once their own transcript has been quiet a while, so a holder record caught
   * mid-rewrite can't end a live one, and only where Claude keeps holder records at all.
   */
  private settleLostAgents(nativeId: string): void {
    const agents = this.backgroundAgents.get(nativeId);
    const activity = this.activity.get(nativeId);
    // Those a sub-agent started run in the same process, and go with it the same way.
    const nested = activity?.openNestedAgents() ?? [];
    if ((!agents?.size && nested.length === 0) || this.modes.get(nativeId) === "remote" || this.host?.desktop(this.id, nativeId)) return;
    if (!this.hasHolderRecords() || this.holdersOf(nativeId).length > 0) return;
    const store = this.host?.state(this.id, nativeId);
    const gone = store ? lostAgents(store) : new Set<string>();
    const now = Date.now();
    const quiet = (written: number | undefined) => written === undefined || now - written >= LOST_AGENT_QUIET_MS;
    const lose = (call: string, detail: ReturnType<typeof lostSpawnDetail>, parent?: string) => {
      gone.add(call);
      store?.set(LOST_AGENTS, JSON.stringify([...gone]));
      this.host?.update(this.id, nativeId, { sessionUpdate: "tool_call_update", toolCallId: call, status: "failed", ...(parent ? { parentToolCallId: parent } : {}), ...(detail ? { detail } : {}) });
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_turn", state: "ended", parentToolCallId: call, stopReason: "unknown" });
    };
    for (const call of [...(agents ?? [])]) {
      if (activity?.follows(call) || !quiet(activity?.lastWritten(call))) continue;
      const detail = lostSpawnDetail(agents!, call);
      agents!.delete(call);
      lose(call, detail);
    }
    for (const { call, parent } of nested) {
      // Already ended on an earlier pass or before a restart: only stop following it.
      if (gone.has(call)) { activity!.dropNestedAgent(call); continue; }
      // Its own transcript, or before it has one, the sub-agent's that started it.
      if (!quiet(activity!.lastWritten(call) ?? activity!.lastWritten(parent))) continue;
      lose(call, activity!.dropNestedAgent(call), parent);
    }
  }

  private holdersOf(nativeId: string): SessionHolder[] {
    if (this.tickHolders) return this.tickHolders.get(nativeId) ?? [];
    return sessionHolders(this.configDir, nativeId);
  }

  /**
   * Whether the Claudes that have the session open are in a turn. Their own
   * word comes first: "busy" or "waiting" is a turn however long the transcript
   * has been quiet (a long command, a permission prompt, agents left working in
   * the background), and so is a word this driver doesn't know. Only "idle"
   * frees the session. The transcript's last message, with its quiet window,
   * decides for a Claude that doesn't say (see turnInProgress).
   */
  private holdersWorking(holders: SessionHolder[], path: string): boolean {
    switch (holdersActivity(holders)) {
      case "waiting":
      case "busy":
        return true;
      case "idle": {
        // The record can lag the transcript by a write: a turn begun after it was last written is newer than its "idle".
        const saidAt = Math.max(...holders.map((holder) => holder.statusAt ?? 0));
        return statSync(path).mtimeMs > saidAt && turnInProgress(path, this.busyWindowMs);
      }
      default:
        return turnInProgress(path, this.busyWindowMs);
    }
  }

  /**
   * A session driven from a device that another Claude wrote to (the desktop
   * app, or a `claude` in a terminal, continued it): that process has the
   * conversation now, so stop writing to it and follow what it does instead.
   */
  taskOutput(nativeId: string, taskId: string, before: number | undefined, limit: number) {
    return this.tasks.get(nativeId)?.output(nativeId, taskId, before, limit);
  }

  /**
   * Claude's own per-task stop (`_session/async_task/stop`) is offered only to
   * JetBrains AIR, so the shell is ended the way Claude's TaskStop ends it: its
   * process group. That group is found by the task's output file (the shell's
   * stdout) and must belong to a Claude process that has this session open.
   */
  async stopTask(nativeId: string, taskId: string): Promise<void> {
    const tasks = this.tasks.get(nativeId);
    const task = tasks?.records.get(taskId);
    if (!tasks || !task) throw RpcError.app("not_found", "这个后台任务已经不在运行列表里");
    const file = tasks.file(nativeId, taskId);
    if (!file || !task.canStop) throw RpcError.app("not_supported", "这个任务不能在 LinkShell 中停止");
    const parents = new Set((await sessionHoldersAsync(this.configDir, nativeId)).map((holder) => holder.pid));
    if (parents.size === 0 || !(await stopTaskGroup(file, parents))) throw RpcError.app("busy", "没找到这个任务的进程，它可能已经结束了");
    tasks.stopped(taskId);
  }

  private async watchRemoteSessions(): Promise<void> {
    if (this.tails.size === 0 && this.tasks.size === 0 && this.waiting.size === 0 && this.modes.size === 0) {
      this.maybeStopWatch();
      return;
    }
    // Snapshot holder files once per tick asynchronously so `/bin/ps` never stalls the Host event loop.
    this.tickHolders = await allSessionHoldersAsync(this.configDir);
    this.tickPsLines = undefined;
    const now = Date.now();
    try {
      for (const nativeId of this.tails.keys()) {
        if (this.modes.get(nativeId) === "remote") continue;
        const cwd = this.sessions.get(nativeId)?.cwd ?? "";
        const holders = this.holdersOf(nativeId);
        // Skip heavy disk + process checks for idle sessions whose transcript did not move since last tick.
        if (holders.length === 0 && !this.host?.desktop(this.id, nativeId) && this.reportedStates.get(nativeId) === "idle") {
          const path = findTranscript(this.configDir, nativeId, cwd);
          if (path) {
            try {
              const st = statSync(path);
              const cached = this.watchCache.get(nativeId);
              if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && now - cached.checkedAt < 15_000) {
                continue;
              }
              this.watchCache.set(nativeId, { mtimeMs: st.mtimeMs, size: st.size, checkedAt: now });
            } catch {
              // Transcript vanished; fall through to discoveredState.
            }
          }
        }
        const state = await this.discoveredState(nativeId, cwd);
        if (this.modes.get(nativeId) !== "remote") {
          this.reportState(nativeId, state);
          await this.reportQuestions(nativeId);
        }
      }
      for (const [nativeId, tasks] of this.tasks) {
        const activity = this.activity.get(nativeId);
        if (![...tasks.records.values()].some((task) => task.state === "running") && !activity?.hasRunningTeammates()) continue;
        if (this.modes.get(nativeId) === "remote" && this.sessions.get(nativeId)?.loaded) continue;
        if (this.holdersOf(nativeId).length === 0) {
          tasks.lostHolder();
          activity?.lostHolder();
        }
      }
      for (const nativeId of this.backgroundAgents.keys()) this.settleLostAgents(nativeId);
      for (const nativeId of [...this.waiting.keys()]) await this.sendWaiting(nativeId).catch(() => {});
      for (const nativeId of this.modes.keys()) await this.reconcileDesktopWriter(nativeId);
      // Pick up settings, account, shell env and CLI changes for attached sessions automatically.
      const configReload = this.maybeReloadForProviderConfig();
      if (configReload) await configReload;
      const staleDirs = new Set<string>();
      for (const nativeId of this.tails.keys()) {
        const session = this.sessions.get(nativeId);
        if (!session) continue;
        const dir = this.probeDir(session.cwd);
        const fingerprint = this.optionsFingerprint(dir);
        if (this.modes.get(nativeId) === "remote") {
          const loadedFingerprint = this.remoteConfigFingerprints.get(nativeId);
          if (loadedFingerprint && loadedFingerprint !== fingerprint) {
            await this.refreshStaleRemoteSession(nativeId);
          }
        } else {
          const cached = this.optionsCache.get(dir);
          if (cached && cached.fingerprint !== fingerprint) staleDirs.add(dir);
        }
      }
      for (const dir of staleDirs) {
        void this.loadTemplate(dir);
      }
    } finally {
      this.tickHolders = undefined;
      this.tickPsLines = undefined;
      this.reportUnknowns();
    }
  }

  /** Input can beat the watcher after a desktop resume; all callers await the same handoff. */
  private reconcileDesktopWriter(nativeId: string): Promise<void> {
    const pending = this.desktopResumes.get(nativeId);
    if (pending) return pending;
    if (this.modes.get(nativeId) !== "remote" || this.host?.desktop(this.id, nativeId)
      || !this.tails.get(nativeId)?.writtenMeanwhile(writtenByAnotherClaude)) return Promise.resolve();
    const handoff = this.leaveRemote(nativeId, true).then(() => {
      this.emit(nativeId, {
        sessionUpdate: "ls_notice",
        level: "info",
        title: "电脑上继续了这个会话",
        detail: "这里转为实时显示电脑上的进展；再发消息会重新接管。",
      });
    }).finally(() => { this.desktopResumes.delete(nativeId); });
    this.desktopResumes.set(nativeId, handoff);
    return handoff;
  }

  /**
   * Takes the API settings of the Claude that has the session open on the
   * computer, when they differ from what the host's Claude would use (see
   * routing.ts): the device's turns then reach the same API, wherever the user
   * pointed that Claude. Unreadable (Windows) or no such Claude: the host's own.
   */
  private async followHolder(nativeId: string): Promise<void> {
    if (process.platform === "win32") return;
    const recorded = (await this.foreignHolders(nativeId)).map((holder) => holder.pid);
    const pids = recorded.length > 0 || this.hasHolderRecords() ? recorded : await this.commandLineHolders(nativeId);
    for (const pid of new Set(pids)) {
      const env = await processEnv(pid);
      if (!env) continue;
      const args = await this.readHolderArgs(pid);
      const routing = routingFrom(env, this.env, args ? modelArgument(args) : undefined);
      if (!routing) {
        this.routes.delete(nativeId);
        return;
      }
      this.routes.set(nativeId, routing);
      // The address only: the rest can be credentials.
      let api = "its provider";
      try {
        if (routing.ANTHROPIC_BASE_URL) api = new URL(routing.ANTHROPIC_BASE_URL).host;
      } catch {}
      const model = routing.ANTHROPIC_MODEL ? `, model ${routing.ANTHROPIC_MODEL}` : "";
      this.host?.log(`[claude] ${nativeId}: using the API of the Claude that has it open (pid ${pid}, ${api}${model})`);
      return;
    }
  }

  private storedLaunchPolicy(nativeId: string): ClaudeLaunchPolicy | undefined {
    return deserializeLaunchPolicy(this.host?.state(this.id, nativeId).get(LAUNCH_POLICY_STATE_KEY));
  }

  private persistLaunchPolicy(nativeId: string, policy: ClaudeLaunchPolicy): void {
    this.host?.state(this.id, nativeId).set(LAUNCH_POLICY_STATE_KEY, serializeLaunchPolicy(policy));
  }

  private async readHolderArgs(pid: number): Promise<string[] | undefined> {
    return readProcessArgs(pid);
  }

  private async detectHolderLaunchPolicy(nativeId: string, cwd: string): Promise<ClaudeLaunchPolicy | undefined> {
    if (process.platform === "win32") return undefined;
    const recorded = (await this.foreignHolders(nativeId)).map((holder) => holder.pid);
    const pids = recorded.length > 0 || this.hasHolderRecords() ? recorded : await this.commandLineHolders(nativeId);
    for (const pid of new Set(pids)) {
      const args = await this.readHolderArgs(pid);
      if (!args) continue;
      const policy = parseClaudeLaunchPolicy(args, { cwd: cwd || undefined, stopAtPositional: true });
      if (!isEmptyLaunchPolicy(policy)) return policy;
    }
    return undefined;
  }

  private async resolveLaunchPolicy(nativeId: string, cwd: string, hasDesktopController: boolean): Promise<ClaudeLaunchPolicy | undefined> {
    const stored = this.storedLaunchPolicy(nativeId);
    if (hasDesktopController) {
      if (stored) return stored;
      // Never persist best-effort `ps` heuristics into SQLite; only authoritative desktopLaunch args persist.
      return this.detectHolderLaunchPolicy(nativeId, cwd);
    }
    // Unmanaged holder: inspect its live argv first so newly added CLI restrictions cannot be bypassed,
    // without persisting heuristic `ps` parses that could permanently poison the session after exit.
    const detected = await this.detectHolderLaunchPolicy(nativeId, cwd);
    if (detected) return detected;
    return stored;
  }

  private async hasLiveDesktopHolder(nativeId: string): Promise<boolean> {
    const foreign = await this.foreignHolders(nativeId);
    if (foreign.length > 0) return true;
    if (!this.hasHolderRecords() && (await this.tuiProcessHolds(nativeId))) return true;
    return false;
  }

  private async waitForNoLiveHolders(nativeId: string, waitMs = 1500): Promise<boolean> {
    if (!(await this.hasLiveDesktopHolder(nativeId))) return true;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (!(await this.hasLiveDesktopHolder(nativeId))) return true;
    }
    return false;
  }

  /** What opens the session in the adapter, with API routing and launch-policy restrictions applied. */
  private routedMeta(nativeId: string, policy?: ClaudeLaunchPolicy): Record<string, unknown> {
    const base = this.sessionMeta() as { _meta?: { claudeCode?: Record<string, unknown>; additionalRoots?: string[] } };
    const env = this.routes.get(nativeId);
    const policyMeta = launchPolicyResumeMeta(policy);
    if (!env && !policyMeta.claudeCodeOptions && !policyMeta.additionalRoots?.length) return base;

    const existingClaudeCode = base._meta?.claudeCode ?? {};
    const existingOptions =
      existingClaudeCode.options && typeof existingClaudeCode.options === "object" && !Array.isArray(existingClaudeCode.options)
        ? (existingClaudeCode.options as Record<string, unknown>)
        : {};
    const mergedOptions: Record<string, unknown> = {
      ...existingOptions,
      ...(policyMeta.claudeCodeOptions ?? {}),
      ...(env ? { env } : {}),
    };
    const nextMeta: Record<string, unknown> = {
      ...base._meta,
      ...(Object.keys(existingClaudeCode).length > 0 || Object.keys(mergedOptions).length > 0
        ? {
            claudeCode: {
              ...existingClaudeCode,
              ...(Object.keys(mergedOptions).length > 0 ? { options: mergedOptions } : {}),
            },
          }
        : {}),
      ...(policyMeta.additionalRoots?.length
        ? { additionalRoots: [...new Set([...(base._meta?.additionalRoots ?? []), ...policyMeta.additionalRoots])] }
        : {}),
    };
    return { ...base, _meta: nextMeta };
  }

  /** Running Claude processes on this session that this host didn't start. */
  private async foreignHolders(nativeId: string): Promise<SessionHolder[]> {
    const foreign: SessionHolder[] = [];
    for (const holder of this.holdersOf(nativeId)) {
      // The adapter's own Claude process is a child of this host.
      if (!(await descendsFrom(holder.pid, process.pid))) foreign.push(holder);
    }
    return foreign;
  }

  /** Hands the session back: stop remote driving and resume following the transcript. */
  private async leaveRemote(nativeId: string, handedOver = false): Promise<void> {
    if (this.modes.get(nativeId) !== "remote") return;
    const state = this.sessions.get(nativeId);
    if (state?.turnActive) {
      await super.cancel(nativeId).catch(() => {});
      const deadline = Date.now() + 5000;
      while (state.turnActive && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // ACP-streamed replies are filtered out of the transcript tail. Before
    // detach clears config, retain the actual selection for a same-API resume.
    const model = state?.config.find((option) => option.category === "model")?.current;
    if (model && !this.providerResetSessions.has(nativeId)) {
      this.observed.set(nativeId, { ...this.observed.get(nativeId), model });
    }
    await super.detach(nativeId);
    this.endTranscriptStream(nativeId);
    this.setMode(nativeId, "idle", handedOver);
    // What the remote turns wrote was already streamed live; anything another
    // Claude wrote in between (it was reopened on the computer) is new.
    this.tails.get(nativeId)?.resumeSkipping(() => false);
  }

  private beginTranscriptStream(nativeId: string): void {
    const now = Date.now();
    const windows = (this.streamedTranscripts.get(nativeId) ?? []).filter((entry) => entry.until === Infinity || now - entry.until < 60_000);
    windows.push({ from: now, closedAt: Infinity, until: Infinity, ids: new Set(), agentMessageIds: new Set(), userTexts: new Set() });
    if (windows.length > 8) windows.splice(0, windows.length - 8);
    this.streamedTranscripts.set(nativeId, windows);
  }

  private endTranscriptStream(nativeId: string): void {
    const window = this.streamedTranscripts.get(nativeId)?.at(-1);
    if (window?.until === Infinity) {
      const now = Date.now();
      window.closedAt = now;
      window.until = now + LATE_FLUSH_GRACE_MS;
    }
  }

  private recordStreamedUpdate(nativeId: string, update: SessionUpdate): void {
    const window = this.streamedTranscripts.get(nativeId)?.at(-1);
    if (!window || window.until !== Infinity) return;
    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk" ||
      update.sessionUpdate === "ls_message"
    ) {
      if (update.messageId) {
        window.ids.add(update.messageId);
        if (update.sessionUpdate !== "ls_message" || update.role !== "user") {
          window.agentMessageIds.add(update.messageId);
        }
      }
    } else if (update.sessionUpdate === "user_message_chunk") {
      if (update.messageId) window.ids.add(update.messageId);
      if (update.content.type === "text") {
        const normalized = update.content.text.replace(/\s+/g, " ").trim();
        if (normalized) window.userTexts.add(normalized);
      }
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      window.ids.add(update.toolCallId);
    }
  }

  private isStreamedTranscriptLine(nativeId: string, line: string, result: { updates: SessionUpdate[]; ts?: number }): boolean {
    const windows = this.streamedTranscripts.get(nativeId);
    if (!windows?.length) return false;
    let uuid: string | undefined;
    let messageId: string | undefined;
    const toolIds: string[] = [];
    try {
      const parsed = JSON.parse(line) as {
        uuid?: unknown;
        message?: { id?: unknown; content?: unknown };
      };
      if (typeof parsed.uuid === "string" && parsed.uuid) uuid = parsed.uuid;
      if (typeof parsed.message?.id === "string" && parsed.message.id) messageId = parsed.message.id;
      if (Array.isArray(parsed.message?.content)) {
        for (const block of parsed.message.content as Record<string, unknown>[]) {
          if (block?.type === "tool_use" && typeof block.id === "string") toolIds.push(block.id);
          else if (block?.type === "tool_result" && typeof block.tool_use_id === "string") toolIds.push(block.tool_use_id);
        }
      }
    } catch {
      // Malformed line is handled by transcriptLine.
    }
    const userTexts = result.updates.flatMap((update) =>
      update.sessionUpdate === "user_message_chunk" && update.content.type === "text"
        ? [update.content.text.replace(/\s+/g, " ").trim()]
        : [],
    ).filter(Boolean);
    const hasAgentBody = result.updates.some(
      (update) =>
        update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk" ||
        update.sessionUpdate === "tool_call",
    );
    for (const window of windows) {
      if (uuid && window.ids.has(uuid)) return true;
      if (messageId && window.ids.has(messageId)) return true;
      if (toolIds.length > 0 && toolIds.every((id) => window.ids.has(id))) return true;
      if (result.ts === undefined) continue;
      if (result.ts >= window.from && result.ts <= window.closedAt) return true;
      if (result.ts > window.closedAt && result.ts <= window.until) {
        if (userTexts.length > 0) {
          if (userTexts.every((text) => window.userTexts.has(text))) return true;
          window.externalTurnAfterClose = true;
          continue;
        }
        if (hasAgentBody && (window.externalTurnAfterClose || (messageId && window.agentMessageIds.size > 0))) continue;
        return true;
      }
    }
    return false;
  }

  /**
   * With no `linkshell claude` terminal to ask: another Claude (the desktop
   * app, a `claude` in some terminal) that has the session open, and whether
   * it is in the middle of a turn. It can't be made to step aside, and it won't
   * show what a device does until it is reopened; a device continues the
   * session all the same, once that turn is over.
   */
  private async elsewhere(nativeId: string): Promise<{ where: "app" | "terminal"; working: boolean } | undefined> {
    if (this.modes.get(nativeId) === "remote" || this.host?.desktop(this.id, nativeId)) return undefined;
    const path = findTranscript(this.configDir, nativeId, this.sessions.get(nativeId)?.cwd ?? "");
    if (!path) return undefined;
    // Claude's own record of who has the session open.
    const holders = await this.foreignHolders(nativeId);
    if (holders.length > 0) {
      const where = holders.some((holder) => !isDesktopApp(holder)) ? "terminal" : "app";
      return { where, working: this.holdersWorking(holders, path) };
    }
    if (this.hasHolderRecords()) return undefined;
    // An older Claude keeps no such record: its command line, or a transcript it wrote moments ago, is the sign.
    if (await this.tuiProcessHolds(nativeId)) return { where: "terminal", working: turnInProgress(path, this.busyWindowMs) };
    const justWritten = Date.now() - statSync(path).mtimeMs < Math.min(this.busyWindowMs, 60_000);
    return justWritten && this.writer(nativeId) === undefined && turnInProgress(path, this.busyWindowMs) ? { where: "terminal", working: true } : undefined;
  }

  private async tuiProcessHolds(nativeId: string): Promise<boolean> {
    return (await this.commandLineHolders(nativeId)).length > 0;
  }

  /** Whether this Claude records who has which session open (see holders.ts). */
  private hasHolderRecords(): boolean {
    return existsSync(join(this.configDir, "sessions"));
  }

  /** Processes with the session on their command line (`claude --resume <id>`): how an older Claude shows it. */
  private async commandLineHolders(nativeId: string, fresh = false): Promise<number[]> {
    try {
      let lines = fresh ? undefined : this.tickPsLines;
      if (!lines) {
        // -ww: never truncate; the session id is at the end of long command lines.
        const { stdout } = await execFileAsync("/bin/ps", ["-Aww", "-o", "pid=,command="], { timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
        lines = stdout.split("\n");
        if (this.tickHolders && !fresh) this.tickPsLines = lines;
      }
      const pids: number[] = [];
      for (const line of lines) {
        if (!line.includes(nativeId) || line.includes("claude-agent-acp")) continue;
        const pid = Number(line.trim().split(/\s+/, 1)[0]);
        if (Number.isInteger(pid) && pid !== process.pid) pids.push(pid);
      }
      return pids;
    } catch {
      return [];
    }
  }

  /**
   * An MCP call's page, where its tool has one: every update carrying the
   * call's detail says it, or a later one would take the page away again.
   */
  private withPage(nativeId: string, update: SessionUpdate): SessionUpdate {
    if ((update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") || update.detail?.type !== "mcp" || update.detail.app) return update;
    const app = this.mcpApps.page(nativeId, update.toolCallId, update.detail, update.parentToolCallId);
    return app ? { ...update, detail: { ...update.detail, app } } : update;
  }

  /** Mirrors remote progress to the terminal that stepped aside. */
  protected override emit(nativeId: string, update: SessionUpdate): void {
    if (this.acpAgentCopy(nativeId, update)) return;
    update = this.withPage(nativeId, update);
    this.recordStreamedUpdate(nativeId, update);
    super.emit(nativeId, update);
    if (this.modes.get(nativeId) !== "remote") return;
    const desktop = this.host?.desktop(this.id, nativeId);
    if (!desktop) return;
    if (update.sessionUpdate === "tool_call") desktop.activity(`  ↳ ${update.title}`);
    else if (update.sessionUpdate === "user_message_chunk" && update.content.type === "text") {
      desktop.activity(`📱 ${update.content.text.split("\n")[0]!.slice(0, 160)}`);
    } else if (update.sessionUpdate === "ls_turn" && update.state === "ended") desktop.activity("   (回合结束)");
  }
}

/**
 * The option value for a model id from a transcript ("claude-opus-5-5"):
 * "default" when that's what default resolves to, else the entry with that
 * name ("Opus 5.5").
 */
/**
 * A closing Claude process writes its exit record (last prompt, title, cost)
 * after the adapter has deleted the transcript, bringing the file back. Removes
 * it again for a while after a delete.
 */
/**
 * The directory of the session whose transcript is at `path`, when that is
 * not the project folder of `cwd`: Claude moved the session. Undefined when it
 * hasn't moved, or the transcript names no directory that files there.
 */
function movedTo(path: string, cwd: string): string | undefined {
  return basename(dirname(path)) === encodeProjectDir(cwd) ? undefined : transcriptCwd(path);
}

function sweepTranscript(path: string, forMs = 15_000): void {
  const sessionDir = path.replace(/\.jsonl$/, "");
  const until = Date.now() + forMs;
  const sweep = () => {
    for (const target of [path, sessionDir]) {
      if (existsSync(target)) rmSync(target, { recursive: true, force: true });
    }
    if (Date.now() < until) setTimeout(sweep, 250).unref();
  };
  sweep();
}

function mergeMetaObjects(
  base: Record<string, unknown> | undefined,
  extra: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(base ?? {}), ...(extra ?? {}) };
  const baseClaude =
    base?.claudeCode && typeof base.claudeCode === "object" && !Array.isArray(base.claudeCode)
      ? (base.claudeCode as Record<string, unknown>)
      : undefined;
  const extraClaude =
    extra?.claudeCode && typeof extra.claudeCode === "object" && !Array.isArray(extra.claudeCode)
      ? (extra.claudeCode as Record<string, unknown>)
      : undefined;
  if (baseClaude && extraClaude) {
    const baseOpts =
      baseClaude.options && typeof baseClaude.options === "object" && !Array.isArray(baseClaude.options)
        ? (baseClaude.options as Record<string, unknown>)
        : undefined;
    const extraOpts =
      extraClaude.options && typeof extraClaude.options === "object" && !Array.isArray(extraClaude.options)
        ? (extraClaude.options as Record<string, unknown>)
        : undefined;
    merged.claudeCode = {
      ...baseClaude,
      ...extraClaude,
      ...(baseOpts || extraOpts ? { options: { ...(baseOpts ?? {}), ...(extraOpts ?? {}) } } : {}),
    };
  }
  const baseRoots = Array.isArray(base?.additionalRoots)
    ? base.additionalRoots.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  const extraRoots = Array.isArray(extra?.additionalRoots)
    ? extra.additionalRoots.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  if (baseRoots && extraRoots) {
    merged.additionalRoots = [...new Set([...baseRoots, ...extraRoots])];
  }
  return merged;
}

/** The value of a setting that matches what the session was seen running with, if it says. */
function observedValue(option: SessionConfigOption, observed: ObservedSettings): string | undefined {
  if (option.category === "model") return observed.model ? matchModel(option, observed.model) : undefined;
  if (option.category === "mode") return observed.mode;
  if (option.id === "effort" || option.category === "effort") return observed.effort;
  if (option.id === "fast") return observed.fast === undefined ? undefined : observed.fast ? "on" : "off";
  return undefined;
}

export function matchModel(option: SessionConfigOption, modelId: string): string | undefined {
  if (option.values.some((value) => value.value === modelId)) return modelId;
  // A provider's own models are often shown by their ids (CC Switch sets each
  // ANTHROPIC_DEFAULT_*_MODEL_NAME to the id): "fable" named "claude-fable-5.2".
  const named = option.values.find((value) => value.value !== "default" && value.name === modelId);
  if (named) return named.value;
  // API replies omit context-window hints like "[1m]" / "-1m" that custom picker
  // rows keep ("claude-sonnet-5.6" vs "claude-sonnet-5.6[1m]").
  const stripHint = (id: string) => id.trim().toLowerCase().replace(/\[\d+m\]$/i, "").replace(/-\d+m$/i, "");
  const bare = stripHint(modelId);
  const byBare = option.values.find((value) => value.value !== "default" && (stripHint(value.value) === bare || stripHint(value.name) === bare));
  if (byBare) return byBare.value;
  const parts = modelId.replace(/^claude-/, "").replace(/-\d{8}$/, "").split("-");
  const family = parts.shift();
  if (!family || parts.length === 0) return undefined;
  const name = `${family[0]!.toUpperCase()}${family.slice(1)} ${parts.join(".")}`;
  const byDefault = option.values.find((value) => value.value === "default" && (value.description === name || stripHint(value.description ?? "") === bare));
  if (byDefault) return byDefault.value;
  return option.values.find((value) => value.name === name)?.value;
}

/** Terminates a detached side-chat process group cleanly so orphaned grandchildren cannot leak. */
function killDetachedProcess(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    try {
      child.kill();
    } catch {
      // Already exited.
    }
    return;
  }
  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // Already exited.
      }
    }
  };
  signalGroup("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) signalGroup("SIGKILL");
  }, 2_000);
  timer.unref?.();
  child.once("exit", () => clearTimeout(timer));
}

/** Per-process serialization queue for Claude SDK CLAUDE_CONFIG_DIR mutations (fork/rename). */
let claudeSdkOpQueue: Promise<unknown> = Promise.resolve();

/** Runs Claude SDK session mutations in a serialized child Node process with explicit CLAUDE_CONFIG_DIR env. */
async function runClaudeSdkOp<T = Record<string, unknown>>(
  configDir: string,
  env: NodeJS.ProcessEnv,
  op: "fork" | "rename",
  payload: Record<string, unknown>,
): Promise<T> {
  const run = async (): Promise<T> => {
    const sdkUrl = pathToFileURL(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk")).href;
    const script = `
      const { forkSession, renameSession } = await import(process.argv[1]);
      const op = process.argv[2];
      const arg = JSON.parse(process.argv[3]);
      if (op === "fork") {
        const res = await forkSession(arg.nativeId, { dir: arg.dir, upToMessageId: arg.upToMessageId });
        process.stdout.write(JSON.stringify(res));
      } else if (op === "rename") {
        await renameSession(arg.nativeId, arg.title);
        process.stdout.write("{}");
      }
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script, sdkUrl, op, JSON.stringify(payload)],
      {
        env: { ...env, CLAUDE_CONFIG_DIR: configDir },
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
    );
    return JSON.parse(stdout || "{}") as T;
  };
  const next = claudeSdkOpQueue.then(run, run);
  claudeSdkOpQueue = next.then(() => undefined, () => undefined);
  return next;
}
