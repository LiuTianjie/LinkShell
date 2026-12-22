import { probeAgent } from "../../process.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  RpcError,
  type AgentAuth,
  type AgentCapabilities,
  type AgentTier,
  type ContentBlock,
  type RpcId,
  type SessionState,
  type SessionUpdate,
  type StopReason,
  type QuestionAnswer,
  acpAgentSettingsSchema,
  type AcpAgentSettings,
  type AcpRemoteAgent,
  type AcpFeatures,
  type AcpProvider,
  type PendingPermissionSummary,
  type PermissionResolutionReason,
  type WorkflowAgentState,
  type EditorRequest,
  type EditorResult,
  acpProviderSchema,
  questionAnswerError,
  methods,
  type MethodResult,
  type SessionConfigOption,
} from "@linkshell/wire";
import { AcpClientServices } from "./client-services.js";
import { AcpUpdates, usageUpdate } from "./updates.js";
import { AcpMcpBridge } from "./mcp.js";
import { AcpEditor } from "./editor.js";
import type { AgentDriver, AttachContext, DiscoveredSession, DriverHost, DriverStatus, ForkOptions, HistoryItem, SideOutput, SideRequest } from "../types.js";
import { AcpConnection, AcpProtocolError } from "./connection.js";
import { acpBehavior } from "./behavior.js";
import { behaviorCapabilities, type DriverBehavior } from "../behavior.js";
import { mapAcpQuestions, questionMethod, type AcpQuestionRequest } from "./questions.js";
import { binaryFingerprint, candidateSignature, envWithLiveUserPaths } from "../binary-fingerprint.js";
import {
  AcpItemTracker,
  mapPermissionRequest,
  normalizeAcpUpdate,
  toAcpPrompt,
  withContext,
  modelOption,
  toConfigOptions,
  toHistory,
  toStopReason,
  type SourcedConfigOption,
} from "./mapper.js";

/** Permission modes whose point is not to be asked (Claude's bypass, Gemini's and Qwen's yolo, TRAE's bypass_permissions, AGY's turbo, Grok's always-approve). */
const NO_ASK_MODES = new Set(["bypassPermissions", "bypass_permissions", "yolo", "turbo", "always-approve", "always_approve"]);

const GROK_YOLO_MODE = "yolo";
const GROK_DEFAULT_MODES: SessionConfigOption = {
  id: "mode",
  name: "Mode",
  category: "mode",
  current: "default",
  values: [
    { value: "default", name: "Default" },
    { value: "plan", name: "Plan" },
    { value: "ask", name: "Ask" },
    { value: GROK_YOLO_MODE, name: "Auto-Approve All" },
  ],
};

function withGrokYoloOption<T extends SessionConfigOption>(option: T): T {
  if (option.category !== "mode") return option;
  if (option.values.some((entry) => NO_ASK_MODES.has(entry.value))) return option;
  return {
    ...option,
    values: [...option.values, { value: GROK_YOLO_MODE, name: "Auto-Approve All" }],
  };
}

function pickAllowPermissionOption(options: { optionId: string; name: string; kind?: string }[]): string | undefined {
  return (
    options.find((entry) => entry.kind === "allow_always")?.optionId ??
    options.find((entry) => entry.kind === "allow_once")?.optionId ??
    options.find(
      (entry) =>
        !/reject|deny|cancel|decline/i.test(`${entry.optionId} ${entry.name}`) &&
        /allow|approve|accept/i.test(`${entry.optionId} ${entry.name}`),
    )?.optionId
  );
}

export interface AcpLaunchCandidate {
  command: string;
  args: string[];
  /** Detects the install; defaults to `<command> --version`. */
  version?: { command: string; args: string[] };
}

export interface AcpAgentSpec extends AcpLaunchCandidate {
  id: string;
  label: string;
  tier: AgentTier;
  /** Fallback binaries/flags tried in order when the primary command is not installed. */
  alternatives?: AcpLaunchCandidate[];
  env?: Record<string, string>;
  authStatus?: (env: NodeJS.ProcessEnv) => Promise<AgentAuth>;
  /** Non-interactive ACP method that reuses the agent's own saved login. */
  cachedAuthMethod?: string;
  transport?: AcpRemoteAgent["transport"];
  url?: string;
  headerEnv?: Record<string, string>;
  settings?: AcpAgentSettings;
  /**
   * Start the agent process with the host so its existing sessions show up
   * (needs ACP session/list). Otherwise it starts on first use.
   */
  discover?: boolean;
}

// Kept here too: the Claude driver and tests import it from this module.
export { inOrder } from "../queue.js";
import { inOrder } from "../queue.js";

interface PendingPrompt {
  content: ContentBlock[];
  clientMessageId: string;
  context?: string;
}

export interface AcpSessionState {
  cwd: string;
  settings: AcpAgentSettings;
  loaded: boolean;
  tracker: AcpItemTracker;
  updates: AcpUpdates;
  messageAliases: Map<string, string>;
  deferredUserUpdates: unknown[];
  idleReason?: StopReason;
  /** Prompt generation tracking prevents a delayed idle from an earlier turn ending a steered prompt. */
  promptGen: number;
  runningGen: number;
  idleGen?: number;
  /** Monotonic per-turn generation; prevents a timed-out cancelled session/prompt from mutating a newer turn. */
  turnGen: number;
  reportedState?: SessionState;
  commands?: Extract<SessionUpdate, { sessionUpdate: "available_commands_update" }>;
  config: SourcedConfigOption[];
  modeRevision: number;
  /** Set while a session/load replays history. */
  replaying?: SessionUpdate[];
  turnActive: boolean;
  /** True after an explicit cancel / interrupt-and-send until the active prompt settles. */
  cancelling?: boolean;
  /** Bounds how long a wedged `session/prompt` can ignore `session/cancel` before recovery finishes the turn. */
  cancelTimer?: ReturnType<typeof setTimeout>;
  usageTurnId?: string;
  /** session/prompt requests in flight; with steering, a turn spans several. */
  inflight: number;
  queue: PendingPrompt[];
  permissions: Map<
    string,
    {
      rpcId: RpcId;
      options: { optionId: string; name: string; kind?: string }[];
      resolve: (outcome: unknown) => void;
    }
  >;
  /** Keep the native response adapter until the user answers or the agent cancels the request. */
  questions: Map<string, { rpcId: RpcId; request: AcpQuestionRequest; resolve: (response: unknown) => void }>;
  /** Cursor's documented question extension omits sessionId; tool calls provide its routing context. */
  toolCalls: Set<string>;
  /** This turn's calls not yet completed or failed, with the sub-agent call each is under. */
  unfinishedCalls?: Map<string, string | undefined>;
  /** Said before the hub knows the session (createSession), so they wait for the attach that follows. */
  pendingNotices?: SessionUpdate[];
}

/** Turns agent failures into something a person can act on. */
export function describeAgentError(label: string, message: string): { message: string; hint?: string } {
  const lower = message.toLowerCase();
  if (/auth|login|401|unauthori[sz]ed|credential|api key/.test(lower)) {
    return { message: `${label} 鉴权失败`, hint: `在电脑终端确认 ${label} 已登录（或 API key 有效）后重试。原始信息：${message.slice(0, 200)}` };
  }
  if (/rate.?limit|429|quota|usage limit/.test(lower)) {
    return { message: `${label} 用量已达上限`, hint: message.slice(0, 200) };
  }
  if (/model/.test(lower) && /not (supported|found|available)/.test(lower)) {
    return { message: `${label} 当前模型不可用`, hint: `在会话设置里换一个模型。原始信息：${message.slice(0, 200)}` };
  }
  return { message: message.slice(0, 300) };
}

/**
 * A generic Agent Client Protocol driver: one agent subprocess serving every
 * session. Tier "remote" by default — LinkShell drives the agent, the desktop
 * uses LinkShell's own UI. Subclasses add desktop handoff.
 */
export class AcpDriver implements AgentDriver {
  readonly id: string;
  readonly label: string;
  protected capabilityState: Omit<AgentCapabilities, "steer" | "fork"> = {
    acp: true,
    interrupt: true,
    permissions: true,
    images: false,
    models: false,
    modes: false,
  };

  protected get acpBehavior(): DriverBehavior {
    return acpBehavior(this.spec.tier, this.connection?.alive ? this.connection.initializeResult : undefined);
  }

  get behavior(): DriverBehavior { return this.acpBehavior; }
  get tier(): AgentTier { return this.behavior.desktop; }
  get capabilities(): AgentCapabilities { return { ...this.capabilityState, ...behaviorCapabilities(this.behavior), side: this.hasSide() }; }

  /** Grok's ACP server answers `/btw` itself (`_x.ai/btw`); ACP has no side conversation of its own. */
  protected hasSide(): boolean {
    return this.id === "grok";
  }

  /**
   * Grok's `/btw`: answered from the session's context and kept out of it. It
   * doesn't remember earlier side questions, so they go along with the new one.
   */
  async sideAsk(nativeId: string, request: SideRequest, out: SideOutput, signal: AbortSignal): Promise<void> {
    if (!this.hasSide()) throw RpcError.app("not_supported", `${this.label} 没有旁支对话`);
    if (!this.sessions.get(nativeId)?.loaded) throw RpcError.app("not_ready", "先打开这个会话，再问旁支问题");
    if (signal.aborted) throw new Error("已停止");
    const question = request.history.length === 0
      ? request.question
      : `${request.history.map((turn) => `Earlier side question: ${turn.question}\nYour answer: ${turn.answer}`).join("\n\n")}\n\nSide question now: ${request.question}`;
    const asked = this.rpc<{ answer?: unknown; result?: { answer?: unknown } }>("_x.ai/btw", { sessionId: nativeId, question }, 180_000)
      .catch((error: unknown) => {
        if (error instanceof RpcError && error.code === -32601) throw RpcError.app("not_supported", `这个版本的 ${this.label} 没有 /btw：请更新它`);
        throw error;
      });
    // Prevent an unhandled rejection if abort wins the race before the RPC settles.
    asked.catch(() => {});
    // Grok can't be told to stop one: the answer that comes after is dropped.
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error("已停止"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const response = await Promise.race([asked, stopped]);
      if (signal.aborted) throw new Error("已停止");
      const answer = typeof response?.answer === "string" ? response.answer : response?.result?.answer;
      if (typeof answer === "string" && answer) out.text(answer);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  protected host?: DriverHost;
  /** Set when the agent refused a session for want of a login (ACP auth_required). */
  private signedOut?: AgentAuth;
  protected connection?: AcpConnection;
  protected current: DriverStatus = { installed: false };
  protected readonly sessions = new Map<string, AcpSessionState>();
  private restartTimer?: ReturnType<typeof setTimeout>;
  private restartDelay = 1000;
  private stopped = false;
  /** Set on ACP protocol version incompatibility (-32022 / mismatched version); halts auto-restarts until reconfigured. */
  private protocolError?: AcpProtocolError;
  private nextPermissionId = 1;
  private authenticating?: { connection: AcpConnection; promise: Promise<void> };
  private credentialsChanged = false;
  private readonly services: AcpClientServices;
  private readonly mcp: AcpMcpBridge;
  private readonly edits: AcpEditor;
  private readonly serviceRequests = new Map<RpcId, AbortController>();
  private readonly terminalCalls = new Map<string, Set<string>>();
  private readonly interactions = new Map<string, { rpcId: RpcId; parentId: RpcId; request: AcpQuestionRequest; resolve: (response: unknown) => void }>();
  private readonly children = new Map<string, Map<string, { title?: string; description?: string; canCancel: boolean; state?: unknown }>>();
  private readonly discoveredDirectories = new Map<string, string[]>();
  /** The models the agent gave its latest session here (see listModels); read from the host's record once. */
  private reportedModels?: MethodResult<"agents.models">;
  /** The launch candidate found by `detectVersion` (primary spec by default). */
  protected resolvedLaunch?: AcpLaunchCandidate;
  private started = false;
  private lastInstallCheckAt = 0;
  private lastInstallSignature?: string;
  private installedRealPath?: string;
  private pendingUpgrade?: { version: string; launch?: AcpLaunchCandidate; realPath?: string; signature?: string };
  private installCheckInFlight?: Promise<boolean>;
  private upgrading?: Promise<void>;
  private readonly installCheckIntervalMs = 30_000;
  /** Grok sessions opted into client-side always-approve (YOLO) mode; mirrored to durable session state. */
  private readonly grokYoloSessions = new Set<string>();
  /** What the agent's last session/list named, and whether it has answered one at all. */
  private listedNative = new Set<string>();
  private listAnswered = false;
  private grokStorageUnrecognised = false;
  /** True when Grok's ACP server natively reports its own no-ask mode in modes/configOptions. */
  private grokNativeNoAskMode = false;

  constructor(
    protected readonly spec: AcpAgentSpec,
    protected readonly options: { env?: NodeJS.ProcessEnv; hostVersion: string },
  ) {
    this.id = spec.id;
    this.label = spec.label;
    this.services = new AcpClientServices({ env: this.env,
      scope: (id) => { const state = this.sessions.get(id); return state ? { cwd: state.cwd, additionalDirectories: state.settings.additionalDirectories } : undefined; },
      output: (id, terminalId, text, snapshot) => {
        for (const call of this.terminalCalls.get(`${id}\n${terminalId}`) ?? []) {
          // The first terminal reference carries the backlog; later output is already a delta.
          if (text) this.emit(id, { sessionUpdate: "tool_call_update", toolCallId: call, appendOutput: text });
          if (snapshot.exitStatus) this.emit(id, { sessionUpdate: "tool_call_update", toolCallId: call, rawOutput: { truncated: snapshot.truncated, ...snapshot.exitStatus } });
        }
      },
    });
    this.mcp = new AcpMcpBridge({ env: this.env,
      notify: (params) => this.connection?.notify("mcp/message", params),
      request: async (sessionId, method, params, id) => {
        if (method === "ping") return {};
        const state = sessionId ? this.sessions.get(sessionId) : undefined;
        if (method === "roots/list" && state) return { roots: [state.cwd, ...state.settings.additionalDirectories].map((path) => ({ uri: pathToFileURL(path).href, name: path })) };
        if (method === "elicitation/create" && state) return this.onQuestions(method, { mode: "form", ...(params as object), sessionId }, id);
        throw new RpcError(-32601, `MCP 客户端不支持 ${method}`);
      },
    });
    this.edits = new AcpEditor({ capabilities: () => this.connection?.capabilities ?? {}, settings: () => this.settings(),
      protocolVersion: () => this.connection?.protocolVersion ?? 1,
      request: (method, params) => this.connection?.request(method, params, method === "nes/close" ? 5000 : 30_000) ?? Promise.reject(RpcError.app("offline", "ACP 连接已关闭")),
      notify: (method, params) => this.connection?.notify(method, params),
    });
  }

  status(): DriverStatus {
    return this.current;
  }

  protected get env(): NodeJS.ProcessEnv {
    return { ...envWithLiveUserPaths(this.options.env ?? process.env), ...this.spec.env };
  }

  protected probeCandidates(): string[] {
    if (this.spec.transport === "http" || this.spec.transport === "websocket") return [];
    const candidates: AcpLaunchCandidate[] = [
      { command: this.spec.command, args: this.spec.args, version: this.spec.version },
      ...(this.spec.alternatives ?? []),
    ];
    return [...new Set(candidates.map((candidate) => (candidate.version ?? candidate).command).filter(Boolean))];
  }

  private resolvedBinaryRealPath(): string | undefined {
    const launch = this.resolvedLaunch ?? this.spec;
    const probeCommand = (launch.version ?? launch).command;
    return probeCommand ? binaryFingerprint(probeCommand, this.env).realPath : undefined;
  }

  async authStatus(): Promise<AgentAuth> {
    if (this.spec.authStatus) return this.spec.authStatus(this.env);
    return this.signedOut ?? { state: "unknown" };
  }

  async start(host: DriverHost): Promise<DriverStatus> {
    this.host = host;
    this.started = true;
    this.stopped = false;
    this.pendingUpgrade = undefined;
    const probeCommands = this.probeCandidates();
    this.lastInstallSignature = probeCommands.length ? candidateSignature(probeCommands, this.env) : undefined;
    this.lastInstallCheckAt = Date.now();
    const version = await this.detectVersion();
    if (version === undefined) {
      this.current = { installed: false };
      return this.current;
    }
    this.installedRealPath = this.resolvedBinaryRealPath();
    this.current = { installed: true, version: version || undefined };
    if (this.spec.discover) await this.ensureStarted();
    return this.current;
  }

  refreshInstallation(options?: { force?: boolean }): Promise<boolean> {
    return this.maybeCheckInstallation(Boolean(options?.force), this.installCheckIntervalMs) ?? Promise.resolve(false);
  }

  protected maybeCheckInstallation(force: boolean, cooldownMs: number): Promise<boolean> | undefined {
    if (!this.started || !this.host || this.stopped) return undefined;
    if (this.spec.transport === "http" || this.spec.transport === "websocket") return undefined;
    if (this.upgrading) return this.upgrading.then(() => false);
    if (this.installCheckInFlight) return this.installCheckInFlight;
    const probeCommands = this.probeCandidates();
    const signature = probeCommands.length ? candidateSignature(probeCommands, this.env) : undefined;
    const signatureChanged = signature !== undefined && signature !== this.lastInstallSignature;
    const cooldownElapsed = Date.now() - this.lastInstallCheckAt >= cooldownMs;
    if (!force && !signatureChanged && !cooldownElapsed) {
      return this.pendingUpgrade ? this.applyPendingUpgradeIfQuiescent() : undefined;
    }
    const run = (async (): Promise<boolean> => {
      const previousLaunch = this.resolvedLaunch;
      const previousCommand = (previousLaunch ?? this.spec).command;
      const previousVersion = this.current.version;
      this.lastInstallCheckAt = Date.now();
      this.lastInstallSignature = signature;
      const version = await this.detectVersion();
      if (this.stopped) return false;
      if (version === undefined) {
        // Restore previous launch target and never tear down an installed driver on transient ENOENT during upgrade.
        this.resolvedLaunch = previousLaunch;
        return false;
      }
      const nextLaunch = this.resolvedLaunch;
      const nextCommand = (nextLaunch ?? this.spec).command;
      const nextRealPath = this.resolvedBinaryRealPath();
      if (!this.current.installed) {
        this.installedRealPath = nextRealPath;
        this.current = { installed: true, version: version || undefined };
        this.host?.log(`[${this.id}] discovered installation${version ? ` (v${version})` : ""}`);
        if (this.spec.discover) await this.ensureStarted();
        if (!this.stopped) this.host?.statusChanged?.(this.id);
        return true;
      }
      const nextVersion = version || undefined;
      const versionChanged = nextVersion !== undefined && nextVersion !== previousVersion;
      const pathChanged =
        nextCommand !== previousCommand ||
        (nextRealPath !== undefined && this.installedRealPath !== undefined && nextRealPath !== this.installedRealPath);
      if (!versionChanged && !pathChanged) {
        this.pendingUpgrade = undefined;
        return false;
      }
      this.pendingUpgrade = { version, launch: nextLaunch, realPath: nextRealPath, signature };
      const applied = await this.applyPendingUpgradeIfQuiescent();
      if (!applied) {
        this.host?.log(
          `[${this.id}] detected updated binary${nextVersion ? ` (v${nextVersion})` : ""}; deferring restart until active turns finish`,
        );
      }
      return applied;
    })().finally(() => {
      if (this.installCheckInFlight === run) this.installCheckInFlight = undefined;
    });
    this.installCheckInFlight = run;
    return run;
  }

  protected isHotSwapSafe(): boolean {
    if (this.stopped || this.booting || this.interactions.size > 0) return false;
    for (const state of this.sessions.values()) {
      if (state.turnActive || state.permissions.size > 0 || state.questions.size > 0) return false;
    }
    return true;
  }

  protected maybeApplyPendingUpgrade(): void {
    if (!this.pendingUpgrade || this.upgrading || !this.isHotSwapSafe()) return;
    void this.applyPendingUpgradeIfQuiescent().catch((error: unknown) => {
      this.host?.log(`[${this.id}] deferred upgrade restart failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private async applyPendingUpgradeIfQuiescent(): Promise<boolean> {
    if (!this.pendingUpgrade || !this.isHotSwapSafe()) return false;
    const next = this.pendingUpgrade;
    if (this.upgrading) {
      await this.upgrading;
      return false;
    }
    const swap = (async () => {
      this.host?.log(
        `[${this.id}] detected installation change (v${this.current.version ?? "unknown"} -> v${next.version || "unknown"}); restarting managed process`,
      );
      this.pendingUpgrade = undefined;
      this.resolvedLaunch = next.launch ?? this.resolvedLaunch;
      this.installedRealPath = next.realPath;
      if (next.signature !== undefined) this.lastInstallSignature = next.signature;
      this.current = { installed: true, version: next.version || undefined };
      this.protocolError = undefined;
      this.reportedModels = undefined;
      await this.resetManagedConnectionForUpgrade();
      if (!this.stopped) this.host?.statusChanged?.(this.id);
    })().finally(() => {
      if (this.upgrading === swap) this.upgrading = undefined;
    });
    this.upgrading = swap;
    await swap;
    return true;
  }

  protected async resetManagedConnectionForUpgrade(): Promise<void> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    if (this.connection) {
      const old = this.connection;
      this.connection = undefined;
      await old.stop();
      for (const [id, state] of this.sessions) {
        if (!state.loaded) continue;
        state.loaded = false;
        this.host?.detached(this.id, id);
      }
    }
    if (!this.stopped && this.spec.discover) await this.ensureStarted();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.stopped = true;
    this.pendingUpgrade = undefined;
    this.grokYoloSessions.clear();
    this.protocolError = undefined;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    for (const state of this.sessions.values()) {
      clearTimeout(state.cancelTimer);
      state.cancelTimer = undefined;
      this.cancelPermissions(state);
    }
    for (const id of [...this.interactions.keys()]) this.resolveInteraction(id, "cancel");
    await this.edits.close();
    await this.connection?.stop();
    this.connection = undefined;
    for (const controller of this.serviceRequests.values()) controller.abort();
    this.serviceRequests.clear(); this.terminalCalls.clear();
    await this.services.close();
    await this.mcp.close();
  }

  private unavailableError(fallback: string): RpcError {
    if (this.protocolError) {
      return RpcError.app("protocol_incompatible", this.protocolError.message, {
        requestedVersion: this.protocolError.requestedVersion,
        agentVersions: this.protocolError.agentVersions,
      });
    }
    return RpcError.app("agent_unavailable", this.current.problem ?? fallback);
  }

  async acpInfo(nativeId?: string): Promise<{ features: AcpFeatures; settings: AcpAgentSettings; interactions: PendingPermissionSummary[] }> {
    await this.ensureStarted();
    if (!this.connection?.alive) throw this.unavailableError("ACP 启动失败");
    const caps = this.connection.capabilities;
    return { features: {
      protocolVersion: this.connection.protocolVersion,
      authMethods: (this.connection.initializeResult.authMethods ?? []).filter((method) => !method.type || ["terminal", "agent"].includes(method.type)).map((method) => ({ id: method.id, name: method.name ?? method.id, description: method.description ?? undefined, type: method.type === "terminal" ? "terminal" : "agent" })),
      logout: this.connection.protocolVersion === 2 ? (this.connection.initializeResult.authMethods?.length ?? 0) > 0 : Boolean(caps.auth?.logout), providers: Boolean(caps.providers) && this.settings().experimental,
      nes: Boolean(caps.nes) && this.settings().experimental,
      additionalDirectories: Boolean(caps.sessionCapabilities?.additionalDirectories),
      mcpHttp: caps.mcpCapabilities?.http === true,
      mcpSse: caps.mcpCapabilities?.sse === true,
      mcpStdio: this.connection.protocolVersion === 2 ? caps.mcpCapabilities?.stdio === true : caps.mcpCapabilities?.stdio !== false,
      mcpAcp: caps.mcpCapabilities?.acp === true,
    }, settings: nativeId ? this.sessions.get(nativeId)?.settings ?? this.settings() : this.settings(), interactions: this.pendingInteractions() };
  }

  async editor(input: EditorRequest): Promise<EditorResult> { await this.ensureStarted(); return this.edits.run(input); }
  pendingInteractions(): PendingPermissionSummary[] { return [...this.interactions.values()].map((entry) => entry.request.update); }

  async configureAcp(settings: AcpAgentSettings, nativeId?: string): Promise<void> {
    settings = acpAgentSettingsSchema.parse(settings);
    await this.validateDirectories(settings);
    const affected = nativeId ? [this.sessions.get(nativeId)].filter((state): state is AcpSessionState => !!state) : [...this.sessions.values()];
    if (affected.some((state) => state.turnActive || state.inflight || state.permissions.size || state.questions.size) || this.interactions.size) throw RpcError.app("busy", "请先结束运行和待处理的交互，再修改 ACP 配置");
    if (nativeId) {
      if (settings.protocolVersion !== this.settings().protocolVersion || settings.experimental !== this.settings().experimental) throw RpcError.app("invalid_params", "协议版本和实验功能需要在 AI 全局设置中修改");
      this.validateSessionSettings(settings);
      await this.detach(nativeId);
      this.host?.state(this.id, nativeId).set("acp-settings", JSON.stringify(settings));
      const state = this.sessions.get(nativeId); if (state) state.settings = settings;
      this.host?.detached(this.id, nativeId);
    } else {
      await this.stop();
      this.stopped = false;
      this.protocolError = undefined;
      this.children.clear();
      for (const [id, state] of this.sessions) {
        state.loaded = false;
        if (!this.host?.state(this.id, id).get("acp-settings")) state.settings = settings;
        this.host?.detached(this.id, id);
      }
    }
  }

  async authenticate(methodId?: string, logout = false): Promise<{ terminalId?: string }> {
    const { features } = await this.acpInfo();
    if (logout) {
      if (!features.logout) throw RpcError.app("not_supported", "这个 AI 不支持退出登录");
      if ([...this.sessions.values()].some((state) => state.turnActive)) throw RpcError.app("busy", "请先结束正在运行的会话");
      await this.rpc(this.connection!.protocolVersion === 2 ? "auth/logout" : "logout", {});
      this.signedOut = { state: "missing" }; return {};
    }
    const method = this.connection!.initializeResult.authMethods?.find((entry) => entry.id === methodId);
    if (!method || (method.type && !["agent", "terminal"].includes(method.type))) throw RpcError.app("invalid_params", "请选择可用的登录方式");
    if (method.type === "terminal") {
      if (!this.host?.loginTerminal || ["http", "websocket"].includes(this.spec.transport ?? "")) throw RpcError.app("not_supported", "这个连接不支持终端登录");
      const target = this.resolvedLaunch ?? this.spec;
      const launch = await this.host.loginTerminal(this.id, { command: target.command, args: [...target.args, ...(method.args ?? [])], env: { ...this.spec.env, ...method.env } });
      void launch.exited.then((code) => {
        if (this.stopped) return;
        this.signedOut = code === 0 ? { state: "ok" } : { state: "missing", hint: "终端登录未成功，请重试" };
        this.credentialsChanged = code === 0;
        this.host?.authChanged?.(this.id);
      });
      return { terminalId: launch.terminalId };
    }
    await this.rpc(this.connection!.protocolVersion === 2 ? "auth/login" : "authenticate", { methodId }, 0);
    this.signedOut = { state: "ok" }; return {};
  }

  async providers(operation: "list" | "set" | "disable", config?: { providerId: string; apiType?: string; baseUrl?: string; headers?: Record<string, string> }): Promise<AcpProvider[]> {
    const { features } = await this.acpInfo();
    if (!features.providers) throw RpcError.app("not_supported", "这个 AI 不支持供应商配置");
    const list = async () => {
      const response = await this.rpc<{ providers: unknown[] }>("providers/list", {});
      return response.providers.map((provider) => acpProviderSchema.parse(provider));
    };
    if (operation === "list") return list();
    const provider = (await list()).find((entry) => entry.providerId === config?.providerId);
    if (!provider || !config) throw RpcError.app("invalid_params", "供应商不存在");
    if (operation === "disable" && provider.required) throw RpcError.app("invalid_params", "不能停用必需的供应商");
    if (operation === "set" && (!config.apiType || !provider.supported.includes(config.apiType) || !config.baseUrl)) throw RpcError.app("invalid_params", "供应商地址或协议无效");
    await this.rpc(`providers/${operation}`, operation === "disable" ? { providerId: config.providerId } : { ...config, headers: config.headers ?? {} });
    return list();
  }

  async respondInteraction(requestId: string, response: { optionId?: string; answers?: QuestionAnswer[] }): Promise<void> {
    const pending = this.interactions.get(requestId);
    if (!pending) throw RpcError.app("not_found", "这个请求已结束");
    if (response.answers) {
      const error = (pending.request.update.questions ?? []).map((question) => questionAnswerError(question, response.answers!.find((answer) => answer.id === question.id))).find(Boolean);
      if (error) throw RpcError.app("invalid_params", error);
      const result = pending.request.answer(response.answers);
      this.interactions.delete(requestId); pending.resolve(result);
      this.host?.interaction?.(this.id, { requestId, resolved: true });
    } else {
      if (!pending.request.update.options.some((option) => option.optionId === response.optionId)) throw RpcError.app("invalid_params", "选项已失效");
      this.resolveInteraction(requestId, response.optionId!);
    }
  }

  private resolveInteraction(requestId: string, optionId: string): void {
    const pending = this.interactions.get(requestId); if (!pending) return;
    this.interactions.delete(requestId); pending.resolve(pending.request.respond(optionId));
    this.host?.interaction?.(this.id, { requestId, resolved: true });
  }

  private async validateDirectories(settings: AcpAgentSettings): Promise<void> {
    for (const path of settings.additionalDirectories) {
      if (!isAbsolute(path) || !(await realpath(path).then((resolved) => stat(resolved)).then((info) => info.isDirectory()).catch(() => false))) throw RpcError.app("invalid_params", `附加目录不存在或不是绝对路径：${path}`);
    }
    if (new Set(settings.mcpServers.map((server) => server.name)).size !== settings.mcpServers.length) throw RpcError.app("invalid_params", "MCP 服务名称不能重复");
  }

  private validateSessionSettings(settings: AcpAgentSettings): void {
    const caps = this.connection?.capabilities;
    if (settings.additionalDirectories.length && !caps?.sessionCapabilities?.additionalDirectories) throw RpcError.app("not_supported", "这个 AI 未声明支持附加目录");
    for (const server of settings.mcpServers) {
      if ((server.type === "http" || server.type === "sse") && !caps?.mcpCapabilities?.[server.type]) throw RpcError.app("not_supported", `这个 AI 不支持 ${server.type} MCP 服务`);
      if (server.type === "stdio" && this.connection?.protocolVersion === 2 && !caps?.mcpCapabilities?.stdio) throw RpcError.app("not_supported", "这个 AI 不支持 stdio MCP 服务");
      if (server.type === "acp" && !caps?.mcpCapabilities?.acp) throw RpcError.app("not_supported", "这个 AI 不支持通过 ACP 连接 MCP 服务");
    }
  }

  protected async sessionParameters(cwd: string, settings = this.settings()): Promise<Record<string, unknown>> {
    await this.ensureStarted();
    await this.validateDirectories(settings); this.validateSessionSettings(settings);
    const v2 = this.connection?.protocolVersion === 2;
    return { cwd, mcpServers: settings.mcpServers.map((server) => {
      if (server.type === "stdio") return { ...(v2 ? { type: "stdio" } : {}), name: server.name, command: server.command, args: server.args, env: Object.entries(server.env).map(([name, value]) => ({ name, value })) };
      if (server.type === "acp") return { type: "acp", name: server.name, serverId: this.mcp.open(server, cwd) };
      return { type: server.type, name: server.name, url: server.url, headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })) };
    }), ...(settings.additionalDirectories.length ? { additionalDirectories: settings.additionalDirectories } : {}), ...this.sessionMeta() };
  }

  /**
   * Grok has no ACP method to delete a session, so one deleted in Grok is
   * noticed by its files being gone. Grok's own list outranks that reading:
   * a session it lists exists, and when it lists one that isn't where we look,
   * its storage has moved again and the files say nothing until we know where.
   */
  sessionExists(nativeId: string, cwd: string): boolean {
    if (this.sessions.has(nativeId)) return true;
    if (!this.readsGrokStorage) return true;
    if (!this.listAnswered || this.listedNative.has(nativeId) || this.grokStorageUnrecognised) return true;
    return this.grokSessionOnDisk(nativeId, cwd) !== false;
  }

  /**
   * Hosts up to 0.4.154 knew only Grok 1.x's layout and dropped every 2.x
   * session after a restart, as if the user had deleted it.
   */
  removalMistaken(nativeId: string, cwd: string): boolean {
    if (!this.readsGrokStorage) return false;
    const home = this.grokHome();
    return existsSync(join(home, "agent-host", "sessions", nativeId)) && this.grokGroupedSession(home, nativeId, cwd) === false;
  }

  private get readsGrokStorage(): boolean {
    return this.id === "grok" && this.spec.command === "grok";
  }

  private grokHome(): string {
    return this.env.GROK_HOME || join(this.env.HOME || homedir(), ".grok");
  }

  /** Grok 1.x: `sessions/<encoded cwd>/<id>`. Undefined when there is nothing to read. */
  private grokGroupedSession(home: string, nativeId: string, cwd: string): boolean | undefined {
    const root = join(home, "sessions");
    if (cwd && existsSync(join(root, encodeURIComponent(cwd), nativeId))) return true;
    try {
      // A long working directory is stored under a slug and a hash, so the name can't be computed.
      return readdirSync(root).some((dir) => existsSync(join(root, dir, nativeId)));
    } catch {
      return undefined;
    }
  }

  /** In either layout: Grok 2.x keeps `agent-host/sessions/<id>`, not grouped by working directory. */
  private grokSessionOnDisk(nativeId: string, cwd: string): boolean | undefined {
    const home = this.grokHome();
    const flat = join(home, "agent-host", "sessions");
    if (existsSync(join(flat, nativeId))) return true;
    const grouped = this.grokGroupedSession(home, nativeId, cwd);
    if (grouped !== undefined) return grouped;
    return existsSync(flat) ? false : undefined;
  }

  async listSessions(limit: number): Promise<DiscoveredSession[]> {
    return this.listed(limit);
  }

  protected get canList(): boolean {
    return !!this.connection?.alive && !!this.connection.capabilities.sessionCapabilities?.list;
  }

  /** session/list, of every directory or only `cwd`; `wanted` picks sessions before their state is looked up. */
  protected async listed(limit: number, cwd?: string, wanted: (sessionId: string) => boolean = () => true): Promise<DiscoveredSession[]> {
    if (!this.canList) return [];
    const found: DiscoveredSession[] = [];
    // A pass over every directory replaces what the agent listed; one directory's pass only adds to it.
    const seen = cwd ? this.listedNative : new Set<string>();
    let unrecognised = false;
    const finish = () => {
      this.listedNative = seen;
      if (unrecognised && !this.grokStorageUnrecognised) this.host?.log(`[${this.id}] lists sessions that are not in its known session folders: its storage is not read until they are found again`);
      this.grokStorageUnrecognised = cwd ? this.grokStorageUnrecognised || unrecognised : unrecognised;
      this.listAnswered = true;
      return found;
    };
    let cursor: string | undefined;
    do {
      const page = await this.rpc<{ sessions?: { sessionId: string; cwd: string; title?: string | null; updatedAt?: string | null; additionalDirectories?: string[] }[]; nextCursor?: string | null }>(
        "session/list",
        { ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) },
      );
      for (const info of page.sessions ?? []) {
        seen.add(info.sessionId); this.listedNative.add(info.sessionId);
        if (this.readsGrokStorage && this.grokSessionOnDisk(info.sessionId, info.cwd) === false) unrecognised = true;
        if (!wanted(info.sessionId) || !this.sessionExists(info.sessionId, info.cwd)) continue;
        if (Array.isArray(info.additionalDirectories) && info.additionalDirectories.every((path) => typeof path === "string" && isAbsolute(path))) this.discoveredDirectories.set(info.sessionId, info.additionalDirectories);
        const parsedUpdatedAt = info.updatedAt ? Date.parse(info.updatedAt) : Number.NaN;
        const updatedAt = Number.isFinite(parsedUpdatedAt) && parsedUpdatedAt > 0 ? parsedUpdatedAt : 0;
        found.push({
          nativeId: info.sessionId, cwd: info.cwd, title: info.title ?? undefined, createdAt: updatedAt, updatedAt,
          state: await this.discoveredState(info.sessionId, info.cwd),
        });
        if (found.length >= limit) return finish();
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return finish();
  }

  /** ACP v1 does not include live state in session/list; only this connection's turns are known. */
  protected async discoveredState(nativeId: string, _cwd: string): Promise<SessionState> {
    return this.localState(nativeId);
  }

  protected localState(nativeId: string): SessionState {
    const state = this.sessions.get(nativeId);
    if (state?.permissions.size || state?.questions.size) return "waiting";
    for (const [id, child] of this.sessions) if ((child.permissions.size || child.questions.size) && this.isChildOf(id, nativeId)) return "waiting";
    return state?.reportedState ?? (state?.turnActive ? "running" : "idle");
  }

  /** ACP's session/fork, for agents that offer it: the whole conversation, in `cwd`. */
  async fork(nativeId: string, options: ForkOptions): Promise<DiscoveredSession> {
    await this.ensureStarted();
    if (this.acpBehavior.fork === "context") throw RpcError.app("not_supported", `${this.label} 不支持从会话分叉`);
    if (options.upTo) throw RpcError.app("not_supported", `${this.label} 只能分叉整个会话`);
    const settings = this.sessions.get(nativeId)?.settings ?? this.settings();
    const response = await this.rpc<{ sessionId: string }>("session/fork", { sessionId: nativeId, ...await this.sessionParameters(options.cwd, settings) });
    this.stateFor(response.sessionId, options.cwd).settings = settings;
    const now = Date.now();
    return { nativeId: response.sessionId, cwd: options.cwd, createdAt: now, updatedAt: now };
  }

  protected sessionMeta(): Record<string, unknown> {
    // Raw Goal messages preserve the normal sub-agent stream. AIR opt-in changes
    // parentToolUseId/toolName metadata and is incompatible with our mapper.
    if (this.id === "grok") return { _meta: { askUserQuestion: true } };
    return this.id === "claude" ? { _meta: { claudeCode: { emitRawSDKMessages: [{ type: "active_goal" }] } } } : {};
  }

  /**
   * ACP agents tell their models only to a session, so a new one is offered
   * the list the latest session opened here was given, kept for the agent
   * across host restarts. The default is the model the latest new session
   * started on (a resumed one runs on its own). Nothing is opened to ask:
   * an agent that hasn't had a session here has none to offer.
   */
  async listModels(): Promise<MethodResult<"agents.models">> {
    const known = this.knownModels();
    if (!known) return { models: [] };
    if (this.id !== "grok") return known;
    const baseConfig = (known.config ?? []).map((entry) => withGrokYoloOption(entry));
    const hasMode = baseConfig.some((entry) => entry.category === "mode");
    const config = hasMode ? baseConfig : [...baseConfig, GROK_DEFAULT_MODES];
    return { ...known, ...(config.length ? { config } : {}) };
  }

  protected noteCapabilities(config: SessionConfigOption[]): void {
    const hasModels = config.some((option) => option.category === "model" && option.values.length > 0);
    const hasModes = config.some((option) => option.category === "mode" && option.values.length > 0);
    if ((hasModels && !this.capabilityState.models) || (hasModes && !this.capabilityState.modes)) {
      this.capabilityState = {
        ...this.capabilityState,
        models: this.capabilityState.models || hasModels,
        modes: this.capabilityState.modes || hasModes,
      };
    }
  }

  protected knownModels(): MethodResult<"agents.models"> | undefined {
    if (this.reportedModels) return this.reportedModels;
    try {
      const saved = this.host?.agentState?.(this.id).get("models");
      if (saved) {
        this.reportedModels = methods["agents.models"].result.parse(JSON.parse(saved));
        const hasModels = this.reportedModels.models.length > 0;
        const hasModes = this.reportedModels.config?.some((option) => option.category === "mode" && option.values.length > 0) === true;
        if ((hasModels && !this.capabilityState.models) || (hasModes && !this.capabilityState.modes)) {
          this.capabilityState = { ...this.capabilityState, models: this.capabilityState.models || hasModels, modes: this.capabilityState.modes || hasModes };
        }
      }
    } catch {
      // Unreadable: as good as none, and the next session writes it again.
    }
    return this.reportedModels;
  }

  /** Keeps the model list a session was just given. `fresh`: a new session, so its model is the agent's default. */
  protected rememberModels(config: SessionConfigOption[], fresh: boolean): void {
    this.noteCapabilities(config);
    const option = modelOption(config);
    const known = this.knownModels();
    const listed = option?.values.map(({ value, name, description, group }) => ({ value, name, ...(description ? { description } : {}), ...(group ? { group } : {}) }));
    // The list is what the next new session is offered, so a resumed session only fills in
    // a missing one: it can run with another API's settings (Claude following the desktop
    // app's provider) and carry its own older model, neither of which a new session gets.
    const models = (fresh || !known?.models.length ? listed : undefined) ?? known?.models ?? [];
    const previous = known?.current;
    const current = fresh && option ? option.current : models.some((model) => model.value === previous) ? previous : undefined;
    // Only a newly created session tells us defaults. Resuming or changing an existing session
    // must not make its elevated permissions the default of the next one.
    const initialConfig = fresh
      ? config.filter((entry) => entry.category === "mode" || entry.category === "effort").map(({ id, name, description, type, category, current: selected, values }) => ({ id, name, description, type, category, current: selected, values }))
      : known?.config;
    const next: MethodResult<"agents.models"> = { models, ...(current ? { current } : {}), ...(initialConfig?.length ? { config: initialConfig } : {}) };
    const text = JSON.stringify(next);
    if (this.reportedModels && JSON.stringify(this.reportedModels) === text) return;
    this.reportedModels = next;
    this.host?.agentState?.(this.id).set("models", text);
  }

  async createSession(options: { cwd: string; model?: string }): Promise<DiscoveredSession> {
    const installCheck = this.maybeCheckInstallation(false, Math.min(this.installCheckIntervalMs, 10_000));
    if (installCheck) await installCheck;
    await this.ensureStarted();
    if (this.connection?.capabilities.sessions === false) throw RpcError.app("not_supported", "这个 ACP Agent 不支持会话，可在文件中使用编辑建议");
    let response: { sessionId: string } & Record<string, unknown>;
    try {
      response = await this.rpc<{ sessionId: string } & Record<string, unknown>>("session/new", {
        ...await this.sessionParameters(options.cwd),
      });
    } catch (error) {
      throw this.signInError(error);
    }
    this.signedOut = undefined;
    const state = this.stateFor(response.sessionId, options.cwd);
    state.loaded = true;
    state.config = this.normalizeSessionConfig(response.sessionId, toConfigOptions(response));
    this.rememberModels(state.config, true);
    this.sessionCommands(state, response);
    if (options.model) {
      await this.setConfig(response.sessionId, modelOption(state.config)?.id ?? "model", options.model).catch((error: unknown) => {
        // Still a usable session; the user should just know it isn't on the model they picked.
        (state.pendingNotices ??= []).push({
          sessionUpdate: "ls_notice", level: "warning", title: `所选模型 ${options.model} 不可用，已使用 ${this.label} 的默认模型`,
          detail: error instanceof Error ? error.message.slice(0, 200) : undefined,
        });
      });
    }
    const now = Date.now();
    return { nativeId: response.sessionId, cwd: options.cwd, createdAt: now, updatedAt: now, state: "idle" };
  }

  async attach(nativeId: string, context: AttachContext): Promise<HistoryItem[]> {
    // Lazy agents have no capabilities until initialize has completed.
    const connection = await this.ensureSessionConnection(nativeId);
    if (!connection?.alive) throw this.unavailableError(`${this.label} 尚未启动`);
    const state = this.stateFor(nativeId, context.cwd);
    if (state.loaded) {
      this.emitConfig(nativeId, state);
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_status", state: this.localState(nativeId), turnActive: state.turnActive });
      for (const notice of state.pendingNotices?.splice(0) ?? []) this.emit(nativeId, notice);
      return [];
    }
    this.restoreMessageAliases(nativeId, state);
    const historyBehavior = acpBehavior(this.spec.tier, connection.initializeResult).history;
    let history: HistoryItem[] = [];
    state.config = []; state.commands = undefined;
    if (historyBehavior === "load-replay" || historyBehavior === "resume-replay") {
      state.replaying = [];
      state.updates = new AcpUpdates();
      try {
        const response = await this.rpc<Record<string, unknown>>(historyBehavior === "resume-replay" ? "session/resume" : "session/load", {
          sessionId: nativeId,
          ...await this.sessionParameters(context.cwd, state.settings),
          ...(historyBehavior === "resume-replay" ? { replayFrom: { type: "start" } } : {}),
        });
        if (response.configOptions !== undefined || response.modes !== undefined || response.models !== undefined) {
          state.config = this.normalizeSessionConfig(nativeId, this.mergeConfig(state, toConfigOptions(response)));
        }
        this.sessionCommands(state, response);
        state.tracker = new AcpItemTracker();
        const unfinished: SessionUpdate[] = [];
        history = toHistory(state.replaying, state.tracker, undefined, unfinished);
        if (unfinished.length) history.push({ itemId: `acp:snapshot:${createHash("sha256").update(JSON.stringify(unfinished)).digest("hex")}`, updates: unfinished });
      } finally {
        state.replaying = undefined;
      }
    } else if (historyBehavior === "resume-only") {
      const response = await this.rpc<Record<string, unknown>>("session/resume", {
        sessionId: nativeId,
        ...await this.sessionParameters(context.cwd, state.settings),
      });
      state.config = this.normalizeSessionConfig(nativeId, toConfigOptions(response));
      this.sessionCommands(state, response);
      history.push({
        itemId: "linkshell:acp-history-unavailable",
        updates: [{
          sessionUpdate: "ls_notice", level: "info", title: "这个 AI 暂不提供以往消息",
          detail: "会话已恢复；这里只显示 LinkShell 已缓存的内容和之后的新消息。",
        }],
      });
    } else {
      throw RpcError.app("not_supported", `${this.label} 当前版本不支持恢复以往会话；已缓存的消息仍可查看。`);
    }
    state.loaded = true;
    this.rememberModels(state.config, false);
    this.emitConfig(nativeId, state);
    this.host?.update(this.id, nativeId, { sessionUpdate: "ls_status", state: this.localState(nativeId), turnActive: state.turnActive });
    return history;
  }

  async detach(nativeId: string): Promise<void> {
    const state = this.sessions.get(nativeId);
    if (!state) return;
    clearTimeout(state.cancelTimer);
    state.cancelTimer = undefined;
    const wasLoaded = state.loaded;
    state.loaded = false;
    state.turnActive = false;
    state.cancelling = false;
    state.inflight = 0;
    state.tracker = new AcpItemTracker();
    state.updates = new AcpUpdates();
    state.messageAliases.clear();
    state.deferredUserUpdates = [];
    state.toolCalls.clear();
    state.unfinishedCalls = undefined;
    state.config = [];
    state.commands = undefined;
    this.evictSessionChildren(nativeId);
    for (const key of this.terminalCalls.keys()) if (key.startsWith(`${nativeId}\n`)) this.terminalCalls.delete(key);
    if (!wasLoaded) return;
    this.cancelPermissions(state);
    await this.services.close(nativeId);
    await this.mcp.close(nativeId);
    if (this.acpBehavior.detach === "protocol-close") {
      await this.rpc("session/close", { sessionId: nativeId }).catch(() => {});
    }
  }

  private evictSessionChildren(parentId: string): void {
    for (const [childId, parents] of [...this.children.entries()]) {
      if (!parents.delete(parentId)) continue;
      if (parents.size === 0) {
        this.children.delete(childId);
        const child = this.sessions.get(childId);
        if (child) {
          clearTimeout(child.cancelTimer);
          this.cancelPermissions(child);
          this.sessions.delete(childId);
        }
      }
    }
  }

  private armCancelRecovery(nativeId: string, state: AcpSessionState): void {
    clearTimeout(state.cancelTimer);
    const timeoutMs = Number(process.env.LINKSHELL_ACP_CANCEL_RECOVERY_MS) || 10_000;
    state.cancelTimer = setTimeout(() => {
      state.cancelTimer = undefined;
      if (!state.turnActive || !state.cancelling) return;
      this.host?.log(`[${this.id}] session/prompt did not settle after cancel for ${nativeId}; forcing turn recovery`);
      state.inflight = 0;
      this.finishTurn(nativeId, state, "cancelled");
    }, timeoutMs);
    state.cancelTimer.unref?.();
  }

  protected supportsSteeringMethod(): boolean {
    const init = this.connection?.initializeResult;
    if (this.connection?.protocolVersion !== 1 || !init) return false;
    const meta = { ...init.agentCapabilities?._meta, ...init._meta };
    return (meta.steering as { supported?: boolean } | undefined)?.supported === true;
  }

  async prompt(nativeId: string, content: ContentBlock[], clientMessageId: string, context?: string): Promise<"started" | "steered" | "queued"> {
    const state = this.sessions.get(nativeId);
    if (!state?.loaded) throw RpcError.app("not_ready", "会话还没有打开");
    if (state.reportedState === "unknown") throw RpcError.app("not_ready", "Agent 尚未确认当前执行状态，请刷新会话或停止后重试");
    for (const block of content) {
      if (block.type === "image" && !this.capabilities.images || block.type === "audio" && !this.capabilities.audio || block.type === "resource" && !this.capabilities.embeddedContext) throw RpcError.app("not_supported", `${this.label} 未声明支持这种附件`);
    }
    const prompt = toAcpPrompt(content);
    if (prompt.length === 0) throw RpcError.app("invalid_params", "没有可发送的内容");
    if (state.turnActive) {
      if (this.supportsSteeringMethod()) {
        try {
          const result = await this.rpc<{ outcome?: string }>(
            "_session/steering",
            { sessionId: nativeId, prompt: withContext(prompt, context), _meta: { steering: { idleBehavior: "promptRequired" } } },
            30_000,
          );
          if (result?.outcome === "promptRequired") {
            if (state.turnActive) {
              state.queue.push({ content, clientMessageId, context });
              this.reportQueue(nativeId, state);
              return "queued";
            }
            this.startTurn(nativeId, state, content, clientMessageId, context);
            return "started";
          }
          this.echoUserMessage(nativeId, content, clientMessageId);
          return "steered";
        } catch (error) {
          // Only fall back to concurrent session/prompt if the agent does not implement _session/steering.
          if (!(error instanceof RpcError && error.code === -32601)) throw error;
        }
      }
      if (this.acpBehavior.busyInput === "concurrent-prompt") {
        const gen = ++state.promptGen;
        this.echoUserMessage(nativeId, content, clientMessageId);
        void this.sendPrompt(nativeId, state, withContext(prompt, context), clientMessageId, gen);
        return "steered";
      }
      state.queue.push({ content, clientMessageId, context });
      this.reportQueue(nativeId, state);
      return "queued";
    }
    this.startTurn(nativeId, state, content, clientMessageId, context);
    return "started";
  }

  async cancel(nativeId: string): Promise<void> {
    const state = this.sessions.get(nativeId);
    if (!state) return;
    // Stopping stops what's waiting too; the apps put queued text back in the composer.
    const dropped = state.queue.splice(0);
    for (const entry of dropped) this.host?.releaseClientMessage?.(this.id, nativeId, entry.clientMessageId);
    this.reportQueue(nativeId, state);
    this.cancelPermissions(state);
    const connection = this.connectionForSession(nativeId);
    if (!connection?.alive) {
      if (state.turnActive) {
        state.inflight = 0;
        this.finishTurn(nativeId, state, "cancelled");
      }
      return;
    }
    if (state.turnActive) {
      state.cancelling = true;
      this.armCancelRecovery(nativeId, state);
    }
    connection.notify("session/cancel", { sessionId: nativeId });
  }

  async cancelSubagent(nativeId: string, childId: string): Promise<void> {
    const permitted = [...this.children.get(childId)?.entries() ?? []].some(([parent, association]) => association.canCancel && (parent === nativeId || this.isChildOf(parent, nativeId)));
    if (!permitted) throw RpcError.app("not_supported", "这个子代理未允许单独停止");
    // A2: Invalidate ONLY the target subagent and its descendants BEFORE sending session/cancel;
    // parent and sibling pending approvals remain untouched.
    for (const targetId of this.collectSessionSubtree(childId)) {
      const targetState = this.sessions.get(targetId);
      if (targetState) this.cancelPermissions(targetState, "cancelled");
    }
    (this.connectionForSession(childId) ?? this.connectionForSession(nativeId))?.notify("session/cancel", { sessionId: childId });
  }

  private collectSessionSubtree(rootId: string): string[] {
    const targets: string[] = [rootId];
    for (const id of this.sessions.keys()) {
      if (id !== rootId && this.isChildOf(id, rootId)) targets.push(id);
    }
    return targets;
  }

  /** Stops the running turn only: the chosen (or first) queued message starts as soon as it has ended. */
  async sendQueuedNow(nativeId: string, clientMessageId?: string): Promise<void> {
    const state = this.sessions.get(nativeId);
    if (!state || state.queue.length === 0) return;
    if (clientMessageId) {
      const index = state.queue.findIndex((entry) => entry.clientMessageId === clientMessageId);
      if (index > 0) {
        const [picked] = state.queue.splice(index, 1);
        state.queue.unshift(picked!);
        this.reportQueue(nativeId, state);
      }
    }
    if (!state.turnActive) {
      if (!state.loaded) return;
      const next = state.queue.shift();
      if (!next) return;
      this.reportQueue(nativeId, state);
      this.startTurn(nativeId, state, next.content, next.clientMessageId, next.context);
      return;
    }
    this.cancelPermissions(state);
    const connection = this.connectionForSession(nativeId);
    if (!connection?.alive) {
      state.inflight = 0;
      this.finishTurn(nativeId, state, "cancelled");
      return;
    }
    state.cancelling = true;
    this.armCancelRecovery(nativeId, state);
    connection.notify("session/cancel", { sessionId: nativeId });
  }

  async respondPermission(nativeId: string, requestId: string, optionId: string): Promise<void> {
    const owner = this.requestOwner(nativeId, requestId);
    const question = owner?.state.questions.get(requestId);
    if (question) {
      // Not answering: skip (the agent goes on without an answer) or stop.
      owner!.state.questions.delete(requestId);
      question.resolve(question.request.respond(optionId));
      this.publish(owner!.id, { sessionUpdate: "ls_permission_resolved", requestId, optionId });
      return;
    }
    const pending = owner?.state.permissions.get(requestId);
    if (!pending) throw RpcError.app("not_found", "这个请求已经处理过或已失效");
    owner!.state.permissions.delete(requestId);
    pending.resolve({ outcome: { outcome: "selected", optionId } });
    this.publish(owner!.id, { sessionUpdate: "ls_permission_resolved", requestId, optionId });
    this.maybeApplyPendingUpgrade();
  }

  private isGrokYolo(nativeId: string): boolean {
    if (this.id !== "grok") return false;
    if (this.grokYoloSessions.has(nativeId)) return true;
    const persisted = this.host?.state(this.id, nativeId).get("yolo");
    if (persisted === "1") {
      this.grokYoloSessions.add(nativeId);
      return true;
    }
    return false;
  }

  private setGrokYolo(nativeId: string, enabled: boolean): void {
    if (this.id !== "grok") return;
    if (enabled) this.grokYoloSessions.add(nativeId);
    else this.grokYoloSessions.delete(nativeId);
    this.host?.state(this.id, nativeId).set("yolo", enabled ? "1" : "");
  }

  private approvePendingGrokPermissions(nativeId: string): void {
    const state = this.sessions.get(nativeId);
    if (!state) return;
    for (const [requestId, pending] of [...state.permissions]) {
      const optionId = pickAllowPermissionOption(pending.options);
      if (!optionId) continue;
      state.permissions.delete(requestId);
      pending.resolve({ outcome: { outcome: "selected", optionId } });
      this.publish(nativeId, { sessionUpdate: "ls_permission_resolved", requestId, optionId });
    }
  }

  async setConfig(nativeId: string, optionId: string, value: string): Promise<void> {
    const state = this.sessions.get(nativeId);
    const option = state?.config.find((entry) => entry.id === optionId);
    if (!state || !option) throw RpcError.app("not_found", `未知设置项：${optionId}`);
    if (!option.values.some((entry) => entry.value === value)) throw RpcError.app("invalid_params", `未知取值：${value}`);
    if (this.id === "grok" && option.category === "mode" && !this.grokNativeNoAskMode) {
      if (value === GROK_YOLO_MODE) {
        const previousMode = option.current;
        this.setGrokYolo(nativeId, true);
        // Leave read-only modes (plan / ask) so tool calls actually execute under auto-approve.
        if (previousMode !== "default" && previousMode !== GROK_YOLO_MODE) {
          if (option.source === "modes") {
            await this.rpc("session/set_mode", { sessionId: nativeId, modeId: "default" }).catch(() => {});
          } else {
            await this.rpc("session/set_config_option", { sessionId: nativeId, configId: optionId, value: "default" }).catch(() => {});
          }
        }
        this.approvePendingGrokPermissions(nativeId);
        option.current = GROK_YOLO_MODE;
        this.emitConfig(nativeId, state);
        return;
      }
      if (this.isGrokYolo(nativeId)) {
        this.setGrokYolo(nativeId, false);
      }
    }
    // Modes and legacy model lists predate configOptions and have their own methods.
    if (option.source === "modes") {
      const revision = state.modeRevision;
      await this.rpc("session/set_mode", { sessionId: nativeId, modeId: value });
      // An agent may acknowledge the choice but report a supported fallback,
      // including the mode that was already selected before this request.
      if (state.modeRevision === revision) option.current = value;
      this.emitConfig(nativeId, state);
      return;
    } else if (option.source === "models") {
      await this.rpc("session/set_model", { sessionId: nativeId, modelId: value });
    } else {
      const connection = this.connectionForSession(nativeId);
      const response = await this.rpc<Record<string, unknown>>("session/set_config_option", {
        sessionId: nativeId, configId: optionId, ...(option.type === "boolean" ? { type: "boolean", value: value === "on" } : { ...(connection?.protocolVersion === 2 ? { type: "id" } : {}), value }),
      });
      if (Array.isArray(response.configOptions)) {
        state.config = this.normalizeSessionConfig(nativeId, this.mergeConfig(state, toConfigOptions(response)));
        this.emitConfig(nativeId, state);
        return;
      }
    }
    option.current = value;
    this.emitConfig(nativeId, state);
  }

  // ── internals ──────────────────────────────────────────────────────

  protected async detectVersion(): Promise<string | undefined> {
    if (this.spec.transport === "http" || this.spec.transport === "websocket") return "remote";
    if (this.spec.transport === "stdio") return "";
    const candidates: AcpLaunchCandidate[] = [
      { command: this.spec.command, args: this.spec.args, version: this.spec.version },
      ...(this.spec.alternatives ?? []),
    ];
    for (const candidate of candidates) {
      const probe = candidate.version ?? { command: candidate.command, args: ["--version"] };
      try {
        const { stdout, stderr } = await probeAgent(probe.command, probe.args, { env: this.env, timeout: 15_000 });
        this.resolvedLaunch = candidate;
        const text = `${stdout}\n${stderr}`.trim();
        // "GitHub Copilot CLI 1.0.22." → "1.0.22"
        return text.match(/\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?/)?.[0]?.replace(/[.-]+$/, "") ?? "";
      } catch {
        // Try the next installed binary alias if any.
      }
    }
    return undefined;
  }

  private booting?: Promise<void>;

  /** Starts the agent process once; concurrent callers share the attempt. */
  protected ensureStarted(): Promise<void> {
    // The transport becomes alive before initialize returns. Concurrent calls
    // must wait for that handshake before reading capabilities or sending RPCs.
    if (this.booting) return this.booting;
    // A3: Do not respawn or auto-upgrade after a protocol version incompatibility until user changes config.
    if (this.protocolError) return Promise.resolve();
    const refresh = this.credentialsChanged && ![...this.sessions.values()].some((state) => state.turnActive);
    if (this.connection?.alive && !refresh) return Promise.resolve();
    clearTimeout(this.restartTimer); this.restartTimer = undefined;
    this.booting ??= (async () => {
      if (refresh) {
        this.credentialsChanged = false;
        await this.connection?.stop(); this.connection = undefined;
        for (const [id, state] of this.sessions) { state.loaded = false; this.host?.detached(this.id, id); }
      }
      await this.boot();
    })().finally(() => {
      this.booting = undefined;
    });
    return this.booting;
  }

  protected createConnection(options?: {
    extraArgs?: string[];
    onExit?: (reason: string) => void;
  }): AcpConnection {
    const settings = this.settings();
    const remote = this.spec.transport === "http" || this.spec.transport === "websocket";
    const headers: Record<string, string> = {};
    for (const [key, name] of Object.entries(this.spec.headerEnv ?? {})) {
      const value = this.env[name];
      if (value) headers[key] = value;
    }
    const launch = this.resolvedLaunch ?? this.spec;
    return new AcpConnection({
      command: launch.command,
      args: [...launch.args, ...(options?.extraArgs ?? [])],
      env: this.env,
      protocolVersion: settings.protocolVersion,
      experimental: settings.experimental,
      transport: remote ? { type: this.spec.transport as "http" | "websocket", url: this.spec.url!, headers } : undefined,
      clientVersion: this.options.hostVersion,
      onUpdate: (sessionId, update) => this.onUpdate(sessionId, update),
      onRequest: (method, params, id) => this.onRequest(method, params, id),
      onCancelRequest: (id) => this.cancelQuestionRequest(id),
      onNotification: (method, params) => {
        if (method !== "elicitation/complete") return;
        const id = (params as { elicitationId?: string })?.elicitationId;
        if (!id) return;
        for (const [requestId, pending] of this.interactions) if (pending.request.update.url?.elicitationId === id) this.resolveInteraction(requestId, "cancel");
        for (const [sessionId, state] of this.sessions) for (const [requestId, pending] of state.questions) {
          if (pending.request.update.url?.elicitationId !== id) continue;
          state.questions.delete(requestId); pending.resolve(pending.request.respond("cancel"));
          this.host?.update(this.id, sessionId, { sessionUpdate: "ls_permission_resolved", requestId });
        }
      },
      onStdoutLine: (line) => this.onStdoutLine(line),
      onExit: (reason) => (options?.onExit ? options.onExit(reason) : this.onExit(reason)),
    });
  }

  protected connectionForSession(_sessionId?: string): AcpConnection | undefined {
    return this.connection;
  }

  protected async ensureSessionConnection(sessionId?: string): Promise<AcpConnection | undefined> {
    if (!this.stopped && this.current.installed) await this.ensureStarted();
    return this.connectionForSession(sessionId);
  }

  protected normalizeSessionConfig(nativeId: string, config: SourcedConfigOption[]): SourcedConfigOption[] {
    if (this.id !== "grok") return config;
    let hasMode = false;
    const yolo = this.isGrokYolo(nativeId);
    const next = config.map((option) => {
      if (option.category !== "mode") return option;
      hasMode = true;
      const nativeNoAsk = option.values.some((entry) => NO_ASK_MODES.has(entry.value) && entry.value !== GROK_YOLO_MODE);
      if (nativeNoAsk) this.grokNativeNoAskMode = true;
      const augmented = withGrokYoloOption(option);
      if (yolo && !this.grokNativeNoAskMode && (augmented.current === "default" || augmented.current === GROK_YOLO_MODE)) {
        return { ...augmented, current: GROK_YOLO_MODE };
      }
      return augmented;
    });
    if (!hasMode) {
      next.push({
        ...GROK_DEFAULT_MODES,
        current: yolo ? GROK_YOLO_MODE : "default",
        source: "modes",
      });
    }
    return next;
  }

  protected autoPermissionOption(
    sessionId: string,
    options: { optionId: string; name: string; kind?: string }[],
    _params: unknown,
  ): string | undefined {
    if (this.id === "grok" && this.isGrokYolo(sessionId)) {
      return pickAllowPermissionOption(options);
    }
    return undefined;
  }

  protected onTurnFinished(_nativeId: string, _state: AcpSessionState): void {
    // Subclasses can react when an active turn settles.
  }

  protected beforeSendPrompt(_nativeId: string, _state: AcpSessionState): Promise<void> | void {
    // Subclasses return a Promise only when a deferred connection/mode transition is pending.
  }

  protected async boot(): Promise<void> {
    const connection = this.createConnection();
    this.connection = connection;
    try {
      const init = await connection.start();
      const caps = init.agentCapabilities ?? {};
      this.capabilityState = {
        ...this.capabilityState,
        images: caps.promptCapabilities?.image === true,
        audio: caps.promptCapabilities?.audio === true,
        embeddedContext: caps.promptCapabilities?.embeddedContext === true,
      };
      this.current = { installed: true, version: this.current.version || init.agentInfo?.version };
      this.protocolError = undefined;
      this.restartDelay = 1000;
    } catch (error) {
      await connection.stop();
      this.current = {
        installed: true,
        version: this.current.version,
        problem: `${this.label} 启动失败：${error instanceof Error ? error.message : String(error)}`,
      };
      if (error instanceof AcpProtocolError) {
        this.protocolError = error;
        if (this.restartTimer) {
          clearTimeout(this.restartTimer);
          this.restartTimer = undefined;
        }
      } else {
        this.protocolError = undefined;
        this.scheduleRestart();
      }
    }
  }

  protected onStdoutLine(line: string): void {
    const match = /Open the following link to authenticate the ACP server:\s*(https?:\/\/\S+)/i.exec(line);
    if (!match?.[1]) return;
    const url = match[1];
    this.host?.log(`[${this.id}] OAuth sign-in URL: ${url}`);
    for (const [sessionId, state] of this.sessions) {
      if (!state.loaded) continue;
      this.host?.notice?.(this.id, sessionId, {
        severity: "info",
        title: `请完成 ${this.label} 登录授权`,
        description: `在浏览器打开此链接完成登录：${url}`,
      });
    }
  }

  private scheduleRestart(): void {
    if (this.stopped || this.restartTimer || this.protocolError) return;
    const delay = this.restartDelay;
    this.restartDelay = Math.min(this.restartDelay * 2, 30_000);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.connection?.stop().finally(() => {
        if (!this.stopped) void this.ensureStarted();
      });
    }, delay);
  }

  protected teardownConnectionSessions(connection: AcpConnection | undefined): void {
    for (const [nativeId, state] of this.sessions) {
      if (!state.loaded || this.connectionForSession(nativeId) !== connection) continue;
      clearTimeout(state.cancelTimer);
      state.cancelTimer = undefined;
      state.loaded = false;
      state.inflight = 0;
      this.cancelPermissions(state);
      if (state.turnActive) {
        state.turnActive = false;
        state.cancelling = false;
        this.emit(nativeId, { sessionUpdate: "ls_turn", state: "ended", stopReason: "error" });
      }
      // Sending these after the restart would run them out of order, after whatever turn comes next.
      const dropped = state.queue.splice(0);
      if (dropped.length) {
        for (const entry of dropped) this.host?.releaseClientMessage?.(this.id, nativeId, entry.clientMessageId);
        this.reportQueue(nativeId, state);
        this.emit(nativeId, { sessionUpdate: "ls_notice", level: "warning", title: `${this.label} 已退出，${dropped.length} 条排队消息未发送`, detail: "Agent 重启后请重新发送。" });
      }
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_status", state: "offline" });
      this.host?.detached(this.id, nativeId);
    }
  }

  protected approvePendingPermissions(
    nativeId: string,
    pick: (options: { optionId: string; name: string; kind?: string }[]) => string | undefined,
  ): void {
    const state = this.sessions.get(nativeId);
    if (!state || state.permissions.size === 0) return;
    for (const [requestId, pending] of [...state.permissions.entries()]) {
      const optionId = pick(pending.options);
      if (!optionId) continue;
      state.permissions.delete(requestId);
      pending.resolve({ outcome: { outcome: "selected", optionId } });
      this.publish(nativeId, { sessionUpdate: "ls_permission_resolved", requestId, optionId });
    }
  }

  private onExit(reason: string): void {
    if (this.stopped) return;
    this.host?.log(`[${this.id}] ${reason}`);
    for (const controller of this.serviceRequests.values()) controller.abort();
    this.serviceRequests.clear(); this.terminalCalls.clear();
    void this.services.close();
    void this.mcp.close();
    void this.edits.close();
    for (const id of [...this.interactions.keys()]) this.resolveInteraction(id, "cancel");
    this.teardownConnectionSessions(this.connection);
    this.current = { installed: true, version: this.current.version, problem: `${this.label} 正在重启` };
    this.scheduleRestart();
  }

  protected restoreMessageAliases(nativeId: string, state: AcpSessionState): void {
    if (state.messageAliases.size > 0) return;
    try {
      const raw = this.host?.state(this.id, nativeId).get("acp-message-aliases");
      if (!raw) return;
      for (const [alias, target] of JSON.parse(raw) as [string, string][]) {
        state.messageAliases.set(alias, target);
      }
    } catch {
      // Corrupt state is ignored.
    }
  }

  protected stateFor(nativeId: string, cwd: string): AcpSessionState {
    let state = this.sessions.get(nativeId);
    if (!state) {
      const saved = this.host?.state(this.id, nativeId).get("acp-settings");
      let settings: AcpAgentSettings | undefined;
      if (saved) {
        try {
          settings = acpAgentSettingsSchema.parse(JSON.parse(saved));
        } catch {
          // Corrupt persisted settings fall back to agent defaults.
        }
      }
      let aliases: [string, string][] = [];
      try {
        const rawAliases = this.host?.state(this.id, nativeId).get("acp-message-aliases");
        if (rawAliases) {
          const parsed = JSON.parse(rawAliases);
          if (Array.isArray(parsed)) {
            aliases = parsed.filter((entry): entry is [string, string] => Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string");
          }
        }
      } catch {
        // Corrupt persisted aliases are ignored.
      }
      state = {
        cwd,
        settings: settings ?? { ...this.settings(), ...(this.discoveredDirectories.has(nativeId) ? { additionalDirectories: this.discoveredDirectories.get(nativeId)! } : {}) },
        loaded: false,
        tracker: new AcpItemTracker(),
        updates: new AcpUpdates(),
        messageAliases: new Map(aliases),
        deferredUserUpdates: [],
        promptGen: 0,
        runningGen: 0,
        turnGen: 0,
        config: [],
        modeRevision: 0,
        turnActive: false,
        inflight: 0,
        queue: [],
        permissions: new Map(),
        questions: new Map(),
        toolCalls: new Set(),
      };
      this.sessions.set(nativeId, state);
    }
    return state;
  }

  protected emitConfig(nativeId: string, state: AcpSessionState): void {
    this.host?.update(this.id, nativeId, {
      sessionUpdate: "ls_config",
      options: state.config.map(({ source: _source, ...option }) => option),
    });
    if (state.commands) this.host?.update(this.id, nativeId, state.commands);
  }

  private sessionCommands(state: AcpSessionState, response: unknown): void {
    const commands = (response as { availableCommands?: unknown }).availableCommands;
    if (!Array.isArray(commands)) return;
    const update = normalizeAcpUpdate({ sessionUpdate: "available_commands_update", availableCommands: commands });
    if (update?.sessionUpdate === "available_commands_update") state.commands = update;
  }

  protected mergeConfig(state: AcpSessionState, options: SourcedConfigOption[]): SourcedConfigOption[] {
    return [...options, ...state.config.filter((option) => option.source !== "configOptions" && !options.some((next) => next.id === option.id || next.category === option.category))];
  }

  /** Feeds an update through the item tracker and on to the host. */
  protected emit(nativeId: string, update: SessionUpdate): void {
    const state = this.sessions.get(nativeId);
    const tracked = state ? state.tracker.feed(update) : [{ update }];
    for (const entry of tracked) this.publish(nativeId, entry.update, entry.itemId);
  }

  protected closeMessage(nativeId: string): void {
    const state = this.sessions.get(nativeId);
    if (!state) return;
    for (const entry of state.tracker.close()) this.publish(nativeId, entry.update, entry.itemId);
  }

  /** Child streams reuse the existing nested timeline and never overwrite the parent's settings or status. */
  private publish(nativeId: string, update: SessionUpdate, itemId?: string): void {
    const parents = this.children.get(nativeId);
    if (!parents?.size) { this.host?.update(this.id, nativeId, update, itemId); return; }
    if (["ls_status", "ls_config", "session_info_update", "usage_update", "available_commands_update", "current_mode_update", "ls_goal", "plan"].includes(update.sessionUpdate)) return;
    const prefix = `acp:${encodeURIComponent(nativeId)}:`;
    for (const [parent, association] of parents) {
      const mapped: SessionUpdate = update.sessionUpdate === "user_message_chunk"
        ? { sessionUpdate: "ls_message", messageId: update.messageId ?? "prompt", role: "user", content: [update.content], append: true }
        : { ...update };
      if ("messageId" in mapped && mapped.messageId) mapped.messageId = prefix + mapped.messageId;
      if ("toolCallId" in mapped && mapped.toolCallId) mapped.toolCallId = prefix + mapped.toolCallId;
      if (["agent_message_chunk", "agent_thought_chunk", "ls_message", "ls_message_done", "tool_call", "tool_call_update", "ls_turn", "ls_error", "ls_notice"].includes(mapped.sessionUpdate)) {
        (mapped as { parentToolCallId?: string }).parentToolCallId = "parentToolCallId" in update && update.parentToolCallId ? prefix + update.parentToolCallId : this.childCallId(nativeId);
      }
      if (mapped.sessionUpdate === "ls_permission") { mapped.title = `${association.title ?? "子代理"} · ${mapped.title}`; mapped.childSessionId ??= nativeId; }
      this.onMappedUpdate(parent, mapped);
    }
  }

  private childCallId(id: string): string { return `acp:subagent:${encodeURIComponent(id)}`; }

  private subagentUpdate(parent: string, raw: unknown): void {
    const update = raw as { sessionId?: unknown; title?: string | null; description?: string | null; capabilities?: { cancel?: unknown } | null; state?: unknown };
    const childId = update.sessionId;
    if (typeof childId !== "string" || childId === parent || this.isChildOf(parent, childId)) return;
    const parentState = this.sessions.get(parent); if (!parentState) return;
    const parents = this.children.get(childId) ?? new Map();
    const created = !parents.has(parent);
    const association = parents.get(parent) ?? { canCancel: false };
    if (update.title !== undefined) association.title = update.title ?? undefined;
    if (update.description !== undefined) association.description = update.description ?? undefined;
    if (update.capabilities !== undefined) association.canCancel = !!update.capabilities?.cancel;
    if (update.state !== undefined) association.state = update.state;
    parents.set(parent, association); this.children.set(childId, parents);
    const child = this.stateFor(childId, parentState.cwd); child.loaded = true; child.settings = parentState.settings;
    const status = association.state as { state?: string; stopReason?: string; error?: { code?: number; message?: string; data?: unknown } | null } | null | undefined;
    const state: WorkflowAgentState = status?.state === "running" ? "running" : status?.state === "requires_action" ? "paused" : status?.state === "idle"
      ? status.stopReason === "cancelled" ? "stopped" : status.stopReason === "error" ? "failed" : status.stopReason ? "completed" : "unknown" : "unknown";
    const errorMessage = typeof status?.error?.message === "string" && status.error.message ? status.error.message : undefined;
    const call = {
      toolCallId: this.childCallId(childId), title: association.title ?? "子代理", kind: "other" as const,
      status: state === "failed" || state === "stopped" ? "failed" as const : state === "completed" ? "completed" as const : "in_progress" as const,
      detail: { type: "subagent" as const, action: "spawn" as const, name: association.title, task: association.description, nativeSessionId: childId, canCancel: association.canCancel, state },
      ...(errorMessage ? { rawOutput: { error: errorMessage } } : {}),
    };
    this.onMappedUpdate(parent, { sessionUpdate: created ? "tool_call" : "tool_call_update", ...call });
  }

  private isChildOf(child: string, parent: string, seen = new Set<string>()): boolean {
    if (seen.has(child)) return false; seen.add(child);
    const parents = this.children.get(child);
    return !!parents && (parents.has(parent) || [...parents.keys()].some((id) => this.isChildOf(id, parent, seen)));
  }

  private requestOwner(nativeId: string, requestId: string): { id: string; state: AcpSessionState } | undefined {
    for (const [id, state] of this.sessions) if ((id === nativeId || this.isChildOf(id, nativeId)) && (state.permissions.has(requestId) || state.questions.has(requestId))) return { id, state };
    return undefined;
  }

  protected onUpdate(sessionId: string, raw: unknown): void {
    const record = raw as { sessionUpdate?: string; severity?: unknown; title?: unknown; description?: unknown } | undefined;
    if (record?.sessionUpdate === "notice") {
      if (!this.sessions.get(sessionId)?.replaying && typeof record.title === "string" && typeof record.severity === "string") {
        const roots = (id: string): string[] => this.children.has(id) ? [...this.children.get(id)!.keys()].flatMap(roots) : [id];
        for (const root of new Set(roots(sessionId))) this.host?.notice?.(this.id, root, { severity: record.severity, title: record.title, description: typeof record.description === "string" ? record.description : undefined });
      }
      return;
    }
    const state = this.sessions.get(sessionId);
    const version = this.connectionForSession(sessionId)?.protocolVersion ?? 1;
    if (record?.sessionUpdate === "subagent_update" && (version === 2 || this.settings().experimental)) { this.subagentUpdate(sessionId, raw); return; }
    if (this.acpBehavior.turnCompletion === "state-update" && state && record?.sessionUpdate === "state_update") {
      const status = raw as {
        state: string;
        stopReason?: string;
        usage?: unknown;
        message?: string;
        error?: { code?: number; message?: string; data?: unknown } | null;
      };
      const completing = status.state === "idle" && state.turnActive && !state.replaying;
      const usage = completing && status.usage ? this.accountedUsage(status.usage, state, state.usageTurnId ?? randomUUID()) : undefined;
      if (usage) this.onMappedUpdate(sessionId, usage);
      for (const parent of this.children.get(sessionId)?.keys() ?? []) this.subagentUpdate(parent, { sessionId, state: status });
      state.reportedState = status.state === "running" ? "running" : status.state === "requires_action" ? "waiting" : status.state === "idle" ? "idle" : "unknown";
      if (status.state === "running" || status.state === "requires_action") {
        if (!state.turnActive && !state.replaying) {
          state.usageTurnId = randomUUID();
          this.emit(sessionId, this.turnStarted(state));
        }
        state.turnActive = true;
        state.runningGen = state.promptGen;
        state.idleReason = undefined;
        state.idleGen = undefined;
      } else if (status.state === "idle") {
        if (state.replaying) state.turnActive = false;
        else if (state.turnActive) {
          const reason = toStopReason(status.stopReason);
          if (status.stopReason === "error") {
            this.closeMessage(sessionId);
            if (status.error?.code === -32000) {
              const mapped = this.signInError(new RpcError(-32000, status.error.message || "Authentication required", status.error.data));
              this.emit(sessionId, {
                sessionUpdate: "ls_error",
                code: "not_logged_in",
                message: mapped instanceof Error ? mapped.message : `${this.label} 未登录`,
                ...(this.signedOut?.hint ? { hint: this.signedOut.hint } : {}),
              });
            } else {
              const rawMessage = status.error?.message || status.message || `${this.label} 运行失败`;
              const described = describeAgentError(this.label, rawMessage);
              this.emit(sessionId, {
                sessionUpdate: "ls_error",
                code: "turn_failed",
                message: described.message,
                ...(described.hint ? { hint: described.hint } : {}),
              });
            }
          }
          state.idleReason = reason;
          state.idleGen = state.runningGen;
          if (!state.inflight) this.finishTurn(sessionId, state, state.idleReason);
        }
      }
      if (!state.replaying && !this.children.has(sessionId)) this.host?.update(this.id, sessionId, { sessionUpdate: "ls_status", state: this.localState(sessionId), turnActive: state.turnActive });
      return;
    }
    if (version === 2 && state && record?.sessionUpdate === "user_message" && state.inflight > 0 && !state.replaying) {
      state.deferredUserUpdates.push(raw); return;
    }
    const remapped = version === 2 && raw && typeof raw === "object" && "messageId" in raw && typeof raw.messageId === "string"
      ? { ...raw, messageId: state?.messageAliases.get(raw.messageId) ?? raw.messageId } : raw;
    for (const update of state?.updates.map(remapped, version) ?? [normalizeAcpUpdate(remapped)].filter((entry): entry is SessionUpdate => !!entry)) this.onMappedUpdate(sessionId, update);
  }

  private onMappedUpdate(sessionId: string, update: SessionUpdate): void {
    const state = this.sessions.get(sessionId);
    if (state?.turnActive && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
      state.toolCalls.add(update.toolCallId);
      const unfinished = (state.unfinishedCalls ??= new Map());
      if (update.status === "completed" || update.status === "failed") unfinished.delete(update.toolCallId);
      else if (update.sessionUpdate === "tool_call" || unfinished.has(update.toolCallId) || update.status !== undefined) {
        unfinished.set(update.toolCallId, update.parentToolCallId ?? unfinished.get(update.toolCallId));
      }
    }
    if (update.sessionUpdate === "current_mode_update" && state) {
      const mode = state.config.find((option) => option.category === "mode");
      if (this.id === "grok" && !this.grokNativeNoAskMode && this.isGrokYolo(sessionId) && update.currentModeId !== "default" && update.currentModeId !== GROK_YOLO_MODE) {
        this.setGrokYolo(sessionId, false);
      }
      if (mode) { mode.current = update.currentModeId; state.modeRevision += 1; }
      state.config = this.normalizeSessionConfig(sessionId, state.config);
      const normalizedMode = state.config.find((option) => option.category === "mode");
      if (normalizedMode) update = { ...update, currentModeId: normalizedMode.current };
    }
    if (update.sessionUpdate === "ls_config" && state) {
      state.config = this.normalizeSessionConfig(sessionId, this.mergeConfig(state, update.options.map((option) => ({ ...option, source: "configOptions" as const }))));
      this.noteCapabilities(state.config);
      update = { ...update, options: state.config.map(({ source: _source, ...option }) => option) };
    }
    if (update.sessionUpdate === "available_commands_update" && state) state.commands = update;
    if (state?.replaying) { state.replaying.push(update); return; }
    this.emit(sessionId, update);
    if (this.connectionForSession(sessionId)?.protocolVersion !== 2 && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
      for (const content of update.content ?? []) {
        if (content.type !== "terminal") continue;
        const key = `${sessionId}\n${content.terminalId}`;
        const calls = this.terminalCalls.get(key) ?? new Set<string>();
        if (!calls.has(update.toolCallId)) {
          calls.add(update.toolCallId); this.terminalCalls.set(key, calls);
          const snapshot = this.services.output(sessionId, content.terminalId);
          if (snapshot) this.emit(sessionId, { sessionUpdate: "tool_call_update", toolCallId: update.toolCallId, replaceOutput: snapshot.output });
        }
      }
    }
  }

  private onRequest(method: string, params: unknown, id: RpcId): unknown {
    if (method === "mcp/message") {
      const controller = new AbortController(); this.serviceRequests.set(id, controller);
      return this.mcp.request(params, controller.signal).finally(() => this.serviceRequests.delete(id));
    }
    if (method.startsWith("fs/") || method.startsWith("terminal/")) {
      const reqSessionId = (params as { sessionId?: unknown } | undefined)?.sessionId;
      const conn = (typeof reqSessionId === "string" ? this.connectionForSession(reqSessionId) : undefined) ?? this.connection;
      const services = conn?.advertisedClientServices;
      const allowed = method.startsWith("fs/") ? services?.fs === true : services?.terminal === true;
      if (!allowed) {
        throw new RpcError(
          -32601,
          `LinkShell does not advertise ${method} for ACP v${conn?.effectiveProtocolVersion ?? 2}`,
        );
      }
      const controller = new AbortController(); this.serviceRequests.set(id, controller);
      return this.services.request(method, params, controller.signal).finally(() => this.serviceRequests.delete(id));
    }
    if (questionMethod(this.id, method, params)) return this.onQuestions(method, params, id);
    if (method !== "session/request_permission") {
      throw new RpcError(-32601, `LinkShell does not implement ${method}`);
    }
    const sessionId = (params as { sessionId?: unknown } | undefined)?.sessionId;
    const state = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
    const requestId = `${this.id}-${this.nextPermissionId++}-${String(id)}`;
    const mapped = mapPermissionRequest(params, requestId);
    if (!state || !mapped) {
      // Answering keeps the agent from waiting forever; saying so keeps the dropped tool call from looking like a refusal.
      this.host?.log(`[${this.id}] ${method} answered cancelled: ${state ? `no usable options for session ${sessionId as string}` : `unknown session ${String(sessionId)}`}`);
      if (state) {
        this.closeMessage(sessionId as string);
        this.emit(sessionId as string, { sessionUpdate: "ls_notice", level: "warning", title: "无法显示这个授权请求，已自动拒绝", detail: `${this.label} 的授权请求没有可选的操作，相关工具调用未执行。` });
      }
      return { outcome: { outcome: "cancelled" } };
    }
    const autoOptionId = this.autoPermissionOption(sessionId as string, mapped.update.options, params);
    if (autoOptionId) {
      return { outcome: { outcome: "selected", optionId: autoOptionId } };
    }
    // Asked although the session is in a mode that shouldn't ask: the agent
    // decided this one is exempt. Said, or the mode looks like it didn't take.
    const mode = state.config.find((option) => option.category === "mode")?.current;
    const update = mode && NO_ASK_MODES.has(mode)
      ? { ...mapped.update, detail: [mapped.update.detail, this.exemptNote()].filter(Boolean).join("\n\n") }
      : mapped.update;
    return new Promise((resolve) => {
      state.permissions.set(requestId, { rpcId: id, options: mapped.update.options, resolve });
      this.closeMessage(sessionId as string);
      this.publish(sessionId as string, update);
    });
  }

  private exemptNote(): string {
    return this.id === "claude"
      ? "当前是「跳过所有确认」，Claude 仍要求确认这一步：删除类命令、受保护的目录（如 .git、.claude）和 Claude 设置里的 ask 规则不受这个模式影响。"
      : `当前是不询问的模式，${this.label} 仍要求确认这一步。`;
  }

  /** Questions are routed by explicit session id, then Cursor's tool id, never a "last session". */
  private questionSession(params: unknown): string {
    const request = params as { sessionId?: unknown; toolCallId?: unknown } | undefined;
    if (!request || typeof request !== "object") throw new RpcError(-32602, "提问缺少会话信息");
    const matches = [...this.sessions].filter(([, state]) => state.turnActive && typeof request.toolCallId === "string" && state.toolCalls.has(request.toolCallId));
    if (request.sessionId !== undefined) {
      if (typeof request.sessionId === "string" && this.sessions.has(request.sessionId)) return request.sessionId;
      throw new RpcError(-32602, "提问的会话信息不匹配");
    }
    if (this.id === "cursor") {
      if (matches.length === 1) return matches[0]![0];
      const active = [...this.sessions].filter(([, state]) => state.turnActive);
      if (matches.length === 0 && active.length === 1) return active[0]![0];
    }
    throw new RpcError(-32602, "无法确定这个问题属于哪个会话，未提交任何回答");
  }

  private onQuestions(method: string, params: unknown, id: RpcId): unknown {
    const scope = params as { sessionId?: unknown; requestId?: unknown };
    if (method === "elicitation/create" && scope.sessionId === undefined && (typeof scope.requestId === "string" || typeof scope.requestId === "number")) {
      if (!this.connection?.hasPendingRequest(scope.requestId)) throw new RpcError(-32602, "授权请求已经结束");
      const requestId = `${this.id}-q${this.nextPermissionId++}-${String(id)}`;
      const request = mapAcpQuestions(this.id, method, params, requestId);
      return new Promise((resolve) => {
        this.interactions.set(requestId, { rpcId: id, parentId: scope.requestId as RpcId, request, resolve });
        this.host?.interaction?.(this.id, request.update);
      });
    }
    const sessionId = this.questionSession(params);
    const state = this.sessions.get(sessionId)!;
    const requestId = `${this.id}-q${this.nextPermissionId++}-${String(id)}`;
    const request = mapAcpQuestions(this.id, method, params, requestId);
    return new Promise((resolve) => {
      state.questions.set(requestId, { rpcId: id, request, resolve });
      this.closeMessage(sessionId);
      this.publish(sessionId, request.update);
    });
  }

  private cancelQuestionRequest(id: RpcId): void {
    this.serviceRequests.get(id)?.abort();
    for (const [requestId, pending] of this.interactions) if (pending.rpcId === id) this.resolveInteraction(requestId, "cancel");
    for (const [sessionId, state] of this.sessions) {
      for (const [requestId, pending] of state.permissions) {
        if (pending.rpcId !== id) continue;
        state.permissions.delete(requestId);
        pending.resolve({ outcome: { outcome: "cancelled" } });
        this.publish(sessionId, { sessionUpdate: "ls_permission_resolved", requestId, reason: "cancelled" });
      }
      for (const [requestId, pending] of state.questions) {
        if (pending.rpcId !== id) continue;
        state.questions.delete(requestId);
        pending.resolve(pending.request.respond("cancel"));
        this.publish(sessionId, { sessionUpdate: "ls_permission_resolved", requestId, reason: "cancelled" });
      }
    }
  }

  async answerQuestion(nativeId: string, requestId: string, answers: QuestionAnswer[]): Promise<void> {
    const owner = this.requestOwner(nativeId, requestId);
    const state = owner?.state;
    const pending = state?.questions.get(requestId);
    if (!state || !pending) throw RpcError.app("not_found", "这个问题已经不在等回答了");
    const response = pending.request.answer(answers);
    state.questions.delete(requestId);
    pending.resolve(response);
    const recorded = answers.map((answer) => pending.request.update.questions?.find((question) => question.id === answer.id)?.secret ? { id: answer.id, values: ["••••••"] } : answer);
    this.publish(owner!.id, { sessionUpdate: "ls_permission_resolved", requestId, optionId: "answered", answers: recorded });
  }

  private cancelPermissions(state: AcpSessionState, reason: PermissionResolutionReason = "cancelled"): void {
    const nativeId = [...this.sessions].find(([, value]) => value === state)?.[0];
    if (nativeId) for (const requestId of [...state.permissions.keys(), ...state.questions.keys()]) this.publish(nativeId, { sessionUpdate: "ls_permission_resolved", requestId, reason });
    for (const pending of state.permissions.values()) pending.resolve({ outcome: { outcome: "cancelled" } });
    state.permissions.clear();
    for (const pending of state.questions.values()) pending.resolve(pending.request.respond("cancel"));
    state.questions.clear();
  }

  private echoUserMessage(nativeId: string, content: ContentBlock[], clientMessageId: string): void {
    // ACP agents don't echo the prompt back; record it ourselves.
    this.closeMessage(nativeId);
    for (const block of content) {
      this.emit(nativeId, { sessionUpdate: "user_message_chunk", messageId: `local-${clientMessageId}`, content: block });
    }
    this.closeMessage(nativeId);
  }

  /** A turn's start, saying it is a plan-mode turn when the agent's own current mode is `plan` (no other id is read as one). */
  private turnStarted(state: AcpSessionState): SessionUpdate {
    const mode = state.config.find((option) => option.category === "mode")?.current;
    return { sessionUpdate: "ls_turn", state: "started", ...(mode === "plan" ? { mode: "plan" } : {}) };
  }

  protected startTurn(nativeId: string, state: AcpSessionState, content: ContentBlock[], clientMessageId: string, context?: string): void {
    state.turnActive = true;
    state.cancelling = false;
    state.usageTurnId = clientMessageId;
    state.reportedState = undefined;
    state.idleReason = undefined;
    state.idleGen = undefined;
    state.turnGen += 1;
    const gen = ++state.promptGen;
    state.runningGen = gen;
    this.echoUserMessage(nativeId, content, clientMessageId);
    this.emit(nativeId, this.turnStarted(state));
    void this.sendPrompt(nativeId, state, withContext(toAcpPrompt(content), context), clientMessageId, gen);
  }

  private accountedUsage(value: unknown, state: AcpSessionState, id: string): SessionUpdate | undefined {
    const update = usageUpdate(value);
    if (!update || update.sessionUpdate !== "usage_update" || !update.tokens) return undefined;
    // ACP prompt usage is per completed work; Copilot reports session totals instead.
    return { ...update, accounting: { id, scope: this.id === "copilot" ? "session" : "turn",
      model: state.config.find(option => option.category === "model")?.current } };
  }

  private async sendPrompt(nativeId: string, state: AcpSessionState, prompt: Record<string, unknown>[], clientMessageId: string, gen: number): Promise<void> {
    const turnGen = state.turnGen;
    state.inflight += 1;
    const completion = this.acpBehavior.turnCompletion;
    let stopReason: StopReason | undefined;
    try {
      const prep = state.inflight === 1 ? this.beforeSendPrompt(nativeId, state) : undefined;
      if (prep) await prep;
      const result = await this.rpc<{ stopReason?: unknown; messageId?: string; usage?: unknown }>("session/prompt", { sessionId: nativeId, prompt }, 0);
      if (state.turnGen !== turnGen) return;
      if (completion === "state-update") {
        if (typeof result.messageId !== "string") throw new Error("ACP 2 未返回已接收的消息 ID");
        state.messageAliases.set(result.messageId, `local-${clientMessageId}`);
        this.host?.state(this.id, nativeId).set("acp-message-aliases", JSON.stringify([...state.messageAliases]));
        // If a delayed idle arrived from an earlier prompt before this steered prompt was accepted,
        // discard it so it cannot prematurely terminate the newly accepted prompt.
        if (state.idleGen !== undefined && state.idleGen !== gen) {
          state.idleReason = undefined;
          state.idleGen = undefined;
        } else if (state.idleReason === undefined) {
          state.runningGen = Math.max(state.runningGen, gen);
        }
      } else stopReason = toStopReason(result.stopReason);
      const usage = completion !== "state-update" && result.usage ? this.accountedUsage(result.usage, state, clientMessageId) : undefined;
      if (usage) this.emit(nativeId, usage);
    } catch (error) {
      // Do not emit a stray ls_error or mutate inflight after onExit/detach/stop/cancel-recovery
      // has already torn down this turn (and possibly started a newer turn).
      if (state.turnGen !== turnGen) return;
      if (this.stopped || !state.loaded || !state.turnActive) {
        state.inflight = Math.max(0, state.inflight - 1);
        return;
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const isExpectedCancel =
        state.cancelling &&
        ((error instanceof RpcError && error.code === -32800) || /\bcancel(?:led|ed)?\b|\babort(?:ed)?\b/i.test(rawMessage));
      if (isExpectedCancel) {
        stopReason = "cancelled";
      } else {
        stopReason = "error";
        const described = describeAgentError(this.label, rawMessage);
        this.closeMessage(nativeId);
        this.emit(nativeId, { sessionUpdate: "ls_error", code: "turn_failed", message: described.message, hint: described.hint });
      }
    }
    if (state.turnGen !== turnGen) return;
    state.inflight = Math.max(0, state.inflight - 1);
    if (!state.turnActive) return;
    // A steered prompt settles the earlier one; the turn ends with the last.
    if (state.inflight > 0) return;
    for (const raw of state.deferredUserUpdates.splice(0)) this.onUpdate(nativeId, raw);
    const ended = stopReason ?? state.idleReason;
    if (ended) this.finishTurn(nativeId, state, ended);
  }

  private finishTurn(nativeId: string, state: AcpSessionState, stopReason: StopReason): void {
    clearTimeout(state.cancelTimer);
    state.cancelTimer = undefined;
    if (!state.turnActive) return;
    state.turnGen += 1;
    this.closeMessage(nativeId);
    state.turnActive = false;
    state.cancelling = false;
    state.reportedState = stopReason === "error" ? "error" : "idle";
    state.idleReason = undefined;
    state.idleGen = undefined;
    state.toolCalls.clear();
    // ACP leaves marking the calls a cancelled turn didn't finish to the client; a failed turn ran none further either.
    if (stopReason === "cancelled" || stopReason === "error") {
      for (const [toolCallId, parentToolCallId] of state.unfinishedCalls ?? []) {
        this.emit(nativeId, { sessionUpdate: "tool_call_update", toolCallId, ...(parentToolCallId ? { parentToolCallId } : {}), status: "failed" });
      }
    }
    state.unfinishedCalls = undefined;
    this.cancelPermissions(state);
    this.emit(nativeId, { sessionUpdate: "ls_turn", state: "ended", stopReason });
    this.onTurnFinished(nativeId, state);
    this.maybeApplyPendingUpgrade();
    const next = state.queue.shift();
    if (next) this.reportQueue(nativeId, state);
    if (next && state.loaded) this.startTurn(nativeId, state, next.content, next.clientMessageId, next.context);
  }

  protected settings(): AcpAgentSettings {
    return this.host?.agentSettings?.(this.id) ?? this.spec.settings ?? acpAgentSettingsSchema.parse({});
  }

  /** The agent's own delete, when it has one (ACP session/delete). */
  async delete(nativeId: string): Promise<void> {
    if (!this.connection?.alive) await this.ensureStarted();
    if (this.connection?.capabilities.sessionCapabilities?.delete) await this.rpc("session/delete", { sessionId: nativeId });
    const state = this.sessions.get(nativeId);
    if (state) {
      clearTimeout(state.cancelTimer);
      state.cancelTimer = undefined;
      this.cancelPermissions(state);
    }
    this.evictSessionChildren(nativeId);
    for (const key of this.terminalCalls.keys()) if (key.startsWith(`${nativeId}\n`)) this.terminalCalls.delete(key);
    this.sessions.delete(nativeId);
  }

  /** ACP's auth_required, said the way the app says it for Claude and Codex. */
  private signInError(error: unknown): unknown {
    // -32000 is also LinkShell's own application error (which carries an app code).
    const agentAuth = error instanceof RpcError && error.code === -32000 && !error.appCode;
    const message = error instanceof Error ? error.message : String(error);
    if (!agentAuth && !/auth(entication)? required|not (logged|signed) in/i.test(message)) return error;
    const launch = this.resolvedLaunch ?? this.spec;
    const hint = `${this.label} 未登录：在电脑终端运行 ${launch.command} 并登录`;
    this.signedOut = { state: "missing", hint };
    return RpcError.app("not_logged_in", `${hint}，然后再试。`);
  }

  unqueue(nativeId: string, clientMessageId: string): boolean {
    const state = this.sessions.get(nativeId);
    const index = state?.queue.findIndex((entry) => entry.clientMessageId === clientMessageId) ?? -1;
    if (!state || index < 0) return false;
    state.queue.splice(index, 1);
    this.reportQueue(nativeId, state);
    return true;
  }

  reorderQueue(nativeId: string, clientMessageIds: string[]): void {
    const state = this.sessions.get(nativeId);
    if (!state) return;
    state.queue = inOrder(state.queue, clientMessageIds);
    this.reportQueue(nativeId, state);
  }

  private reportQueue(nativeId: string, state: { queue: PendingPrompt[] }): void {
    this.host?.queue(
      this.id,
      nativeId,
      state.queue.map((entry) => ({
        clientMessageId: entry.clientMessageId,
        text: entry.content.map((block) => (block.type === "text" ? block.text : "")).join("").trim(),
        images: entry.content.filter((block) => block.type === "image").length,
      })),
    );
  }

  protected async rpc<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    const sessionId =
      params && typeof params === "object" && typeof (params as { sessionId?: unknown }).sessionId === "string"
        ? (params as { sessionId: string }).sessionId
        : undefined;
    let connection = this.connectionForSession(sessionId);
    if (!connection?.alive) {
      connection = await this.ensureSessionConnection(sessionId);
    }
    if (!connection?.alive) {
      throw this.unavailableError(`${this.label} 没有在运行`);
    }
    const opensSession = ["session/new", "session/load", "session/resume", "session/fork"].includes(method);
    const serverIds = opensSession ? ((params as { mcpServers?: { type?: string; serverId?: string }[] }).mcpServers ?? []).flatMap((server) => server.type === "acp" && server.serverId ? [server.serverId] : []) : [];
    let succeeded = false;
    const bindServers = (result: T) => {
      succeeded = true;
      const sessionId = (result as { sessionId?: string })?.sessionId ?? (params as { sessionId?: string }).sessionId;
      if (sessionId) this.mcp.bind(serverIds, sessionId);
      return result;
    };
    const started = Date.now();
    try {
      const result = await connection.request<T>(method, params, timeoutMs);
      if (opensSession) this.signedOut = undefined;
      return bindServers(result);
    } catch (error) {
      if (!opensSession) throw error;
      // Opening a session is where an agent that can't start (no network, no proxy, a stuck
      // MCP server) shows; its stderr says which, and the phone only ever sees a timeout.
      const stderr = connection.recentStderr;
      this.host?.log(`[${this.id}] ${method} failed after ${Math.round((Date.now() - started) / 1000)} s: ${error instanceof Error ? error.message : String(error)}${stderr ? ` — agent: ${stderr}` : ""}`);
      const authRequired = error instanceof RpcError && error.code === -32000 && !error.appCode;
      const methodId = this.spec.cachedAuthMethod;
      if (!authRequired || !methodId || !connection.initializeResult.authMethods?.some((entry) => entry.id === methodId)) {
        throw this.signInError(error);
      }
      // A long-lived agent may predate the user's login. Ask it to reread its
      // own credentials; never choose an interactive sign-in method here.
      try {
        if (this.authenticating?.connection !== connection) {
          const authMethod = connection.protocolVersion === 2 ? "auth/login" : "authenticate";
          const attempt = { connection, promise: connection.request<void>(authMethod, { methodId }) };
          this.authenticating = attempt;
          void attempt.promise.finally(() => {
            if (this.authenticating === attempt) this.authenticating = undefined;
          }).catch(() => {});
        }
        await this.authenticating.promise;
        const result = await connection.request<T>(method, params, timeoutMs);
        this.signedOut = undefined;
        return bindServers(result);
      } catch (retryError) {
        throw this.signInError(retryError);
      }
    } finally {
      if (!succeeded && serverIds.length) await this.mcp.close(undefined, serverIds);
      for (const [requestId, pending] of this.interactions) if (!connection.hasPendingRequest(pending.parentId)) this.resolveInteraction(requestId, "cancel");
    }
  }
}
