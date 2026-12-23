import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RpcError, type MethodResult, type SessionConfigOption } from "@linkshell/wire";
import { probeAgent } from "../../process.js";
import type { AttachContext, HistoryItem, NativeSessionAvailability, SideOutput, SideRequest } from "../types.js";
import { AgySideRunner } from "./agy-side.js";
import { antigravityInteraction } from "./antigravity-questions.js";
import type { AcpQuestionMapper } from "./questions.js";
import type { AcpConnection } from "./connection.js";
import { AcpDriver, type AcpAgentSpec, type AcpLaunchCandidate, type AcpSessionState } from "./driver.js";
import { toConfigOptions, type SourcedConfigOption } from "./mapper.js";
import { isExecutable } from "../binary-fingerprint.js";

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

export const AGY_TURBO_MODE = "turbo";
export const AGY_SKIP_PERMISSIONS_FLAG = "--dangerously-skip-permissions";

const AGY_TURBO_OPTION = {
  value: AGY_TURBO_MODE,
  name: "Turbo",
  description: "Run all commands and edits without restrictions or prompts.",
};

const AGY_DEFAULT_MODES: SessionConfigOption = {
  id: "mode",
  name: "Mode",
  category: "mode",
  current: "default",
  values: [
    { value: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." },
    { value: "accept-edits", name: "Accept edits", description: "Approve file edits in the workspace without asking." },
    { value: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions." },
    { value: "plan", name: "Plan", description: "Plan carefully before executing a task." },
    AGY_TURBO_OPTION,
  ],
};

function withTurboOption<T extends SessionConfigOption>(option: T): T {
  if (option.category !== "mode") return option;
  if (option.values.some((entry) => entry.value === AGY_TURBO_MODE)) return option;
  return {
    ...option,
    values: [...option.values, { ...AGY_TURBO_OPTION }],
  };
}

export function pickAgyTurboAllowOption(
  options: { optionId: string; name: string; kind?: string }[],
): string | undefined {
  const allowAlways = options.find((opt) => opt.kind === "allow_always");
  if (allowAlways) return allowAlways.optionId;
  const allowOnce = options.find((opt) => opt.kind === "allow_once");
  if (allowOnce) return allowOnce.optionId;
  const byName = options.find(
    (opt) =>
      !/reject|deny|cancel|abort/i.test(`${opt.optionId} ${opt.name}`) &&
      /allow|approve|accept|confirm|yes|proceed/i.test(`${opt.optionId} ${opt.name}`),
  );
  return byName?.optionId;
}

const EFFORT_ID_SUFFIX = /^(.+)-(low|medium|high|xhigh|max)$/i;
const EFFORT_NAME_SUFFIX = /^(.+?)\s*\((low|medium|high|xhigh|max)\)$/i;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export interface AgyModelCatalog {
  models: { value: string; name: string }[];
  defaultModel?: string;
  effortsByModel: Map<string, { defaultEffort: string; values: { value: string; name: string }[] }>;
}

/**
 * Parses `agy models` output into the same model + `thought_level` shape that
 * `agy acp` reports in `configOptions`, collapsing effort variants (e.g.
 * `gemini-4-neon-low|medium|high|xhigh`) into one base model entry.
 */
export function parseAgyModelsOutput(raw: string): AgyModelCatalog {
  const entries: { id: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const segment of raw.replace(ANSI_ESCAPE, "").split(/[\r\n]+/)) {
    const line = segment.trim();
    if (!line || line.includes("Fetching available models")) continue;
    // Non-TTY `agy models` uses a single tab separator; TTY pads with 2+ spaces.
    const match = /^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i.exec(line);
    if (!match) continue;
    const id = match[1]!.trim();
    const name = match[2]!.trim();
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, name });
  }

  interface Grouped {
    baseId: string;
    baseName: string;
    variants: { id: string; name: string; effort?: string }[];
  }
  const order: Grouped[] = [];
  const byBase = new Map<string, Grouped>();

  for (const entry of entries) {
    const idMatch = EFFORT_ID_SUFFIX.exec(entry.id);
    const nameMatch = EFFORT_NAME_SUFFIX.exec(entry.name);
    const effort =
      idMatch && nameMatch && idMatch[2]!.toLowerCase() === nameMatch[2]!.toLowerCase()
        ? idMatch[2]!.toLowerCase()
        : undefined;
    const baseId = effort ? idMatch![1]! : entry.id;
    const baseName = effort ? nameMatch![1]!.trim() : entry.name;
    let group = byBase.get(baseId);
    if (!group) {
      group = { baseId, baseName, variants: [] };
      byBase.set(baseId, group);
      order.push(group);
    }
    group.variants.push({ id: entry.id, name: entry.name, effort });
  }

  const models: { value: string; name: string }[] = [];
  const effortsByModel = new Map<string, { defaultEffort: string; values: { value: string; name: string }[] }>();

  for (const group of order) {
    const efforts = group.variants.map((v) => v.effort).filter((e): e is string => Boolean(e));
    if (group.variants.length > 1 && efforts.length === group.variants.length) {
      models.push({ value: group.baseId, name: group.baseName });
      const uniqueEfforts = [...new Set(efforts)];
      const orderedEfforts = [
        ...EFFORT_ORDER.filter((level) => uniqueEfforts.includes(level)),
        ...uniqueEfforts.filter((level) => !(EFFORT_ORDER as readonly string[]).includes(level)),
      ];
      effortsByModel.set(group.baseId, {
        defaultEffort: efforts[0]!,
        values: orderedEfforts.map((value) => ({ value, name: EFFORT_LABELS[value] ?? value })),
      });
    } else {
      for (const variant of group.variants) {
        models.push({ value: variant.id, name: variant.name });
      }
    }
  }

  return {
    models,
    defaultModel: models[0]?.value,
    effortsByModel,
  };
}

export function agySpec(env: NodeJS.ProcessEnv = process.env): AcpAgentSpec {
  const explicit = env.LINKSHELL_AGY_PATH?.trim();
  const alternatives: AcpLaunchCandidate[] = [];
  if (explicit) {
    alternatives.push({ command: "agy", args: ["acp"] });
  } else if (process.platform !== "win32" && env.PATH !== "") {
    const home = env.HOME || homedir();
    const localBin = join(home, ".local", "bin", "agy");
    if (isExecutable(localBin)) {
      alternatives.push({ command: localBin, args: ["acp"] });
    }
  }
  return {
    id: "agy",
    label: "AGY",
    tier: "remote",
    command: explicit || "agy",
    args: ["acp"],
    ...(alternatives.length ? { alternatives } : {}),
    env: {
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    },
    discover: true,
    // Deliberately omit authStatus: official OAuth, API keys and CC-Switch / custom providers
    // are all valid as long as `agy acp` itself serves sessions.
  };
}

const CLI_MODELS_CACHE_MS = 10 * 60_000;

/**
 * Antigravity CLI (`agy acp`) driver.
 * Kept separate from Antigravity Desktop (`antigravity`) so CLI sessions stay
 * independent, work without the desktop app open, and pass through whatever
 * credentials or CC-Switch configuration `agy` itself is configured with.
 */
export class AgyDriver extends AcpDriver {
  private cliModelsCache?: { at: number; catalog: AgyModelCatalog };
  private cliModelsInflight?: Promise<AgyModelCatalog | undefined>;
  private readonly sideRunner: AgySideRunner;
  private turboConnection?: AcpConnection;
  private turboBooting?: Promise<AcpConnection | undefined>;
  private turboFlagUnsupported = false;
  /** Sessions currently configured for Turbo mode (auto-approved, routed to the --dangerously-skip-permissions server when supported). */
  private readonly turboDesired = new Set<string>();
  /** Sessions whose live ACP handle is currently attached on `turboConnection`. */
  private readonly turboBound = new Set<string>();
  /** Mode changes requested mid-turn while crossing the normal/turbo process boundary, applied as soon as the turn settles. */
  private readonly pendingModeSwitch = new Map<string, string>();
  private readonly migrating = new Map<string, Promise<void>>();
  private cliNonTopLevelCache?: { at: number; ids: Set<string> };

  constructor(options: { env?: NodeJS.ProcessEnv; hostVersion: string }) {
    super(agySpec(options.env ?? process.env), options);
    this.sideRunner = new AgySideRunner(
      () => this.agyCommand(),
      () => this.env,
      (message) => this.host?.log(message),
    );
  }

  protected override hasSide(): boolean {
    return true;
  }

  override async sideAsk(nativeId: string, request: SideRequest, out: SideOutput, signal: AbortSignal): Promise<void> {
    await this.sideRunner.ask(nativeId, request, out, signal);
  }

  async sideClose(nativeId: string, sideId: string): Promise<void> {
    await this.sideRunner.close(nativeId, sideId);
  }

  private agyCommand(): string {
    return this.resolvedLaunch?.command ?? this.spec.command;
  }

  protected override connectionForSession(sessionId?: string): AcpConnection | undefined {
    if (sessionId && this.turboBound.has(sessionId)) return this.turboConnection;
    return this.connection;
  }

  protected override async ensureSessionConnection(sessionId?: string): Promise<AcpConnection | undefined> {
    if (sessionId && this.turboBound.has(sessionId)) {
      const turbo = await this.ensureTurboConnection();
      if (turbo?.alive) return turbo;
      this.turboBound.delete(sessionId);
    }
    return super.ensureSessionConnection(sessionId);
  }

  protected override normalizeSessionConfig(nativeId: string, config: SourcedConfigOption[]): SourcedConfigOption[] {
    let hasMode = false;
    const next = config.map((option) => {
      if (option.category !== "mode") return option;
      hasMode = true;
      const augmented = withTurboOption(option);
      const overrideCurrent = this.turboDesired.has(nativeId)
        ? AGY_TURBO_MODE
        : this.pendingModeSwitch.get(nativeId);
      if (overrideCurrent && augmented.values.some((entry) => entry.value === overrideCurrent)) {
        return { ...augmented, current: overrideCurrent };
      }
      return augmented;
    });
    if (!hasMode) {
      const current = this.turboDesired.has(nativeId)
        ? AGY_TURBO_MODE
        : this.pendingModeSwitch.get(nativeId) ?? "default";
      next.push({
        ...AGY_DEFAULT_MODES,
        current,
        source: "configOptions",
      });
    }
    return next;
  }

  protected override autoPermissionOption(
    sessionId: string,
    options: { optionId: string; name: string; kind?: string }[],
  ): string | undefined {
    if (!this.turboDesired.has(sessionId)) return undefined;
    return pickAgyTurboAllowOption(options);
  }

  private async ensureTurboConnection(): Promise<AcpConnection | undefined> {
    if (this.turboFlagUnsupported) return undefined;
    if (this.turboConnection?.alive) return this.turboConnection;
    if (this.turboBooting) return this.turboBooting;
    this.turboBooting = (async () => {
      const connection = this.createConnection({
        extraArgs: [AGY_SKIP_PERMISSIONS_FLAG],
        onExit: (reason) => this.onTurboExit(connection, reason),
      });
      try {
        await connection.start();
        this.turboConnection = connection;
        return connection;
      } catch (error) {
        await connection.stop().catch(() => {});
        const detail = `${error instanceof Error ? error.message : String(error)} ${connection.recentStderr}`;
        if (/unknown flag|flag provided but not defined|unrecognized|invalid option|usage of agy/i.test(detail)) {
          this.turboFlagUnsupported = true;
        }
        this.host?.log(
          `[agy] turbo ACP launch (${AGY_SKIP_PERMISSIONS_FLAG}) failed, falling back to auto-approve on standard connection: ${detail.trim().slice(0, 300)}`,
        );
        return undefined;
      }
    })().finally(() => {
      this.turboBooting = undefined;
    });
    return this.turboBooting;
  }

  private onTurboExit(exited: AcpConnection, reason: string): void {
    if (this.turboConnection !== exited) return;
    this.host?.log(`[agy] turbo connection ${reason}`);
    this.teardownConnectionSessions(exited);
    for (const [nativeId] of this.sessions) {
      if (this.turboBound.has(nativeId)) this.turboBound.delete(nativeId);
    }
    this.turboConnection = undefined;
  }

  private persistedTurbo(nativeId: string): boolean {
    return this.host?.state(this.id, nativeId).get("agy-turbo") === "1";
  }

  private persistTurbo(nativeId: string, enabled: boolean): void {
    this.host?.state(this.id, nativeId).set("agy-turbo", enabled ? "1" : "");
  }

  private async resumeOnConnection(
    connection: AcpConnection,
    nativeId: string,
    state: AcpSessionState,
  ): Promise<Record<string, unknown>> {
    const params = {
      sessionId: nativeId,
      ...(await this.sessionParameters(state.cwd, state.settings)),
    };
    const caps = connection.capabilities.sessionCapabilities;
    const preferResume = Boolean(caps?.resume);
    const callMethod = async (method: "session/resume" | "session/load") => {
      if (method === "session/resume") {
        return await connection.request<Record<string, unknown>>(method, params);
      }
      // Absorb replayed history chunks when falling back to session/load during a live mode migration.
      const prevReplaying = state.replaying;
      state.replaying = [];
      try {
        return await connection.request<Record<string, unknown>>(method, params);
      } finally {
        state.replaying = prevReplaying;
      }
    };
    const primary = preferResume ? "session/resume" : "session/load";
    const fallback = preferResume ? "session/load" : "session/resume";
    try {
      return await callMethod(primary);
    } catch (error) {
      if (error instanceof RpcError && error.code === -32601) {
        return await callMethod(fallback);
      }
      throw error;
    }
  }

  private async restoreModelAndEffort(
    connection: AcpConnection,
    nativeId: string,
    state: AcpSessionState,
    savedModel: { id: string; value: string; source: SourcedConfigOption["source"] } | undefined,
    savedEffort: { id: string; value: string } | undefined,
  ): Promise<void> {
    if (savedModel) {
      const currentModel = state.config.find((opt) => opt.category === "model");
      if (currentModel && currentModel.current !== savedModel.value && currentModel.values.some((v) => v.value === savedModel.value)) {
        try {
          if (currentModel.source === "models") {
            await connection.request("session/set_model", { sessionId: nativeId, modelId: savedModel.value });
            currentModel.current = savedModel.value;
          } else {
            const resp = await connection.request<Record<string, unknown>>("session/set_config_option", {
              sessionId: nativeId,
              configId: currentModel.id,
              ...(connection.protocolVersion === 2 ? { type: "id" } : {}),
              value: savedModel.value,
            });
            if (Array.isArray(resp.configOptions)) {
              state.config = this.normalizeSessionConfig(nativeId, this.mergeConfig(state, toConfigOptions(resp)));
            } else {
              currentModel.current = savedModel.value;
            }
          }
        } catch {
          // Keep resumed session usable if model re-apply fails.
        }
      }
    }
    if (savedEffort) {
      const currentEffort = state.config.find((opt) => opt.category === "effort");
      if (currentEffort && currentEffort.current !== savedEffort.value && currentEffort.values.some((v) => v.value === savedEffort.value)) {
        try {
          const resp = await connection.request<Record<string, unknown>>("session/set_config_option", {
            sessionId: nativeId,
            configId: currentEffort.id,
            ...(connection.protocolVersion === 2 ? { type: "id" } : {}),
            value: savedEffort.value,
          });
          if (Array.isArray(resp.configOptions)) {
            state.config = this.normalizeSessionConfig(nativeId, this.mergeConfig(state, toConfigOptions(resp)));
          } else {
            currentEffort.current = savedEffort.value;
          }
        } catch {
          // Keep resumed session usable if effort re-apply fails.
        }
      }
    }
  }

  private async runSerializedMigration(nativeId: string, task: () => Promise<void>): Promise<void> {
    const prev = this.migrating.get(nativeId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    this.migrating.set(nativeId, next);
    try {
      await next;
    } finally {
      if (this.migrating.get(nativeId) === next) this.migrating.delete(nativeId);
    }
  }

  private async applySessionModeTransition(nativeId: string, state: AcpSessionState, targetMode: string): Promise<void> {
    const modelOpt = state.config.find((opt) => opt.category === "model");
    const effortOpt = state.config.find((opt) => opt.category === "effort");
    const savedModel = modelOpt ? { id: modelOpt.id, value: modelOpt.current, source: modelOpt.source } : undefined;
    const savedEffort = effortOpt ? { id: effortOpt.id, value: effortOpt.current } : undefined;

    if (targetMode === AGY_TURBO_MODE) {
      const turboConn = await this.ensureTurboConnection();
      if (turboConn?.alive && !this.turboBound.has(nativeId)) {
        const previousNormal = this.connection;
        if (previousNormal?.alive) {
          await previousNormal.request("session/close", { sessionId: nativeId }).catch(() => {});
        }
        try {
          const response = await this.resumeOnConnection(turboConn, nativeId, state);
          this.turboBound.add(nativeId);
          if (response.configOptions !== undefined || response.modes !== undefined || response.models !== undefined) {
            state.config = this.normalizeSessionConfig(nativeId, this.mergeConfig(state, toConfigOptions(response)));
          } else {
            state.config = this.normalizeSessionConfig(nativeId, state.config);
          }
          await this.restoreModelAndEffort(turboConn, nativeId, state, savedModel, savedEffort);
        } catch (error) {
          this.host?.log(
            `[agy] failed to resume ${nativeId} on turbo connection, keeping client-side auto-approve: ${error instanceof Error ? error.message : String(error)}`,
          );
          if (previousNormal?.alive) {
            await this.resumeOnConnection(previousNormal, nativeId, state).catch(() => {});
          }
        }
      }
      state.config = this.normalizeSessionConfig(nativeId, state.config);
      this.emitConfig(nativeId, state);
      return;
    }

    if (this.turboBound.has(nativeId)) {
      const oldTurbo = this.turboConnection;
      if (oldTurbo?.alive) {
        await oldTurbo.request("session/close", { sessionId: nativeId }).catch(() => {});
      }
      this.turboBound.delete(nativeId);
      await this.ensureStarted();
      if (this.connection?.alive) {
        const response = await this.resumeOnConnection(this.connection, nativeId, state);
        if (response.configOptions !== undefined || response.modes !== undefined || response.models !== undefined) {
          state.config = this.normalizeSessionConfig(nativeId, this.mergeConfig(state, toConfigOptions(response)));
        }
        await this.restoreModelAndEffort(this.connection, nativeId, state, savedModel, savedEffort);
      }
    }

    const modeOption = state.config.find((opt) => opt.category === "mode");
    if (!modeOption) return;
    const nativeValues = modeOption.values.filter((v) => v.value !== AGY_TURBO_MODE);
    let effectiveMode = targetMode;
    if (!nativeValues.some((v) => v.value === effectiveMode)) {
      if (effectiveMode === "auto" && nativeValues.some((v) => v.value === "default")) {
        effectiveMode = "default";
        this.emit(nativeId, {
          sessionUpdate: "ls_notice",
          level: "info",
          title: "当前环境暂不支持 Auto 模式，已切换为默认模式",
          detail: "Auto 模式需要终端沙箱和支持的账号类型。",
        });
      } else {
        throw RpcError.app("invalid_params", `未知取值：${targetMode}`);
      }
    }
    if (modeOption.current !== effectiveMode) {
      await super.setConfig(nativeId, modeOption.id, effectiveMode);
    } else {
      state.config = this.normalizeSessionConfig(nativeId, state.config);
      this.emitConfig(nativeId, state);
    }
  }

  private async flushPendingModeSwitch(nativeId: string, state: AcpSessionState): Promise<void> {
    const targetMode = this.pendingModeSwitch.get(nativeId);
    if (!targetMode) return;
    this.pendingModeSwitch.delete(nativeId);
    await this.runSerializedMigration(nativeId, async () => {
      await this.applySessionModeTransition(nativeId, state, targetMode);
    });
  }

  protected override beforeSendPrompt(nativeId: string, state: AcpSessionState): Promise<void> | void {
    if (!this.pendingModeSwitch.has(nativeId)) return;
    return this.flushPendingModeSwitch(nativeId, state);
  }

  protected override onTurnFinished(nativeId: string, state: AcpSessionState): void {
    if (!this.pendingModeSwitch.has(nativeId)) return;
    // Wait until queued turns settle or migrate immediately before the next prompt starts.
    if (state.queue.length === 0) {
      void this.flushPendingModeSwitch(nativeId, state).catch((error: unknown) => {
        this.host?.log(`[agy] deferred mode switch failed for ${nativeId}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  override async attach(nativeId: string, context: AttachContext): Promise<HistoryItem[]> {
    if (!this.sessions.get(nativeId)?.loaded && this.persistedTurbo(nativeId)) {
      this.turboDesired.add(nativeId);
      const turboConn = await this.ensureTurboConnection();
      if (turboConn?.alive) {
        this.turboBound.add(nativeId);
      }
    }
    return super.attach(nativeId, context);
  }

  override async detach(nativeId: string): Promise<void> {
    await this.migrating.get(nativeId)?.catch(() => {});
    this.pendingModeSwitch.delete(nativeId);
    await super.detach(nativeId);
    this.turboBound.delete(nativeId);
  }

  override async delete(nativeId: string): Promise<void> {
    await this.migrating.get(nativeId)?.catch(() => {});
    this.pendingModeSwitch.delete(nativeId);
    if (this.turboBound.has(nativeId) && this.turboConnection?.alive) {
      await this.turboConnection.request("session/close", { sessionId: nativeId }).catch(() => {});
    }
    this.turboDesired.delete(nativeId);
    this.turboBound.delete(nativeId);
    await super.delete(nativeId);
  }

  override async stop(): Promise<void> {
    this.pendingModeSwitch.clear();
    this.turboBound.clear();
    const turbo = this.turboConnection;
    this.turboConnection = undefined;
    if (turbo) {
      await turbo.stop().catch(() => {});
    }
    await super.stop();
  }

  private async loadCliModels(): Promise<AgyModelCatalog | undefined> {
    if (this.cliModelsCache && Date.now() - this.cliModelsCache.at < CLI_MODELS_CACHE_MS) {
      return this.cliModelsCache.catalog;
    }
    this.cliModelsInflight ??= (async () => {
      try {
        const { stdout, stderr } = await probeAgent(this.agyCommand(), ["models"], { env: this.env, timeout: 12_000 });
        const catalog = parseAgyModelsOutput(`${stdout}\n${stderr}`);
        if (catalog.models.length > 0) {
          this.cliModelsCache = { at: Date.now(), catalog };
          return catalog;
        }
      } catch {
        // Offline or custom provider setups may not implement `agy models`; live ACP still populates models.
      }
      return this.cliModelsCache?.catalog;
    })().finally(() => {
      this.cliModelsInflight = undefined;
    });
    return this.cliModelsInflight;
  }

  override async listModels(_cwd?: string, model?: string): Promise<MethodResult<"agents.models">> {
    const known = this.knownModels();
    const catalog = await this.loadCliModels();

    if (known?.models.length) {
      const selected = model && known.models.some((entry) => entry.value === model) ? model : known.current;
      const baseConfig = (known.config ?? []).map((entry) => withTurboOption(entry));
      if (selected && catalog && catalog.models.some((entry) => entry.value === selected)) {
        const effortSpec = catalog.effortsByModel.get(selected);
        const existingEffort = baseConfig.find((entry) => entry.category === "effort");
        const withoutEffort = baseConfig.filter((entry) => entry.category !== "effort");
        const nextConfig: SessionConfigOption[] = effortSpec
          ? [
              ...withoutEffort,
              {
                id: existingEffort?.id ?? "thought_level",
                name: existingEffort?.name ?? "Thinking Level",
                category: "effort",
                current:
                  existingEffort && effortSpec.values.some((v) => v.value === existingEffort.current)
                    ? existingEffort.current
                    : effortSpec.defaultEffort,
                values: effortSpec.values,
              },
            ]
          : withoutEffort;
        return { ...known, ...(nextConfig.length ? { config: nextConfig } : { config: undefined }) };
      }
      return { ...known, ...(baseConfig.length ? { config: baseConfig } : {}) };
    }

    if (catalog?.models.length) {
      const selected = model && catalog.models.some((entry) => entry.value === model) ? model : catalog.defaultModel;
      const effortSpec = selected ? catalog.effortsByModel.get(selected) : undefined;
      const config: SessionConfigOption[] = [
        ...(effortSpec
          ? [
              {
                id: "thought_level",
                name: "Thinking Level",
                category: "effort" as const,
                current: effortSpec.defaultEffort,
                values: effortSpec.values,
              },
            ]
          : []),
        AGY_DEFAULT_MODES,
      ];
      return {
        models: catalog.models,
        ...(catalog.defaultModel ? { current: catalog.defaultModel } : {}),
        config,
      };
    }

    return { models: [] };
  }

  /**
   * Accepts both base model IDs (`gemini-4-neon`) and combined IDs
   * (`gemini-4-neon-high`) when setting the model, splitting out `thought_level`
   * if the live session exposes them separately.
   */
  override async setConfig(nativeId: string, optionId: string, value: string): Promise<void> {
    const state = this.sessions.get(nativeId);
    const option = state?.config.find((entry) => entry.id === optionId);
    if (state && option?.category === "mode") {
      if (value === AGY_TURBO_MODE) {
        this.turboDesired.add(nativeId);
        this.persistTurbo(nativeId, true);
        this.approvePendingPermissions(nativeId, pickAgyTurboAllowOption);
        if (state.turnActive) {
          this.pendingModeSwitch.set(nativeId, AGY_TURBO_MODE);
          state.config = this.normalizeSessionConfig(nativeId, state.config);
          this.emitConfig(nativeId, state);
          return;
        }
        this.pendingModeSwitch.delete(nativeId);
        await this.runSerializedMigration(nativeId, async () => {
          await this.applySessionModeTransition(nativeId, state, AGY_TURBO_MODE);
        });
        return;
      }

      const wasTurbo = this.turboDesired.has(nativeId) || this.turboBound.has(nativeId);
      if (wasTurbo) {
        this.turboDesired.delete(nativeId);
        this.persistTurbo(nativeId, false);
        if (state.turnActive && this.turboBound.has(nativeId)) {
          this.pendingModeSwitch.set(nativeId, value);
          state.config = this.normalizeSessionConfig(nativeId, state.config);
          this.emitConfig(nativeId, state);
          return;
        }
        this.pendingModeSwitch.delete(nativeId);
        await this.runSerializedMigration(nativeId, async () => {
          await this.applySessionModeTransition(nativeId, state, value);
        });
        return;
      }

      if (value === "auto" && !option.values.some((entry) => entry.value === "auto") && option.values.some((entry) => entry.value === "default")) {
        this.emit(nativeId, {
          sessionUpdate: "ls_notice",
          level: "info",
          title: "当前环境暂不支持 Auto 模式，已切换为默认模式",
          detail: "Auto 模式需要终端沙箱和支持的账号类型。",
        });
        await super.setConfig(nativeId, optionId, "default");
        return;
      }
      await super.setConfig(nativeId, optionId, value);
      return;
    }

    if (state && option?.category === "model" && !option.values.some((entry) => entry.value === value)) {
      const split = EFFORT_ID_SUFFIX.exec(value);
      if (split && option.values.some((entry) => entry.value === split[1])) {
        await super.setConfig(nativeId, optionId, split[1]!);
        const effortOption = this.sessions.get(nativeId)?.config.find((entry) => entry.category === "effort");
        const level = split[2]!.toLowerCase();
        if (effortOption && effortOption.values.some((entry) => entry.value === level)) {
          await super.setConfig(nativeId, effortOption.id, level);
        }
        return;
      }
    }
    await super.setConfig(nativeId, optionId, value);
  }

  /** Reads child/killed conversation IDs from `~/.gemini/antigravity-cli/conversation_summaries.db` (cached 2s). */
  private isCliChildConversation(nativeId: string, cliDir: string): boolean {
    if (this.cliNonTopLevelCache && Date.now() - this.cliNonTopLevelCache.at < 2000) {
      return this.cliNonTopLevelCache.ids.has(nativeId);
    }
    const dbPath = join(cliDir, "conversation_summaries.db");
    if (!existsSync(dbPath)) return false;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
      const ids = new Set<string>();
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(conversation_summaries)`).all() as { name?: string }[])
          .map((col) => col.name)
          .filter((name): name is string => Boolean(name)),
      );
      if (cols.has("conversation_id")) {
        const select = [
          "conversation_id",
          ...(cols.has("parent_conversation_id") ? ["parent_conversation_id"] : []),
          ...(cols.has("nesting_depth") ? ["nesting_depth"] : []),
          ...(cols.has("agent_name") ? ["agent_name"] : []),
          ...(cols.has("killed") ? ["killed"] : []),
        ];
        const rows = db.prepare(`SELECT ${select.join(", ")} FROM conversation_summaries`).all() as Record<string, unknown>[];
        for (const row of rows) {
          const id = typeof row.conversation_id === "string" ? row.conversation_id : "";
          if (!id) continue;
          const parent = typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
          const depth = Number(row.nesting_depth ?? 0) || 0;
          const agentName = typeof row.agent_name === "string" ? row.agent_name.trim() : "";
          const killed = Boolean(row.killed);
          if (parent || depth > 0 || agentName || killed) ids.add(id);
        }
      }
      const hasParentsTable = Boolean(
        db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents'`).get(),
      );
      if (hasParentsTable) {
        const parents = db.prepare(`SELECT conversation_id FROM conversation_parents`).all() as { conversation_id?: string }[];
        for (const row of parents) {
          if (typeof row.conversation_id === "string" && row.conversation_id) ids.add(row.conversation_id);
        }
      }
      this.cliNonTopLevelCache = { at: Date.now(), ids };
      return ids.has(nativeId);
    } catch {
      return this.cliNonTopLevelCache?.ids.has(nativeId) ?? false;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
    }
  }

  /**
   * `agy acp`'s `session/list` includes desktop summaries whose local databases
   * live only under `~/.gemini/antigravity` (where `session/load` replays no
   * messages), and can include sub-agent/workflow children. Keep desktop-only
   * sessions under `antigravity` and exclude child/killed conversations.
   */
  protected override sessionInStorage(nativeId: string, _cwd: string): NativeSessionAvailability {
    if (this.sideRunner.isHiddenSideSession(nativeId)) return "missing";
    const home = this.env.HOME || homedir();
    const cliDir = join(home, ".gemini", "antigravity-cli");
    if (this.isCliChildConversation(nativeId, cliDir)) return "missing";
    if (this.sessions.has(nativeId)) return "available";
    if (existsSync(join(cliDir, "conversations", `${nativeId}.db`)) || existsSync(join(cliDir, "brain", nativeId))) {
      return "available";
    }
    const desktopDir = join(home, ".gemini", "antigravity");
    if (
      existsSync(join(desktopDir, "brain", nativeId)) ||
      existsSync(join(desktopDir, "conversations", `${nativeId}.pb`)) ||
      existsSync(join(desktopDir, "conversations", `${nativeId}.db`))
    ) {
      return "missing";
    }
    // In neither place: where `agy` keeps it is not one we know, which is no proof it is gone.
    return "unknown";
  }

  protected override questionMapper(method: string, params: unknown): AcpQuestionMapper | undefined {
    return antigravityInteraction(method, params) ?? super.questionMapper(method, params);
  }
}
