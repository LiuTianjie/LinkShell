import type { SessionConfigOption } from "@linkshell/wire";
import type { NativeSessionAvailability, SideOutput, SideRequest } from "../types.js";
import type { SourcedConfigOption } from "./mapper.js";
import type { AcpQuestionMapper } from "./questions.js";

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

/** What an adapter may use of the driver it serves: nothing else of the driver is its business. */
export interface AcpAdapterContext {
  readonly label: string;
  /** The command the agent is configured to run as. A stand-in (a test's, a wrapper) keeps no files where the real one does. */
  readonly command: string;
  /** The environment the agent runs in. */
  readonly env: NodeJS.ProcessEnv;
  rpc<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
  /** Durable values of one session (they survive host restarts). */
  sessionState(nativeId: string): { get(key: string): string | undefined; set(key: string, value: string): void };
  /** Answers each of the session's pending permission requests with the option `pick` chooses; one it chooses none for stays pending. */
  approvePermissions(nativeId: string, pick: (options: AcpPermissionOption[]) => string | undefined): void;
  log(message: string): void;
}

/** One `session/list` pass, as the adapter is told of it. */
export interface AcpListPass {
  saw(sessionId: string, cwd: string): void;
  /** The agent answered the whole pass (or as much of it as was asked for). */
  end(): void;
}

/**
 * What one agent does differently from plain ACP. The generic driver calls
 * these where its behaviour would otherwise depend on which agent it drives;
 * every member is optional, and an agent with none needs no adapter.
 */
export interface AcpAgentAdapter {
  /** Extra fields for the requests that open a session (`session/new`, `load`, `resume`, `fork`). */
  sessionMeta?(): Record<string, unknown>;

  /** What the agent's own records say of a session the driver doesn't hold (see `AgentDriver.nativeSessionAvailability`). */
  sessionInStorage?(nativeId: string, cwd: string): NativeSessionAvailability;
  /** Follows a `session/list` pass, for an agent whose list says more than its files. `whole`: of every directory, not one. */
  listPass?(whole: boolean): AcpListPass | undefined;
  /** See `AgentDriver.removalMistaken`. */
  removalMistaken?(nativeId: string, cwd: string): boolean;

  /** The settings offered to a session not yet created (`agents.models`), from the ones the agent gave its latest. */
  offeredConfig?(config: SessionConfigOption[]): SessionConfigOption[];
  /** A session's settings as the user sees them, from the ones the agent reports. */
  sessionConfig?(nativeId: string, config: SourcedConfigOption[]): SourcedConfigOption[];
  /** The user picks `value` for the session's mode. True: the adapter took the choice, and the agent isn't sent it. */
  selectMode?(nativeId: string, option: SourcedConfigOption, value: string): Promise<boolean>;
  /** The agent says the session's mode changed. */
  modeChanged?(nativeId: string, modeId: string): void;
  /** The option that answers a permission request without asking the user, if this session isn't to be asked. */
  autoPermissionOption?(nativeId: string, options: AcpPermissionOption[]): string | undefined;

  /** The agent's own question requests (not ACP's `elicitation/create`): how to show one, when `method` is one. */
  question?(method: string, params: unknown): AcpQuestionMapper | undefined;
  /** The agent's questions name no session: one goes to the session whose tool call it names, or to the only one running. */
  readonly questionsOmitSession?: boolean;

  /** Answers a side question the agent's own way; having this is what gives the agent side conversations. */
  sideAsk?(nativeId: string, request: SideRequest, out: SideOutput, signal: AbortSignal): Promise<void>;

  /** The token counts a prompt reports are the session's running totals, not that prompt's own. */
  readonly usageScope?: "session";

  /** The driver stopped: let go of what is only remembered, not kept. */
  stopped?(): void;
}
