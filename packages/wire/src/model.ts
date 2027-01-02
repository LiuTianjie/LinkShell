import { z } from "zod";
import { asyncQuestionSchema } from "./async-questions.js";
import { workflowAgentStateSchema, workflowSchema } from "./workflow.js";
import { toolCallContentSchema } from "./content.js";

/**
 * How far LinkShell can take a given agent. The UI renders capabilities from
 * this instead of guessing:
 * - multi_client: desktop TUI and remote devices are live clients of one agent
 *   server (Codex app-server, OpenCode server).
 * - handoff: the native TUI owns the session on the desktop; a remote device can
 *   take it over and the session continues headlessly under the same id.
 * - remote: structured control only; the desktop uses LinkShell's own UI.
 * - terminal: PTY only.
 */
export const agentTierSchema = z.enum(["multi_client", "handoff", "remote", "terminal"]);
export type AgentTier = z.infer<typeof agentTierSchema>;

export const agentCapabilitiesSchema = z.object({
  interrupt: z.boolean(),
  /** Inject a message into a running turn instead of queueing it. */
  steer: z.boolean(),
  permissions: z.boolean(),
  images: z.boolean(),
  audio: z.boolean().optional(),
  embeddedContext: z.boolean().optional(),
  /** Host-managed ACP settings and optional protocol features. */
  acp: z.boolean().optional(),
  /**
   * The agent forks sessions itself, keeping everything it knew. Every agent's
   * sessions can be forked: without this (or from a single reply, where the
   * agent only forks whole sessions) LinkShell makes the fork — the new session
   * shows the conversation and its agent is told it as text.
   */
  fork: z.boolean(),
  /** The agent has a side conversation of its own (`sessions.side`). Absent from older hosts. */
  side: z.boolean().optional(),
  /** The host can list, show and call the session's MCP Apps (`mcp.*`). Absent from older hosts (where only Codex had them). */
  mcpApps: z.boolean().optional(),
  models: z.boolean(),
  modes: z.boolean(),
});
export type AgentCapabilities = z.infer<typeof agentCapabilitiesSchema>;

/**
 * How the agent authenticates on this machine, as the agent itself reports it
 * (e.g. `claude auth status`, `codex login status`). LinkShell never handles
 * the credentials; it runs agents with the user's own environment and config.
 */
export const agentAuthSchema = z.object({
  state: z.enum(["ok", "missing", "unknown"]),
  /** e.g. "claude.ai", "api_key", "oauth_token", "chatgpt", "bedrock". */
  method: z.string().optional(),
  /** What the user should do when state is "missing". */
  hint: z.string().optional(),
});
export type AgentAuth = z.infer<typeof agentAuthSchema>;

export const agentInfoSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  tier: agentTierSchema,
  installed: z.boolean(),
  version: z.string().optional(),
  /** Human-readable reason when the agent is installed but unusable. */
  problem: z.string().optional(),
  auth: agentAuthSchema.optional(),
  capabilities: agentCapabilitiesSchema,
});
export type AgentInfo = z.infer<typeof agentInfoSchema>;

/**
 * Who is driving a handoff session right now: the desktop's native UI, this
 * host on behalf of a device, or nobody (either side can continue).
 */
export const sessionDriverSchema = z.enum(["desktop", "remote", "none"]);
export type SessionDriver = z.infer<typeof sessionDriverSchema>;

export const sessionStateSchema = z.enum(["idle", "running", "waiting", "error", "offline", "unknown"]);
export type SessionState = z.infer<typeof sessionStateSchema>;

export const toolKindSchema = z.enum([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]).catch("other");
export type ToolKind = z.infer<typeof toolKindSchema>;

export const permissionOptionSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]),
});
export type PermissionOption = z.infer<typeof permissionOptionSchema>;

/** What a running session is doing right now, for list rows. Live only. */
export const sessionActivitySchema = z.object({
  kind: z.enum(["thinking", "responding", "tool"]),
  title: z.string().optional(),
  toolKind: toolKindSchema.optional(),
});
export type SessionActivity = z.infer<typeof sessionActivitySchema>;

/** The oldest unanswered permission request, so lists can offer approval inline. Live only. */
/**
 * Something the agent asks the user rather than asks permission for: a choice
 * among options, several of them, or something to type (Claude's
 * AskUserQuestion, Codex's request_user_input, an MCP server's form).
 */
export const questionOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
  preview: z.string().optional(),
});
export type QuestionOption = z.infer<typeof questionOptionSchema>;

export const questionSchema = z.object({
  id: z.string(),
  constraints: z.object({
    type: z.enum(["string", "number", "integer", "boolean", "array"]),
    minimum: z.number().optional(), maximum: z.number().optional(),
    minLength: z.number().int().nonnegative().optional(), maxLength: z.number().int().nonnegative().optional(),
    minItems: z.number().int().nonnegative().optional(), maxItems: z.number().int().nonnegative().optional(),
    pattern: z.string().optional(), format: z.string().optional(),
  }).optional(),
  defaults: z.array(z.string()).optional(),
  /** A short label for the question ("Auth method"). */
  header: z.string().optional(),
  text: z.string(),
  /** `choice`: one of `options`; `choices`: any number of them; `text`: typed. */
  kind: z.enum(["choice", "choices", "text"]),
  options: z.array(questionOptionSchema).optional(),
  /** With options: an answer of the user's own can be typed instead of, or beside, a pick. */
  other: z.boolean().optional(),
  /** What is typed shouldn't be shown (a token). */
  secret: z.boolean().optional(),
  required: z.boolean().optional(),
});
export type Question = z.infer<typeof questionSchema>;

export const questionAnswerSchema = z.object({
  id: z.string(),
  /** The values picked (`choice`: at most one), or what was typed for a `text` question. */
  values: z.array(z.string().max(20_000)).max(50),
  /** The user's own answer beside the options. */
  other: z.string().max(20_000).optional(),
});
export type QuestionAnswer = z.infer<typeof questionAnswerSchema>;

export const pendingPermissionSchema = z.object({
  requestId: z.string(),
  childSessionId: z.string().optional(),
  toolCallId: z.string().optional(),
  title: z.string(),
  detail: z.string().optional(),
  tool: z.object({ title: z.string().optional(), kind: toolKindSchema.optional(), rawInput: z.unknown().optional(), content: z.array(toolCallContentSchema).optional(), locations: z.array(z.object({ path: z.string(), line: z.number().int().optional() })).optional() }).optional(),
  url: z.object({ url: z.string(), elicitationId: z.string() }).optional(),
  options: z.array(permissionOptionSchema).min(1),
  /** Set when this is a question to answer (`sessions.answer`) rather than a permission to give. */
  questions: z.array(questionSchema).optional(),
});
export type PendingPermissionSummary = z.infer<typeof pendingPermissionSchema>;

export const queuedMessageSchema = z.object({
  clientMessageId: z.string(),
  /** The message's text (images are counted, not sent). */
  text: z.string(),
  images: z.number().int().nonnegative(),
  /** Total non-text attachments (images, audio, resources, links). Absent on older hosts. */
  attachments: z.number().int().nonnegative().optional(),
});
export type QueuedMessage = z.infer<typeof queuedMessageSchema>;

/** A sub-agent a session started: the tool call it runs under, and how it is doing. */
export const subagentInfoSchema = z.object({
  nativeSessionId: z.string().optional(),
  canCancel: z.boolean().optional(),
  toolCallId: z.string(),
  parentToolCallId: z.string().optional(),
  /** What it was asked to do. */
  task: z.string(),
  /** Its role or type, e.g. "Explore". */
  agentType: z.string().optional(),
  name: z.string().optional(),
  running: z.boolean(),
  failed: z.boolean().optional(),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  state: workflowAgentStateSchema.optional(),
  workflow: workflowSchema.optional(),
  /** Orders list snapshots against events arriving while the request is in flight. */
  lastSeq: z.number().int().nonnegative().optional(),
});
export type SubagentInfo = z.infer<typeof subagentInfoSchema>;

export const swarmMemberStateSchema = z.enum(["working", "waiting", "stopped", "killed"]);
export type SwarmMemberState = z.infer<typeof swarmMemberStateSchema>;

export const swarmMemberSchema = z.object({
  name: z.string(),
  role: z.enum(["coordinator", "worker"]),
  state: swarmMemberStateSchema,
  model: z.string().optional(),
  workspaceMode: z.enum(["inherit", "share", "branch"]).optional(),
  workspace: z.string().optional(),
  conversationId: z.string().optional(),
  toolCallId: z.string().optional(),
  task: z.string().optional(),
  currentActivity: z.string().optional(),
  lastReadSeq: z.number().int().nonnegative().optional(),
  lastPostSeq: z.number().int().nonnegative().optional(),
  killed: z.boolean().optional(),
});
export type SwarmMember = z.infer<typeof swarmMemberSchema>;

export const swarmThreadSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string().optional(),
  tasks: z.array(z.string()),
});
export type SwarmThread = z.infer<typeof swarmThreadSchema>;

export const swarmPlanSchema = z.object({
  goal: z.object({ title: z.string(), line: z.string().optional() }).optional(),
  tasks: z.record(z.string(), z.string()).optional(),
  threads: z.array(swarmThreadSchema).optional(),
});
export type SwarmPlan = z.infer<typeof swarmPlanSchema>;

export const swarmScreenshotSchema = z.object({
  seq: z.number().int().positive(),
  agent: z.string(),
  path: z.string(),
  caption: z.string(),
  time: z.string().optional(),
});
export type SwarmScreenshot = z.infer<typeof swarmScreenshotSchema>;

export const swarmPostSchema = z.object({
  seq: z.number().int().positive(),
  agent: z.string(),
  text: z.string(),
  truncated: z.boolean().optional(),
  time: z.string().optional(),
  kind: z.string().optional(),
  mentions: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  screenshots: z.array(swarmScreenshotSchema).optional(),
});
export type SwarmPost = z.infer<typeof swarmPostSchema>;

export const swarmSnapshotSchema = z.object({
  swarmId: z.string(),
  title: z.string().optional(),
  createdAt: z.string().optional(),
  live: z.boolean(),
  head: z.number().int().nonnegative(),
  sinceSeq: z.number().int().nonnegative(),
  plan: swarmPlanSchema.optional(),
  members: z.array(swarmMemberSchema),
  posts: z.array(swarmPostSchema),
});
export type SwarmSnapshot = z.infer<typeof swarmSnapshotSchema>;

/**
 * A command the agent left running after its call returned (a background
 * shell, a dev server, a watcher). Sub-agents and workflows are not tasks:
 * they have their own records (`SubagentInfo`).
 */
export const backgroundTaskStateSchema = z.enum(["running", "completed", "failed", "stopped", "unknown"]);
export type BackgroundTaskState = z.infer<typeof backgroundTaskStateSchema>;

export const backgroundTaskSchema = z.object({
  /** The agent's own id for it. */
  id: z.string(),
  /** shell: a command; monitor: a command whose output the agent is told about as it comes. */
  kind: z.enum(["shell", "monitor"]),
  /** The tool call that started it. */
  toolCallId: z.string().optional(),
  title: z.string(),
  command: z.string().optional(),
  /** `unknown`: it was running when the host lost track of it (its agent quit without saying how it ended). */
  state: backgroundTaskStateSchema,
  startedAt: z.number(),
  endedAt: z.number().optional(),
  /** How it ended, or the latest thing it reported, as the agent says it. */
  summary: z.string().optional(),
  exitCode: z.number().int().optional(),
  /** Its output can be read (`sessions.taskOutput`). */
  output: z.boolean().optional(),
  /** It can be stopped from here (`sessions.stopTask`). */
  canStop: z.boolean().optional(),
  /** Orders list snapshots against events arriving while the request is in flight. */
  lastSeq: z.number().int().nonnegative().optional(),
});
export type BackgroundTask = z.infer<typeof backgroundTaskSchema>;

export const sessionSummarySchema = z.object({
  /** `${agent}:${nativeId}` — stable across daemon restarts and rediscovery. */
  id: z.string().min(1),
  agent: z.string().min(1),
  nativeId: z.string().min(1),
  title: z.string().optional(),
  preview: z.string().optional(),
  cwd: z.string(),
  state: sessionStateSchema,
  driver: sessionDriverSchema.optional(),
  pendingPermissions: z.number().int().nonnegative(),
  model: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastSeq: z.number().int().nonnegative(),
  archived: z.boolean(),
  activity: sessionActivitySchema.optional(),
  permission: pendingPermissionSchema.optional(),
  /** Unanswered questions in the current turn, even while the agent continues working. */
  asyncQuestions: z.array(asyncQuestionSchema).optional(),
  /**
   * Live only: messages waiting for the current turn to end, when the host
   * holds them (agents that can't take input mid-turn). Oldest first.
   */
  queue: z.array(queuedMessageSchema).optional(),
  /**
   * The session works in a git worktree LinkShell made for it: its own
   * checkout and branch, so it can't disturb the project's working directory.
   * `cwd` is inside the worktree; `source` is the directory it was made from
   * (the project the session belongs to).
   */
  worktree: z.object({ branch: z.string(), source: z.string() }).optional(),
  /**
   * The LinkShell session that started this one (e.g. a Claude desktop
   * session's start_session or hand-off): the sidebar nests it there. Set
   * only when this host has that session too. Absent from older hosts.
   */
  parentId: z.string().optional(),
  /**
   * The LinkShell session this one was forked from (made here with
   * `sessions.fork`, or recorded by the agent), when this host has it. Kept
   * apart from `parentId`: a fork is a copy, not something that session
   * started, so whether it nests is the list's choice.
   */
  forkedFrom: z.string().optional(),
  /**
   * The id an app of the agent's knows the session by (the Claude desktop
   * app's `local_…`): mail between its sessions names the sender by it, so a
   * client can open the sender. Absent from older hosts.
   */
  appId: z.string().optional(),
  /** Official pull request URL linked to this session, when reported by the agent. */
  prUrl: z.string().optional(),
  /** Live only, for sessions that started sub-agents: how many, and how many are working now (`sessions.subagents` lists them). */
  subagents: z.object({ total: z.number().int(), running: z.number().int() }).optional(),
  /** Live only, for sessions that left commands running: how many, and how many still run (`sessions.tasks` lists them). */
  tasks: z.object({ total: z.number().int(), running: z.number().int() }).optional(),
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

export function sessionIdFor(agent: string, nativeId: string): string {
  return `${agent}:${nativeId}`;
}

export function parseSessionId(id: string): { agent: string; nativeId: string } | null {
  const index = id.indexOf(":");
  if (index <= 0 || index === id.length - 1) return null;
  return { agent: id.slice(0, index), nativeId: id.slice(index + 1) };
}

/** What git says about a directory, to offer starting a session in a worktree of it. */
export const gitInfoSchema = z.object({
  /** The repository's top directory. */
  root: z.string(),
  /** The branch checked out; absent on a detached HEAD. */
  branch: z.string().optional(),
  /** The commit checked out, abbreviated; absent before the first commit. */
  head: z.string().optional(),
  /** Uncommitted changes in the working directory (a new worktree starts from the last commit, without them). */
  dirty: z.boolean(),
  /** Normalized git origin remote (`host/owner/repo`), when configured. */
  remote: z.string().optional(),
  /** First commit hash of the repository, for cross-machine repo identity. */
  rootCommit: z.string().optional(),
});
export type GitInfo = z.infer<typeof gitInfoSchema>;

export const worktreeStateSchema = z.enum(["clean", "dirty", "unknown"]);
export type WorktreeState = z.infer<typeof worktreeStateSchema>;

/** A worktree LinkShell made for sessions. */
export const worktreeEntrySchema = z.object({
  /** The worktree's top directory. */
  path: z.string(),
  branch: z.string(),
  /** The repository it belongs to. */
  source: z.string(),
  createdAt: z.number(),
  /** Sessions working in it. */
  sessions: z.array(z.string()),
  /** Uncommitted changes in it (also true when `state === "unknown"` so older clients fail closed). */
  dirty: z.boolean(),
  /** Commits made in it since it was created. */
  ahead: z.number().int().nonnegative(),
  /** Tri-state git verification result; absent on older hosts. */
  state: worktreeStateSchema.optional(),
  /** Diagnostic explanation when `state === "unknown"`. */
  stateReason: z.string().optional(),
});
export type WorktreeEntry = z.infer<typeof worktreeEntrySchema>;

export const projectSummarySchema = z.object({
  cwd: z.string(),
  name: z.string(),
  /** Its first recorded session, including archived history. Absent from older hosts. */
  createdAt: z.number().optional(),
  lastActiveAt: z.number(),
  sessionCount: z.number().int().nonnegative(),
  /** For a git repository: the branch checked out there now (or the abbreviated commit, on a detached HEAD). */
  branch: z.string().optional(),
  /** For a git repository: its top-level working tree root (`git rev-parse --show-toplevel`). Absent from older hosts. */
  gitRoot: z.string().optional(),
});
export type ProjectSummary = z.infer<typeof projectSummarySchema>;

/** Enclosure, not OS or a user-editable host name. Older hosts omit it. */
export const machineFormFactorSchema = z.enum(["notebook", "mac-mini", "desktop", "tower", "all-in-one"]);
export type MachineFormFactor = z.infer<typeof machineFormFactorSchema>;

/** A manufacturer family, not the host's nickname. Only shared by the unlocked machine.info RPC. */
export const macModelFamilySchema = z.enum(["MacBook Air", "MacBook Pro", "MacBook", "Mac mini", "Mac Studio", "Mac Pro", "iMac", "iMac Pro"]);
export type MacModelFamily = z.infer<typeof macModelFamilySchema>;
const hardwareModelSchema = z.object({ family: macModelFamilySchema, productName: z.string().min(1).max(100).optional(), artworkId: z.string().regex(/^[a-f0-9]{64}$/).optional() });

/** Structured host RPC feature flags advertised by v5+ hosts; older hosts omit it and fall back to `protocol`. */
export const hostFeatureCapabilitiesSchema = z.object({
  sideChat: z.boolean().optional(),
  sessionTerminals: z.boolean().optional(),
  machineMetrics: z.boolean().optional(),
  keepAwake: z.boolean().optional(),
  gitDiff: z.boolean().optional(),
  projectFiles: z.boolean().optional(),
  clipboard: z.boolean().optional(),
  screenPrivacy: z.boolean().optional(),
  fileManage: z.boolean().optional(),
  pushToStart: z.boolean().optional(),
  durableQueue: z.boolean().optional(),
  worktreeTriState: z.boolean().optional(),
  screenStructuredErrors: z.boolean().optional(),
  /** Host tracks external desktop writer locks accurately (auto-unlocks idle locks & never marks shared threads locked). */
  externalLockObservation: z.boolean().optional(),
  /** Host searches message text (`sessions.search`). */
  contentSearch: z.boolean().optional(),
  /** Host supports LinkShell Live realtime multimodal coaching & copilot sessions (`live.*`). */
  live: z.boolean().optional(),
  /** Host supports remote-controlled version checks and upgrades (`machine.upgrade`). */
  remoteUpgrade: z.boolean().optional(),
  /** Host supports zero-network `machine.upgrade` `status` polling, live progress phases, and push notifications. */
  remoteUpgradeProgress: z.boolean().optional(),
  /** Host supports querying OS lock screen state (`screen.lockState`) and unlocking the OS lock screen (`screen.unlockDesktop`). */
  screenUnlock: z.boolean().optional(),
});
export type HostFeatureCapabilities = z.infer<typeof hostFeatureCapabilitiesSchema>;

export const machineInfoSchema = z.object({
  machineId: z.string().min(1),
  /** Gateway relay peer identity id (Ed25519 fingerprint), even when gateway is off, for local-computer dedup. */
  relayMachineId: z.string().min(1).optional(),
  hostname: z.string(),
  /** Host-owned display name; its presence also advertises `machine.rename`. */
  naming: z.object({ defaultName: z.string(), customName: z.string().optional(), configured: z.boolean() }).optional(),
  platform: z.string(),
  formFactor: machineFormFactorSchema.optional(),
  hardwareModel: hardwareModelSchema.optional().catch(undefined),
  hostVersion: z.string(),
  /** The host's RPC revision (`HOST_PROTOCOL`); absent from hosts older than it. */
  protocol: z.number().int().nonnegative().optional(),
  /** Structured feature capability flags; absent from older hosts (fall back to `protocol`). */
  capabilities: hostFeatureCapabilitiesSchema.optional(),
  /** The host user's home directory, so apps can show paths as `~/…`. */
  home: z.string().optional(),
  agents: z.array(agentInfoSchema),
  /**
   * The host can send bulk streams peer to peer (`direct.offer`); `iceServers`
   * are the STUN servers both sides use to find a path.
   */
  direct: z.object({ iceServers: z.array(z.string()) }).optional(),
  /** The computer has an access password and this connection must `access.unlock` first; until then the rest is withheld. */
  locked: z.boolean().optional(),
});
export type MachineInfo = z.infer<typeof machineInfoSchema>;

export const keepAwakeModeSchema = z.enum(["smart", "always", "off"]);
export type KeepAwakeMode = z.infer<typeof keepAwakeModeSchema>;

export const machinePowerSchema = z.object({
  onBattery: z.boolean(),
  percent: z.number().min(0).max(100).nullable(),
  charging: z.boolean().optional(),
});
export type MachinePower = z.infer<typeof machinePowerSchema>;

export const machineKeepAwakeSchema = z.object({
  mode: keepAwakeModeSchema,
  active: z.boolean(),
  reason: z.string().optional(),
});
export type MachineKeepAwake = z.infer<typeof machineKeepAwakeSchema>;

/** Whole-computer resource use; CPU is a delta across all logical cores, not load average. */
export const machineMetricsSchema = z.object({
  sampledAt: z.number().nonnegative(),
  sampleIntervalMs: z.number().nonnegative(),
  cpu: z.object({
    usage: z.number().min(0).max(100).nullable(),
    cores: z.number().int().nonnegative(),
    model: z.string(),
  }),
  memory: z.object({
    totalBytes: z.number().nonnegative(),
    /** Physical memory in use; newer hosts exclude reclaimable caches when OS counters are available. */
    usedBytes: z.number().nonnegative(),
    /** Absent on older hosts, whose usedBytes includes caches. */
    includesCache: z.boolean().optional(),
  }),
  /** The filesystem containing the host user's home; absent on older hosts or when its counters are unavailable. */
  disk: z.object({
    path: z.string(),
    /** Disk capacity changes less often than CPU and memory, so hosts may sample it separately. */
    sampledAt: z.number().nonnegative(),
    totalBytes: z.number().nonnegative(),
    usedBytes: z.number().nonnegative(),
    /** Space available to this user; excludes filesystem reservations. */
    availableBytes: z.number().nonnegative(),
  }).optional(),
  /** Battery and AC power state on laptops; absent on desktops or older hosts. */
  power: machinePowerSchema.optional(),
  /** Host idle-sleep assertion state; absent on older hosts. */
  keepAwake: machineKeepAwakeSchema.optional(),
});
export type MachineMetrics = z.infer<typeof machineMetricsSchema>;

export const MACHINE_METRICS_INTERVAL_MS = 5000;
export const MACHINE_METRICS_HISTORY_LIMIT = 24;
export const machineMetricsSnapshotSchema = machineMetricsSchema.extend({
  /** Host-owned recent samples, independent of whether a viewer is connected. Absent on older hosts. */
  history: z.array(machineMetricsSchema).max(MACHINE_METRICS_HISTORY_LIMIT).optional(),
});
export type MachineMetricsSnapshot = z.infer<typeof machineMetricsSnapshotSchema>;

export const machineUpgradeChannelSchema = z.enum([
  "npm",
  "pnpm",
  "yarn",
  "volta",
  "bun",
  "brew",
  "standalone-mac",
  "standalone-win",
  "dev",
  "unknown",
]);
export type MachineUpgradeChannel = z.infer<typeof machineUpgradeChannelSchema>;

export const machineUpgradeStateSchema = z.enum(["idle", "running", "succeeded", "failed"]);
export type MachineUpgradeState = z.infer<typeof machineUpgradeStateSchema>;

export const machineUpgradePhaseSchema = z.enum([
  "checking",
  "preparing",
  "installing",
  "verifying_cli",
  "restarting_host",
  "verifying_host",
  "interactive",
  "succeeded",
  "failed",
]);
export type MachineUpgradePhase = z.infer<typeof machineUpgradePhaseSchema>;

export const machineUpgradeStatusSchema = z.object({
  supported: z.boolean(),
  mode: z.enum(["automatic", "interactive", "unsupported"]),
  channel: machineUpgradeChannelSchema,
  currentVersion: z.string(),
  latestVersion: z.string().optional(),
  updateAvailable: z.boolean(),
  activeTurns: z.number().int().nonnegative(),
  preservesAuth: z.boolean(),
  state: machineUpgradeStateSchema,
  /** Current stage of the remote upgrade (absent on hosts older than remoteUpgradeProgress). */
  phase: machineUpgradePhaseSchema.optional(),
  /** Coarse 0–100 progress estimate (absent on older hosts). */
  progress: z.number().min(0).max(100).optional(),
  /** Timestamp (ms) of the latest progress or log update from the updater. */
  updatedAt: z.number().optional(),
  /** Latest non-empty sanitized output line from the package manager or host updater. */
  detail: z.string().optional(),
  /** Recent sanitized log lines (bounded tail) for expandable live diagnostics. */
  logTail: z.array(z.string()).max(20).optional(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  targetVersion: z.string().optional(),
  message: z.string().optional(),
  reason: z.string().optional(),
});
export type MachineUpgradeStatus = z.infer<typeof machineUpgradeStatusSchema>;

/** A server listening on the host, which a device can preview through the encrypted channel. */
export const portInfoSchema = z.object({
  port: z.number().int().min(1).max(65535),
  /** The listening process ("node", "python3.12"). */
  process: z.string(),
  pid: z.number().int().optional(),
  /** The process's working directory: which project the server belongs to. */
  cwd: z.string().optional(),
  /** The page title, when the port answers HTTP with an HTML page. */
  title: z.string().optional(),
  /** Answers HTTP at all (a dev server, not a database). */
  http: z.boolean(),
});
export type PortInfo = z.infer<typeof portInfoSchema>;

/** A shell the host keeps open, independent of any device connection. */
export const terminalInfoSchema = z.object({
  id: z.string(),
  /** What's running in the foreground (the shell or its current command). */
  title: z.string(),
  cwd: z.string(),
  cols: z.number().int(),
  rows: z.number().int(),
  createdAt: z.number(),
  /** Last output time. */
  activeAt: z.number(),
  /** The command it was started to run, if any (else it's a plain shell). */
  command: z.string().optional(),
  /** Set once the shell ended; the terminal and its output stay until deleted. */
  exitCode: z.number().int().nullable().optional(),
  /** Ended without an exit code: the host stopped while it ran. */
  interrupted: z.boolean().optional(),
  /**
   * The session it was opened for. Such a terminal belongs to the session: it closes when its
   * shell exits or the session is archived or deleted, and isn't kept across a host restart.
   */
  sessionId: z.string().optional(),
});
export type TerminalInfo = z.infer<typeof terminalInfoSchema>;

/** The host's link to a v2 gateway, for `linkshell status` and the app's computer page. */
export const gatewayStatusSchema = z.object({
  url: z.string().optional(),
  status: z.enum(["off", "connecting", "online", "offline"]),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  machine: z.object({ id: z.string(), name: z.string() }).optional(),
  account: z.object({ userId: z.string(), email: z.string().optional() }).optional(),
  devices: z.array(z.object({ id: z.string(), name: z.string(), pairedAt: z.number(), online: z.boolean() })),
});
export type GatewayStatus = z.infer<typeof gatewayStatusSchema>;

/** One rate-limit or quota window for a model pool (e.g. "Weekly limit", "5h limit"). */
export const modelQuotaWindowSchema = z.object({
  label: z.string(),
  /** Fraction remaining in [0, 1] (e.g. 0.65 -> 65% left). */
  remainingFraction: z.number().min(0).max(1),
  /** ISO-8601 timestamp or epoch ms when the quota window resets, when reported. */
  resetAt: z.union([z.string(), z.number()]).optional(),
});
export type ModelQuotaWindow = z.infer<typeof modelQuotaWindowSchema>;

/** Grouped model quota pool (e.g. "Gemini Models", "Claude and GPT models"). */
export const modelQuotaGroupSchema = z.object({
  label: z.string(),
  windows: z.array(modelQuotaWindowSchema),
});
export type ModelQuotaGroup = z.infer<typeof modelQuotaGroupSchema>;
