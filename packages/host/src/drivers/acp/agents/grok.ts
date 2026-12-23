import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { RpcError, type Question, type SessionConfigOption } from "@linkshell/wire";
import type { NativeSessionAvailability, SideOutput, SideRequest } from "../../types.js";
import type { AcpAdapterContext, AcpAgentAdapter, AcpAgentNotification, AcpListPass, AcpPermissionOption } from "../adapter.js";
import type { AcpInitializeResult } from "../connection.js";
import { toConfigOptions, type SourcedConfigOption } from "../mapper.js";
import { isNoAskMode } from "../modes.js";
import { formQuestion, invalidQuestion, questionUpdate, requireUnique, type AcpQuestionMapper } from "../questions.js";

const YOLO_MODE = "yolo";
const DEFAULT_MODES: SessionConfigOption = {
  id: "mode",
  name: "Mode",
  category: "mode",
  current: "default",
  values: [
    { value: "default", name: "Default" },
    { value: "plan", name: "Plan" },
    { value: "ask", name: "Ask" },
    { value: YOLO_MODE, name: "Auto-Approve All" },
  ],
};

function withYoloOption<T extends SessionConfigOption>(option: T): T {
  if (option.category !== "mode") return option;
  if (option.values.some((entry) => isNoAskMode(entry.value))) return option;
  return {
    ...option,
    values: [...option.values, { value: YOLO_MODE, name: "Auto-Approve All" }],
  };
}

/**
 * The option that allows this one request and nothing after it. Grok keeps an
 * "always allow" for the project, so answering with one would go on approving
 * after always-approve is turned off: a request that offers nothing else is
 * left for the user.
 */
function pickAllowOnce(options: AcpPermissionOption[]): string | undefined {
  return (
    options.find((entry) => entry.kind === "allow_once")?.optionId ??
    options.find(
      (entry) =>
        !entry.kind &&
        !/reject|deny|cancel|decline|always|never|remember/i.test(`${entry.optionId} ${entry.name}`) &&
        /allow|approve|accept/i.test(`${entry.optionId} ${entry.name}`),
    )?.optionId
  );
}

const count = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * Grok's token counts in ACP's `usage` shape. Grok answers a prompt's in
 * `_meta.usage`, where `inputTokens` is the whole prompt, cached part included
 * (headless-mode guide, "Token field policy"); its other outputs spell the
 * cache and reasoning counts their own way, so each spelling it documents is read.
 */
export function grokUsage(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const usage = value as Record<string, unknown>;
  const inputTokens = count(usage.inputTokens) ?? count(usage.input_tokens);
  const outputTokens = count(usage.outputTokens) ?? count(usage.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cachedReadTokens = count(usage.cachedReadTokens) ?? count(usage.cacheReadTokens) ?? count(usage.cache_read_input_tokens);
  const cachedWriteTokens = count(usage.cachedWriteTokens) ?? count(usage.cacheWriteTokens) ?? count(usage.cache_creation_input_tokens);
  const thoughtTokens = count(usage.thoughtTokens) ?? count(usage.reasoningTokens);
  return {
    totalTokens: count(usage.totalTokens) ?? count(usage.total_tokens) ?? inputTokens + outputTokens,
    inputTokens, outputTokens,
    ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
    ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
    ...(thoughtTokens === undefined ? {} : { thoughtTokens }),
  };
}

const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const questionSchema = z.object({
  toolCallId: z.string().min(1),
  questions: z.array(z.object({
    question: z.string().min(1), multiSelect: z.boolean().nullish(), multi_select: z.boolean().nullish(),
    options: z.array(z.object({ label: z.string().min(1), description: z.string().optional(), preview: z.string().nullish() })),
  })).min(1),
});

function askUserQuestion(params: unknown, requestId: string): ReturnType<AcpQuestionMapper> {
  const parsed = questionSchema.safeParse(params);
  if (!parsed.success) throw invalidQuestion();
  const request = parsed.data;
  requireUnique(request.questions.map((question) => question.question));
  for (const question of request.questions) requireUnique(question.options.map((option) => option.label));
  const questions: Question[] = request.questions.map((question, index) => ({
    id: `question_${index}`, text: question.question,
    kind: question.options.length ? question.multiSelect || question.multi_select ? "choices" : "choice" : "text",
    options: question.options.length ? question.options.map((option) => ({
      value: option.label, label: option.label,
      // A selected preview goes back to Grok too, so it must be visible before submission.
      description: [option.description, option.preview].filter(Boolean).join("\n\n") || undefined,
    })) : undefined,
    other: question.options.length > 0 || undefined,
  }));
  return {
    update: questionUpdate(requestId, "Grok 有问题需要你回答", questions, request.toolCallId),
    answer: (answers) => {
      const selected: Record<string, string[]> = Object.create(null);
      const annotations: Record<string, { notes?: string; preview?: string }> = Object.create(null);
      for (const [index, question] of questions.entries()) {
        const answer = answers.find((entry) => entry.id === question.id);
        if (!answer || (!answer.values.length && !answer.other)) continue;
        const own = question.kind === "text" ? answer.values[0] : answer.other;
        selected[question.text] = question.kind !== "text" && answer.values.length ? answer.values : ["Other"];
        const preview = question.kind === "choice" && answer.values.length === 1
          ? request.questions[index]?.options.find((option) => option.label === answer.values[0])?.preview : undefined;
        if (own || preview) annotations[question.text] = { ...(own ? { notes: own } : {}), ...(preview ? { preview } : {}) };
      }
      return { outcome: "accepted", answers: selected, ...(Object.keys(annotations).length ? { annotations } : {}) };
    },
    // Skipping an interview is a distinct plan-mode action; an ordinary Skip only dismisses this question.
    respond: () => ({ outcome: "cancelled" }),
  };
}

/** Grok's `x.ai/ask_user_question`, and its MCP forms (`x.ai/mcp/elicit`), which answer in `outcome` where ACP's elicitation answers in `action`. */
export function grokQuestion(method: string, params: unknown): AcpQuestionMapper | undefined {
  if (method === "x.ai/ask_user_question" || method === "_x.ai/ask_user_question") return (requestId) => askUserQuestion(params, requestId);
  if (method === "x.ai/mcp/elicit" || method === "_x.ai/mcp/elicit") return (requestId) => formQuestion(params, requestId, "outcome");
  return undefined;
}

class GrokAdapter implements AcpAgentAdapter {
  /** Sessions with the always-approve mode on; mirrored to durable session state. */
  private readonly yoloSessions = new Set<string>();
  /** Of those, the ones Grok itself was told so when they were opened: it doesn't ask in them at all. */
  private readonly toldGrok = new Set<string>();
  /** True once Grok reports a no-ask mode of its own in modes/configOptions: it is then left to Grok. */
  private nativeNoAskMode = false;
  /** What Grok's last session/list named, and whether it has answered one at all. */
  private listed = new Set<string>();
  private listAnswered = false;
  private storageUnrecognised = false;
  /** Only Grok's own CLI keeps its sessions under `~/.grok`. */
  private readonly readsStorage: boolean;
  /** How Grok's guide signs in from a terminal (authentication guide, "Re-authenticate"); the launch command only serves ACP. */
  readonly signInCommand = "grok login";

  constructor(private readonly context: AcpAdapterContext) {
    this.readsStorage = context.command === "grok";
  }

  /**
   * Grok takes always-approve when a session is loaded or resumed
   * (`_meta.yoloMode`, agent-mode guide, "Session `_meta` options"), and
   * `false` on a load turns it off again. That is the only place the guide
   * gives for it, so a session switched while it is open is answered for
   * here until it is next opened (see `autoPermissionOption`).
   */
  sessionMeta(nativeId?: string): Record<string, unknown> {
    const meta: Record<string, unknown> = { askUserQuestion: true };
    if (nativeId && !this.nativeNoAskMode) {
      const chosen = this.context.sessionState(nativeId).get("yolo");
      if (this.isYolo(nativeId)) { meta.yoloMode = true; this.toldGrok.add(nativeId); }
      // Only a session that had it on is told it is off: one that never did is left as Grok has it.
      else if (chosen !== undefined) { meta.yoloMode = false; this.toldGrok.delete(nativeId); }
    }
    return { _meta: meta };
  }

  /** Grok names its models at `initialize` (`_meta.modelState`, in ACP's `models` shape), before any session. */
  initialConfig(initialize: AcpInitializeResult): SessionConfigOption[] {
    const meta = { ...initialize.agentCapabilities?._meta, ...initialize._meta };
    return toConfigOptions({ models: meta.modelState }).map(({ source: _source, ...option }) => option);
  }

  /** A prompt's token counts are in the response's `_meta.usage`, not in ACP's `usage`. */
  promptUsage(response: unknown): unknown {
    return grokUsage(record(record(response)?._meta)?.usage);
  }

  /**
   * Grok's own session updates (`_x.ai/session/update`: a turn completed, a
   * retry, background tasks, a recap). Its guides name them and give no
   * fields, so only token counts are taken, where there are some to read;
   * each kind is counted by name, to show what a later version starts sending.
   */
  notification(method: string, params: unknown): AcpAgentNotification | undefined {
    if (method !== "_x.ai/session/update" && method !== "x.ai/session/update") return undefined;
    const sent = record(params);
    const update = record(sent?.update) ?? sent;
    const kind = typeof update?.sessionUpdate === "string" ? update.sessionUpdate : typeof update?.type === "string" ? update.type : "";
    const unmapped = `${method}:${kind || "(unnamed)"}`;
    if (typeof sent?.sessionId !== "string") return { sessionId: "", unmapped };
    const usage = grokUsage(update?.usage) ?? grokUsage(record(update?._meta)?.usage);
    return usage ? { sessionId: sent.sessionId, usage } : { sessionId: sent.sessionId, unmapped };
  }

  // ── session files ──────────────────────────────────────────────────

  /**
   * Nothing tells a client that a session was deleted in Grok (its extension
   * methods, `_x.ai/session/delete` among them, have no documented parameters
   * and are not used here), so one is noticed by its files being gone.
   * Grok's own list outranks that reading:
   * a session it lists exists, and when it lists one that isn't where we look,
   * its storage has moved again and the files say nothing until we know where.
   */
  sessionInStorage(nativeId: string, cwd: string): NativeSessionAvailability {
    if (!this.readsStorage) return "unknown";
    if (this.listed.has(nativeId)) return "available";
    if (!this.listAnswered || this.storageUnrecognised) return "unknown";
    const onDisk = this.sessionOnDisk(nativeId, cwd);
    return onDisk === undefined ? "unknown" : onDisk ? "available" : "missing";
  }

  listPass(whole: boolean): AcpListPass | undefined {
    if (!this.readsStorage) return undefined;
    // A pass over every directory replaces what Grok listed; one directory's pass only adds to it.
    const seen = whole ? new Set<string>() : this.listed;
    let unrecognised = false;
    return {
      saw: (sessionId, cwd) => {
        seen.add(sessionId); this.listed.add(sessionId);
        if (this.sessionOnDisk(sessionId, cwd) === false) unrecognised = true;
      },
      end: () => {
        this.listed = seen;
        if (unrecognised && !this.storageUnrecognised) this.context.log("lists sessions that are not in its known session folders: its storage is not read until they are found again");
        this.storageUnrecognised = whole ? unrecognised : this.storageUnrecognised || unrecognised;
        this.listAnswered = true;
      },
    };
  }

  /**
   * Hosts up to 0.4.154 knew only Grok 1.x's layout and dropped every 2.x
   * session after a restart, as if the user had deleted it.
   */
  removalMistaken(nativeId: string, cwd: string): boolean {
    if (!this.readsStorage) return false;
    const home = this.home();
    return existsSync(join(home, "agent-host", "sessions", nativeId)) && this.groupedSession(home, nativeId, cwd) === false;
  }

  private home(): string {
    const env = this.context.env;
    return env.GROK_HOME || join(env.HOME || homedir(), ".grok");
  }

  /** Grok 1.x: `sessions/<encoded cwd>/<id>`. Undefined when there is nothing to read. */
  private groupedSession(home: string, nativeId: string, cwd: string): boolean | undefined {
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
  private sessionOnDisk(nativeId: string, cwd: string): boolean | undefined {
    const home = this.home();
    const flat = join(home, "agent-host", "sessions");
    if (existsSync(join(flat, nativeId))) return true;
    const grouped = this.groupedSession(home, nativeId, cwd);
    if (grouped !== undefined) return grouped;
    return existsSync(flat) ? false : undefined;
  }

  // ── always-approve, for a Grok that has no such mode to pick ───────

  private isYolo(nativeId: string): boolean {
    if (this.yoloSessions.has(nativeId)) return true;
    if (this.context.sessionState(nativeId).get("yolo") !== "1") return false;
    this.yoloSessions.add(nativeId);
    return true;
  }

  private setYolo(nativeId: string, enabled: boolean): void {
    if (enabled) this.yoloSessions.add(nativeId);
    else this.yoloSessions.delete(nativeId);
    this.context.sessionState(nativeId).set("yolo", enabled ? "1" : "");
  }

  /** Always-approve is off for the session: a Grok that was told it is on has to be told otherwise, which it takes only on a load. */
  private async turnOff(nativeId: string): Promise<void> {
    this.setYolo(nativeId, false);
    if (!this.toldGrok.has(nativeId)) return;
    try {
      await this.context.reopenSession(nativeId);
    } catch (error) {
      // Not opened again (it is in a turn): Grok still approves everything, and the session goes on saying so.
      this.setYolo(nativeId, true);
      throw error;
    }
  }

  offeredConfig(config: SessionConfigOption[]): SessionConfigOption[] {
    const offered = config.map((entry) => withYoloOption(entry));
    return offered.some((entry) => entry.category === "mode") ? offered : [...offered, DEFAULT_MODES];
  }

  sessionConfig(nativeId: string, config: SourcedConfigOption[]): SourcedConfigOption[] {
    let hasMode = false;
    const yolo = this.isYolo(nativeId);
    const next = config.map((option) => {
      if (option.category !== "mode") return option;
      hasMode = true;
      const nativeNoAsk = option.values.some((entry) => isNoAskMode(entry.value) && entry.value !== YOLO_MODE);
      if (nativeNoAsk) this.nativeNoAskMode = true;
      const augmented = withYoloOption(option);
      if (yolo && !this.nativeNoAskMode && (augmented.current === "default" || augmented.current === YOLO_MODE)) {
        return { ...augmented, current: YOLO_MODE };
      }
      return augmented;
    });
    if (!hasMode) {
      next.push({
        ...DEFAULT_MODES,
        current: yolo ? YOLO_MODE : "default",
        source: "modes",
      });
    }
    return next;
  }

  async selectMode(nativeId: string, option: SourcedConfigOption, value: string): Promise<boolean> {
    if (this.nativeNoAskMode) return false;
    if (value !== YOLO_MODE) {
      if (this.isYolo(nativeId)) await this.turnOff(nativeId);
      return false;
    }
    const previousMode = option.current;
    this.setYolo(nativeId, true);
    // Leave read-only modes (plan / ask) so tool calls actually execute under auto-approve.
    if (previousMode !== "default" && previousMode !== YOLO_MODE) {
      if (option.source === "modes") {
        await this.context.rpc("session/set_mode", { sessionId: nativeId, modeId: "default" }).catch(() => {});
      } else {
        await this.context.rpc("session/set_config_option", { sessionId: nativeId, configId: option.id, value: "default" }).catch(() => {});
      }
    }
    this.context.approvePermissions(nativeId, pickAllowOnce);
    return true;
  }

  modeChanged(nativeId: string, modeId: string): void {
    // Grok moved the session to a mode of its own (plan, ask): always-approve no longer describes it.
    // One Grok was told about keeps it: Grok still has it on, and it shows again once Grok is back in its default mode.
    if (!this.nativeNoAskMode && this.isYolo(nativeId) && !this.toldGrok.has(nativeId) && modeId !== "default" && modeId !== YOLO_MODE) this.setYolo(nativeId, false);
  }

  /** For a session switched to always-approve while open, and for a Grok that asks although it was told (a leader that restarted). */
  autoPermissionOption(nativeId: string, options: AcpPermissionOption[]): string | undefined {
    return this.isYolo(nativeId) ? pickAllowOnce(options) : undefined;
  }

  stopped(): void {
    this.yoloSessions.clear();
    this.toldGrok.clear();
  }

  // ── questions and /btw ─────────────────────────────────────────────

  question(method: string, params: unknown): AcpQuestionMapper | undefined {
    return grokQuestion(method, params);
  }

  /**
   * Grok's `/btw` (`_x.ai/btw`): answered from the session's context and kept
   * out of it. It doesn't remember earlier side questions, so they go along
   * with the new one.
   */
  async sideAsk(nativeId: string, request: SideRequest, out: SideOutput, signal: AbortSignal): Promise<void> {
    const question = request.history.length === 0
      ? request.question
      : `${request.history.map((turn) => `Earlier side question: ${turn.question}\nYour answer: ${turn.answer}`).join("\n\n")}\n\nSide question now: ${request.question}`;
    const asked = this.context.rpc<{ answer?: unknown; result?: { answer?: unknown } }>("_x.ai/btw", { sessionId: nativeId, question }, 180_000)
      .catch((error: unknown) => {
        if (error instanceof RpcError && error.code === -32601) throw RpcError.app("not_supported", `这个版本的 ${this.context.label} 没有 /btw：请更新它`);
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
}

export const grokAdapter = (context: AcpAdapterContext): AcpAgentAdapter => new GrokAdapter(context);
