import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEvent, SessionNotice, SessionUpdate } from "@linkshell/wire";
import { AcpDriver, type AcpAgentSpec } from "../src/drivers/acp/driver.js";
import { ACP_AGENTS } from "../src/drivers/registry.js";
import type { LaunchSpec } from "../src/drivers/types.js";
import { connectHost } from "../src/rpc/client.js";
import { startHost, type RunningHost } from "../src/host.js";

// What agents do that plain ACP doesn't say, and what they declare and don't
// do, with the fake agent behaving as each of them does.

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url));
chmodSync(FAKE_ACP, 0o755);

async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const running: { host: RunningHost; home: string }[] = [];
const old = (title: string) => ({ cwd: "/w", title, updatedAt: "2026-09-01T00:00:00.000Z", mode: "default", model: "fast", history: [{ role: "user", id: `${title}-u`, text: "hi" }, { role: "agent", id: `${title}-a`, text: "hello" }] });

/** `agent`: the fake stands in for that agent, with the adapter the registry gives it. */
async function setup(options: { env?: Record<string, string>; store?: Record<string, unknown>; agent?: string; discover?: boolean } = {}) {
  const agent = options.agent ?? "fake";
  const home = mkdtempSync(join(tmpdir(), "lsh-acp-agents-"));
  const files = { store: join(home, "store.json"), calls: join(home, "calls.log"), opens: join(home, "opens.log"), permissions: join(home, "permissions.log"), auth: join(home, "auth.log") };
  if (options.store) writeFileSync(files.store, JSON.stringify(options.store));
  const spec: AcpAgentSpec = {
    id: agent, label: agent === "fake" ? "Fake" : agent, tier: "remote", command: FAKE_ACP, args: [], version: { command: FAKE_ACP, args: ["--version"] },
    discover: options.discover ?? true, adapter: ACP_AGENTS.find((entry) => entry.id === agent)?.adapter,
  };
  const logs: string[] = [];
  const env = { ...process.env, FAKE_ACP_STORE: files.store, FAKE_ACP_CALL_LOG: files.calls, FAKE_ACP_OPEN_LOG: files.opens, FAKE_ACP_PERMISSION_LOG: files.permissions, FAKE_ACP_AUTH_LOG: files.auth, ...options.env };
  const host = await startHost({ home, version: "test", discoveryIntervalMs: 0, drivers: () => [new AcpDriver(spec, { env, hostVersion: "test" })], log: (line) => { logs.push(line); } });
  running.push({ host, home });
  const client = await connectHost(host.paths.hostSocket);
  const events: SessionEvent[] = [];
  client.on("session.event", (event) => events.push(event));
  const of = (id: string) => events.filter((event) => event.sessionId === id).map((event) => event.update);
  const kind = <K extends SessionUpdate["sessionUpdate"]>(id: string, name: K) => of(id).filter((update): update is Extract<SessionUpdate, { sessionUpdate: K }> => update.sessionUpdate === name);
  const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : [];
  const driver = (host.hub as unknown as { drivers: Map<string, AcpDriver> }).drivers.get(agent)!;
  return {
    host, client, driver, logs, agent, of, kind, files,
    calls: (method: string) => lines(files.calls).filter((line) => line === method).length,
    opens: () => lines(files.opens),
    permissions: () => lines(files.permissions),
    text: (id: string) => kind(id, "agent_message_chunk").map((update) => update.content.type === "text" ? update.content.text : "").join(""),
    ended: (id: string) => kind(id, "ls_turn").filter((update) => update.state === "ended").length,
    async open(cwd = "/w") {
      const { session } = await client.call("sessions.create", { agent, cwd });
      await client.call("sessions.subscribe", { sessionId: session.id, fromSeq: 0 });
      return session;
    },
    async turn(sessionId: string, text: string, turns = 1) {
      await client.call("sessions.prompt", { sessionId, clientMessageId: `m-${text}`, content: [{ type: "text", text }] });
      await waitFor(() => this.ended(sessionId) >= turns);
    },
    /** The agent's process dies and comes back: sessions are opened again when next used. */
    async restartAgent() {
      const internals = driver as unknown as { connection: { stop(): Promise<void> }; onExit(reason: string): void };
      await internals.connection.stop();
      internals.onExit("test kill");
      await waitFor(() => host.machineInfo().agents[0]?.problem === undefined, 10_000);
    },
  };
}

afterEach(async () => {
  for (const { host, home } of running.splice(0)) {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

describe("what an agent sends that has no mapping", () => {
  it("is said once in the log and counted every time, by kind and name", async () => {
    const t = await setup();
    const session = await t.open();
    await t.turn(session.id, "UNKNOWN_KINDS");
    // The request is still refused, as before.
    expect(t.text(session.id)).toContain("refused: -32601");
    expect(t.driver.unmapped).toEqual(expect.arrayContaining([
      { kind: "update", name: "brand_new_kind", count: 2 },
      { kind: "notification", name: "vendor/progress", count: 2 },
      { kind: "request", name: "vendor/create_plan", count: 1 },
    ]));
    for (const name of ["brand_new_kind", "vendor/progress", "vendor/create_plan"]) expect(t.logs.filter((line) => line.includes(`"${name}"`))).toHaveLength(1);
    // A kind LinkShell knows, sent with nothing to show, is not news.
    expect(t.driver.unmapped.some((entry) => entry.name.includes("message_chunk"))).toBe(false);
  });
});

describe("a capability the agent declares and answers Method not found for", () => {
  it("opens a session by resuming it when session/load is missing, and doesn't ask for a load again", async () => {
    const t = await setup({ env: { FAKE_ACP_MISSING_METHODS: "session/load" }, store: { one: old("One"), two: old("Two") } });
    await t.client.call("sessions.subscribe", { sessionId: "fake:one", fromSeq: 0 });
    expect(t.kind("fake:one", "ls_notice")[0]).toMatchObject({ title: "这个 AI 暂不提供以往消息" });
    await t.turn("fake:one", "still works");
    expect(t.text("fake:one")).toBe("echo: still works");
    await t.client.call("sessions.subscribe", { sessionId: "fake:two", fromSeq: 0 });
    expect(t.calls("session/load")).toBe(1);
    expect(t.calls("session/resume")).toBe(2);
    expect(t.logs.filter((line) => line.includes("declares loadSession but answers Method not found"))).toHaveLength(1);
    expect(t.driver.behavior.history).toBe("resume-only");
  });

  it("says a session can't be opened when neither load nor resume is there", async () => {
    const t = await setup({ env: { FAKE_ACP_MISSING_METHODS: "session/load,session/resume" }, store: { one: old("One") } });
    const notices: SessionNotice[] = [];
    t.client.on("session.notice", ({ notice }) => notices.push(notice));
    await t.client.call("sessions.subscribe", { sessionId: "fake:one", fromSeq: 0 });
    expect(notices).toEqual([expect.objectContaining({ description: expect.stringContaining("不支持恢复以往会话") })]);
    expect([t.calls("session/load"), t.calls("session/resume")]).toEqual([1, 1]);
    expect(t.driver.behavior.history).toBe("unavailable");
  });

  it("stops listing sessions, without failing discovery each time", async () => {
    const t = await setup({ env: { FAKE_ACP_MISSING_METHODS: "session/list" }, store: { one: old("One") } });
    await t.host.hub.refreshDiscovery();
    await t.host.hub.refreshDiscovery();
    expect(t.calls("session/list")).toBe(1);
    expect((await t.client.call("sessions.list", {})).sessions).toEqual([]);
    expect(t.logs.some((line) => line.includes("discovery failed"))).toBe(false);
  });
});

describe("listing sessions made outside LinkShell", () => {
  it("follows what the running agent declares: one not started with the host is listed once it has been used", async () => {
    const t = await setup({ discover: false, store: { outside: old("Made in the agent's own CLI") } });
    expect((await t.client.call("sessions.list", {})).sessions).toEqual([]);
    expect(t.calls("initialize")).toBe(0);
    await t.open();
    await t.host.hub.refreshDiscovery();
    expect((await t.client.call("sessions.list", {})).sessions.map((session) => session.id)).toContain("fake:outside");
  });
});

describe("signing in", () => {
  const google = { id: "oauth-personal", name: "Log in with Google" };
  const apiKey = { id: "gemini-api-key", name: "Gemini API key", _meta: { "api-key": { provider: "google" } } };
  const gateway = { id: "gateway", name: "AI API Gateway", _meta: { gateway: { protocol: "google", restartRequired: "false" } } };
  const terminalAuth = { id: "copilot-login", name: "Log in with Copilot CLI", description: "Run `copilot login` in the terminal", _meta: { "terminal-auth": { command: "/opt/copilot", args: ["login"], label: "Copilot Login" } } };

  it("names the command to run only when a sign-in method is one, and the agent's methods otherwise", async () => {
    const asServer = await setup({ env: { FAKE_ACP_SIGNED_OUT: "1", FAKE_ACP_AUTH_METHODS: JSON.stringify([google, apiKey]) } });
    const refused = await asServer.client.call("sessions.create", { agent: "fake", cwd: "/w" }).catch((error: unknown) => error as Error);
    expect(refused).toMatchObject({ message: "Fake 未登录：请用它的登录方式（Log in with Google、Gemini API key）登录，然后再试。", data: { code: "not_logged_in" } });

    const withCommand = await setup({ env: { FAKE_ACP_SIGNED_OUT: "1", FAKE_ACP_AUTH_METHODS: JSON.stringify([terminalAuth]) } });
    await expect(withCommand.client.call("sessions.create", { agent: "fake", cwd: "/w" })).rejects.toMatchObject({ message: "Fake 未登录：在电脑终端运行 /opt/copilot login 并登录，然后再试。" });

    const acpTerminal = await setup({ env: { FAKE_ACP_SIGNED_OUT: "1" } });
    await expect(acpTerminal.client.call("sessions.create", { agent: "fake", cwd: "/w" })).rejects.toMatchObject({ message: `Fake 未登录：在电脑终端运行 ${FAKE_ACP} login 并登录，然后再试。` });

    const silent = await setup({ env: { FAKE_ACP_SIGNED_OUT: "1", FAKE_ACP_AUTH_METHODS: "[]" } });
    await expect(silent.client.call("sessions.create", { agent: "fake", cwd: "/w" })).rejects.toMatchObject({ message: "Fake 未登录：请先在电脑上完成 Fake 的登录，然后再试。" });

    // An agent whose methods name no command, and whose adapter knows the one its guide gives.
    const grok = await setup({ agent: "grok", env: { FAKE_ACP_SIGNED_OUT: "1", FAKE_ACP_AUTH_METHODS: JSON.stringify([{ id: "cached_token", name: "Cached login" }]) } });
    await expect(grok.client.call("sessions.create", { agent: "grok", cwd: "/w" })).rejects.toMatchObject({ message: "grok 未登录：在电脑终端运行 grok login 并登录，然后再试。" });
  });

  it("runs a method's terminal-auth command in a terminal instead of calling authenticate", async () => {
    const t = await setup({ env: { FAKE_ACP_AUTH_METHODS: JSON.stringify([terminalAuth]) } });
    const { features } = await t.client.call("agents.acp", { agent: "fake" });
    expect(features.authMethods).toEqual([{ id: "copilot-login", name: "Log in with Copilot CLI", description: "Run `copilot login` in the terminal", type: "terminal" }]);
    const launched: LaunchSpec[] = [];
    (t.driver as unknown as { host: { loginTerminal(agent: string, launch: LaunchSpec): Promise<unknown> } }).host.loginTerminal = async (_agent, launch) => {
      launched.push(launch);
      return { terminalId: "login-terminal", exited: new Promise<number | null>(() => {}) };
    };
    expect(await t.client.call("agents.authenticate", { agent: "fake", methodId: "copilot-login" })).toEqual({ terminalId: "login-terminal" });
    expect(launched).toEqual([{ command: "/opt/copilot", args: ["login"], env: {} }]);
    expect(t.calls("authenticate")).toBe(0);
  });

  it("offers no method that needs an API key or a gateway sent along, and sends no request for one", async () => {
    const t = await setup({ env: { FAKE_ACP_AUTH_METHODS: JSON.stringify([google, apiKey, gateway]) } });
    const { features } = await t.client.call("agents.acp", { agent: "fake" });
    expect(features.authMethods).toEqual([{ id: "oauth-personal", name: "Log in with Google", type: "agent" }]);
    await expect(t.client.call("agents.authenticate", { agent: "fake", methodId: "gemini-api-key" })).rejects.toMatchObject({ data: { code: "not_supported" }, message: expect.stringContaining("在电脑上") });
    await expect(t.client.call("agents.authenticate", { agent: "fake", methodId: "gateway" })).rejects.toMatchObject({ data: { code: "not_supported" } });
    expect(t.calls("authenticate")).toBe(0);
  });
});

describe("modes identified by a URL", () => {
  const modes = ["agent", "plan", "yolo"].map((name) => `https://agent.test/protocol/session-modes#${name}`);

  it("are a plan turn and a no-ask mode by the name after the #", async () => {
    const t = await setup({ env: { FAKE_ACP_MODES: modes.join(",") } });
    const session = await t.open();
    await t.client.call("sessions.setConfig", { sessionId: session.id, optionId: "mode", value: modes[1]! });
    await t.turn(session.id, "think first");
    expect(t.kind(session.id, "ls_turn").find((update) => update.state === "started")).toMatchObject({ mode: "plan" });

    await t.client.call("sessions.setConfig", { sessionId: session.id, optionId: "mode", value: modes[2]! });
    await t.client.call("sessions.prompt", { sessionId: session.id, clientMessageId: "run", content: [{ type: "text", text: "RUN it" }] });
    const request = await waitFor(() => t.kind(session.id, "ls_permission")[0]);
    expect(request.detail).toBe("echo hi\n\n当前是不询问的模式，Fake 仍要求确认这一步。");
    await t.client.call("sessions.cancel", { sessionId: session.id });
  });
});

describe("Gemini", () => {
  it("takes its [MODE_UPDATE] message as the mode change it is, and shows no such message", async () => {
    const t = await setup({ agent: "gemini" });
    const session = await t.open();
    await t.turn(session.id, "MODE_UPDATE please");
    expect(t.text(session.id)).toBe("echo: MODE_UPDATE please");
    expect(t.kind(session.id, "current_mode_update")).toEqual([{ sessionUpdate: "current_mode_update", currentModeId: "plan" }]);
    // The session is in that mode from here on: its next turn is a plan turn.
    await t.turn(session.id, "next", 2);
    expect(t.kind(session.id, "ls_turn").filter((update) => update.state === "started").map((update) => update.mode)).toEqual([undefined, "plan"]);
    expect(t.driver.unmapped).toEqual([]);
  });

  it("is the only one read that way: another agent's same words are a message", async () => {
    const t = await setup();
    const session = await t.open();
    await t.turn(session.id, "MODE_UPDATE please");
    expect(t.text(session.id)).toBe("[MODE_UPDATE] planecho: MODE_UPDATE please");
    expect(t.kind(session.id, "current_mode_update")).toEqual([]);
  });
});

describe("Grok", () => {
  const usage = (id: string, t: Awaited<ReturnType<typeof setup>>) => t.kind(id, "usage_update").filter((update) => update.tokens);

  it("counts a prompt's tokens from the response's _meta.usage", async () => {
    const t = await setup({ agent: "grok", env: { FAKE_ACP_META_USAGE: JSON.stringify({ inputTokens: 120, outputTokens: 30, cacheReadTokens: 80 }) } });
    const session = await t.open();
    await t.turn(session.id, "hello");
    expect(usage(session.id, t)).toEqual([expect.objectContaining({
      tokens: { totalTokens: 150, inputTokens: 120, outputTokens: 30, cachedReadTokens: 80 },
      accounting: expect.objectContaining({ id: "m-hello", scope: "turn" }),
    })]);
  });

  it("counts the tokens its own turn-completed update carries, and counts its other updates by name", async () => {
    const t = await setup({ agent: "grok" });
    const session = await t.open();
    await t.turn(session.id, "XAI_UPDATES");
    expect(usage(session.id, t)).toEqual([expect.objectContaining({
      tokens: { totalTokens: 120, inputTokens: 100, outputTokens: 20, cachedReadTokens: 60 },
      // The turn's own id: the same turn reported twice (here and in the prompt's response) is counted once.
      accounting: expect.objectContaining({ id: "m-XAI_UPDATES", scope: "turn" }),
    })]);
    expect(t.driver.unmapped).toEqual([{ kind: "notification", name: "_x.ai/session/update:retry_state", count: 2 }]);

    // To an agent that isn't Grok these are three notifications nobody knows.
    const plain = await setup();
    const other = await plain.open();
    await plain.turn(other.id, "XAI_UPDATES");
    expect(usage(other.id, plain)).toEqual([]);
    expect(plain.driver.unmapped).toEqual([{ kind: "notification", name: "_x.ai/session/update", count: 3 }]);
  });

  it("offers the models it names at initialize before there is any session", async () => {
    const modelState = { currentModelId: "grok-code", availableModels: [{ modelId: "grok-4", name: "Grok 4" }, { modelId: "grok-code", name: "Grok Code" }] };
    const t = await setup({ agent: "grok", env: { FAKE_ACP_INIT_META: JSON.stringify({ modelState }) } });
    expect(await t.client.call("agents.models", { agent: "grok" })).toMatchObject({
      models: [{ value: "grok-4", name: "Grok 4" }, { value: "grok-code", name: "Grok Code" }], current: "grok-code",
    });
    // A session's own list is what is offered from then on.
    await t.open();
    expect((await t.client.call("agents.models", { agent: "grok" })).models.map((model) => model.value)).toEqual(["fast", "smart"]);

    const plain = await setup({ env: { FAKE_ACP_INIT_META: JSON.stringify({ modelState }) } });
    expect(await plain.client.call("agents.models", { agent: "fake" })).toEqual({ models: [] });
  });

  it("approves once at a time for a session switched to always-approve, tells Grok when it is next opened, and tells it when it is off", async () => {
    const t = await setup({ agent: "grok", env: { FAKE_ACP_MODES: "default,plan" } });
    const session = await t.open();
    expect(t.opens()).toEqual(['session/new {"askUserQuestion":true}']);
    await t.client.call("sessions.setConfig", { sessionId: session.id, optionId: "mode", value: "yolo" });
    await t.turn(session.id, "RUN one", 1);
    // Never the answer Grok keeps for the project.
    expect(t.permissions()).toEqual(["allow-once"]);
    expect(t.kind(session.id, "ls_permission")).toEqual([]);

    await t.restartAgent();
    await t.turn(session.id, "RUN two", 2);
    expect(t.opens().at(-1)).toBe('session/load {"askUserQuestion":true,"yoloMode":true}');
    // Grok doesn't ask in a session it was told about.
    expect(t.permissions()).toEqual(["allow-once", "allow-unasked"]);
    const said = t.text(session.id);

    await t.client.call("sessions.setConfig", { sessionId: session.id, optionId: "mode", value: "default" });
    expect(t.opens().at(-1)).toBe('session/load {"askUserQuestion":true,"yoloMode":false}');
    // Opened again, not shown again.
    expect(t.text(session.id)).toBe(said);
    expect(t.kind(session.id, "ls_config").at(-1)?.options.find((option) => option.category === "mode")).toMatchObject({ current: "default" });
    await t.client.call("sessions.prompt", { sessionId: session.id, clientMessageId: "three", content: [{ type: "text", text: "RUN three" }] });
    const request = await waitFor(() => t.kind(session.id, "ls_permission")[0]);
    await t.client.call("sessions.permission", { sessionId: session.id, requestId: request.requestId, optionId: "reject" });
    await waitFor(() => t.ended(session.id) === 3);
    expect(t.permissions()).toEqual(["allow-once", "allow-unasked", "reject"]);
  }, 20_000);

  it("keeps always-approve on, and says why, when it is turned off in the middle of a turn", async () => {
    const t = await setup({ agent: "grok", env: { FAKE_ACP_MODES: "default,plan" } });
    const session = await t.open();
    await t.client.call("sessions.setConfig", { sessionId: session.id, optionId: "mode", value: "yolo" });
    await t.turn(session.id, "first");
    await t.restartAgent();
    await t.client.call("sessions.prompt", { sessionId: session.id, clientMessageId: "slow", content: [{ type: "text", text: "SLOW" }] });
    await waitFor(() => t.kind(session.id, "ls_turn").filter((update) => update.state === "started").length === 2);
    await expect(t.client.call("sessions.setConfig", { sessionId: session.id, optionId: "mode", value: "default" })).rejects.toMatchObject({ data: { code: "busy" } });
    await waitFor(() => t.ended(session.id) === 2);
    expect(t.opens().filter((line) => line.includes('"yoloMode":false'))).toEqual([]);
    await t.turn(session.id, "RUN after", 3);
    expect(t.permissions()).toEqual(["allow-unasked"]);
  }, 20_000);
});
