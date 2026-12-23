import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { DriverHost } from "../src/drivers/types.js";
import { AcpDriver, type AcpAgentSpec } from "../src/drivers/acp/driver.js";
import { ACP_AGENTS, defaultDrivers, remoteDriver } from "../src/drivers/registry.js";
import { startHost, type RunningHost } from "../src/host.js";
import { connectHost } from "../src/rpc/client.js";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url));
chmodSync(FAKE_ACP, 0o755);

const CHINESE_AGENT_IDS = [
  "qwen",
  "kimi",
  "codebuddy",
  "qoder",
  "minimax",
  "trae",
  "deepseek",
  "glm",
  "comate",
] as const;

const running: { host: RunningHost; home: string }[] = [];

afterEach(async () => {
  while (running.length) {
    const entry = running.pop()!;
    await entry.host.stop();
    rmSync(entry.home, { recursive: true, force: true });
  }
});

describe("mainstream Chinese ACP agents registry", () => {
  it("registers all mainstream Chinese coding agents with their verified ACP launch specs", () => {
    const byId = new Map(ACP_AGENTS.map((spec) => [spec.id, spec]));
    for (const id of CHINESE_AGENT_IDS) {
      expect(byId.has(id), `missing built-in agent: ${id}`).toBe(true);
    }

    expect(byId.get("qwen")).toMatchObject({ command: "qwen", args: ["--acp"] });
    expect(byId.get("kimi")).toMatchObject({ command: "kimi", args: ["acp"] });
    // The entry point that serves any directory; `codebuddy --acp` (one directory) is what an older install has.
    expect(byId.get("codebuddy")).toMatchObject({
      command: "codebuddy-acp-server",
      args: [],
      version: false,
      alternatives: [
        { command: "codebuddy", args: ["--acp"] },
        { command: "codebuddy-code", args: ["--acp"] },
      ],
    });
    expect(byId.get("cline")).toMatchObject({ command: "cline", args: ["--acp"] });
    expect(byId.get("kilo")).toMatchObject({ command: "kilo", args: ["acp"] });
    expect(byId.get("qoder")).toMatchObject({
      command: "qodercli",
      args: ["--acp"],
      alternatives: [
        { command: "qoder", args: ["--acp"] },
        { command: "qoder", args: ["acp"] },
      ],
    });
    expect(byId.get("minimax")).toMatchObject({
      command: "mcode",
      args: ["acp"],
      alternatives: [{ command: "code-acp", args: ["acp"] }],
    });
    expect(byId.get("trae")).toMatchObject({
      command: "traecli",
      args: ["acp", "serve"],
      alternatives: [{ command: "trae-cli", args: ["acp", "serve"] }],
    });
    expect(byId.get("deepseek")).toMatchObject({ command: "dsh", args: ["--profile", "acp"] });
    // glm-acp-agent does not handle --version and blocks on stdio unless given --help.
    expect(byId.get("glm")).toMatchObject({
      command: "glm-acp-agent",
      args: [],
      version: { command: "glm-acp-agent", args: ["--help"] },
    });
    // iFlow CLI was shut down on 2026-04-17.
    expect(byId.has("iflow")).toBe(false);
    expect(byId.get("comate")).toMatchObject({ command: "comate-acp", args: [] });
  });

  it("resolves defaultDrivers() metadata and ACP capabilities for all 9 Chinese agents plus cline and kilo", async () => {
    const drivers = defaultDrivers({
      hostVersion: "test",
      codexSocket: join(tmpdir(), "codex-unused.sock"),
      env: { PATH: "" },
    });
    const noopHost = {
      discovered: () => {},
      missing: () => {},
      sessionInvalid: () => {},
      update: () => {},
      replay: () => {},
      summary: () => {},
      interaction: () => {},
      agentChanged: () => {},
    };
    const byId = new Map(drivers.map((driver) => [driver.id, driver]));
    for (const id of [...CHINESE_AGENT_IDS, "cline", "kilo"]) {
      const driver = byId.get(id);
      expect(driver, `defaultDrivers() missing ${id}`).toBeDefined();
      expect(driver!.tier).toBe("remote");
      expect(driver!.label.length).toBeGreaterThan(0);
      expect(driver!.capabilities.acp).toBe(true);
      const status = await driver!.start(noopHost);
      expect(status.installed).toBe(false);
      await driver!.stop();
    }
  });

  it("prevents custom ACP agents from shadowing built-in Chinese agent IDs", () => {
    for (const id of CHINESE_AGENT_IDS) {
      expect(() =>
        remoteDriver({ id, label: id, transport: "stdio", command: "echo", args: [] }, { hostVersion: "test" }),
      ).toThrow("自定义 Agent ID 不能覆盖内置 AI");
    }
  });

  it("falls back to alternative launch binaries when the primary command is missing", async () => {
    const home = mkdtempSync(join(tmpdir(), "lsh-cn-acp-"));
    const spec: AcpAgentSpec = {
      id: "minimax",
      label: "MiniMax Code",
      tier: "remote",
      command: "definitely-not-installed-mcode-binary",
      args: ["acp"],
      alternatives: [
        {
          command: FAKE_ACP,
          args: [],
          version: { command: FAKE_ACP, args: ["--version"] },
        },
      ],
    };
    const host = await startHost({
      home,
      version: "test",
      drivers: () => [new AcpDriver(spec, { env: { ...process.env, FAKE_ACP_STORE: join(home, "store.json") }, hostVersion: "test" })],
      log: () => {},
    });
    running.push({ host, home });

    const client = await connectHost(host.paths.hostSocket);
    try {
      const { agents } = await client.call("machine.info", {});
      const minimax = agents.find((entry) => entry.id === "minimax");
      expect(minimax?.installed).toBe(true);
      expect(minimax?.version).toBeTruthy();

      const { session } = await client.call("sessions.create", { agent: "minimax", cwd: home });
      expect(session.agent).toBe("minimax");
    } finally {
      client.close();
    }
  });

  it("reports the resolved alternative command when an agent requires login", async () => {
    const home = mkdtempSync(join(tmpdir(), "lsh-cn-auth-"));
    const spec: AcpAgentSpec = {
      id: "qoder",
      label: "Qoder",
      tier: "remote",
      command: "definitely-not-installed-qodercli-binary",
      args: ["--acp"],
      alternatives: [
        {
          command: FAKE_ACP,
          args: [],
          version: { command: FAKE_ACP, args: ["--version"] },
        },
      ],
    };
    const host = await startHost({
      home,
      version: "test",
      drivers: () => [
        new AcpDriver(spec, {
          env: { ...process.env, FAKE_ACP_STORE: join(home, "store.json"), FAKE_ACP_SIGNED_OUT: "1" },
          hostVersion: "test",
        }),
      ],
      log: () => {},
    });
    running.push({ host, home });

    const client = await connectHost(host.paths.hostSocket);
    try {
      await expect(client.call("sessions.create", { agent: "qoder", cwd: home })).rejects.toThrow(FAKE_ACP);
    } finally {
      client.close();
    }
  });

  it("still shows what was said in a session of an agent that is no longer built in, and refuses a new message in words", async () => {
    const home = mkdtempSync(join(tmpdir(), "lsh-cn-retired-"));
    const env = { ...process.env, FAKE_ACP_STORE: join(home, "store.json") };
    const retired: AcpAgentSpec = { id: "iflow", label: "iFlow", tier: "remote", command: FAKE_ACP, args: [], version: { command: FAKE_ACP, args: ["--version"] } };
    const first = await startHost({ home, version: "test", drivers: () => [new AcpDriver(retired, { env, hostVersion: "test" })], log: () => {} });
    const before = await connectHost(first.paths.hostSocket);
    const { session } = await before.call("sessions.create", { agent: "iflow", cwd: home });
    await before.call("sessions.subscribe", { sessionId: session.id, fromSeq: 0 });
    await before.call("sessions.prompt", { sessionId: session.id, clientMessageId: "a", content: [{ type: "text", text: "hello" }] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    before.close();
    await first.stop();

    // The next host version has no such agent.
    const host = await startHost({ home, version: "test", drivers: () => [], log: () => {} });
    running.push({ host, home });
    const client = await connectHost(host.paths.hostSocket);
    try {
      const said: string[] = [];
      client.on("session.event", ({ update }) => { if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") said.push(update.content.text); });
      expect((await client.call("sessions.list", {})).sessions.map((entry) => entry.id)).toEqual([session.id]);
      const opened = await client.call("sessions.subscribe", { sessionId: session.id, fromSeq: 0 });
      expect(opened.session.id).toBe(session.id);
      expect(said.join("")).toBe("echo: hello");
      await expect(client.call("sessions.prompt", { sessionId: session.id, clientMessageId: "b", content: [{ type: "text", text: "again" }] }))
        .rejects.toMatchObject({ message: "iFlow 已停止服务：这个会话只能查看已有的内容" });
    } finally {
      client.close();
    }
  });
});

describe("a fallback command with a name any product could install", () => {
  const cursor = ACP_AGENTS.find((spec) => spec.id === "cursor")!;
  const homes: string[] = [];
  afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

  /** A machine with one program on PATH; running it at all leaves a mark. */
  function machine() {
    const home = mkdtempSync(join(tmpdir(), "lsh-launch-"));
    homes.push(home);
    const mark = join(home, "ran");
    const logs: string[] = [];
    return {
      home, logs,
      program(path: string) {
        mkdirSync(dirname(join(home, path)), { recursive: true });
        writeFileSync(join(home, path), `#!/bin/sh\necho ran >> "${mark}"\necho "tool 9.8.7"\n`);
        chmodSync(join(home, path), 0o755);
      },
      link(path: string, target: string) {
        mkdirSync(dirname(join(home, path)), { recursive: true });
        symlinkSync(target, join(home, path));
      },
      ran: () => existsSync(mark),
      async status(pathDir: string, spec: AcpAgentSpec = cursor) {
        const driver = new AcpDriver(spec, { env: { HOME: home, PATH: join(home, pathDir) }, hostVersion: "test" });
        const status = await driver.start({ log: (line: string) => { logs.push(line); } } as unknown as DriverHost);
        await driver.stop();
        return status;
      },
    };
  }

  it("is not used when the file it resolves to is another agent's (Grok links an `agent` too)", async () => {
    const m = machine();
    m.program(".grok/downloads/grok-1.0.44-darwin-arm64");
    m.link(".grok/bin/agent", "../downloads/grok-1.0.44-darwin-arm64");
    m.link(".local/bin/agent", join(m.home, ".grok/downloads/grok-1.0.44-darwin-arm64"));
    expect(await m.status(".grok/bin")).toEqual({ installed: false });
    expect(await m.status(".local/bin")).toEqual({ installed: false });
    // Not even asked for its version.
    expect(m.ran()).toBe(false);
    expect(m.logs.some((line) => line.includes("grok's program"))).toBe(true);
  });

  it("is used when the file it resolves to is this agent's", async () => {
    const m = machine();
    m.program(".local/share/cursor-agent/versions/2026.12.01/cursor-agent");
    m.link(".local/bin/agent", join(m.home, ".local/share/cursor-agent/versions/2026.12.01/cursor-agent"));
    expect(await m.status(".local/bin")).toEqual({ installed: true, version: "9.8.7" });
  });

  it("is not used when nothing in its path says whose it is", async () => {
    const m = machine();
    m.program("tools/bin/agent");
    expect(await m.status("tools/bin")).toEqual({ installed: false });
    expect(m.ran()).toBe(false);
  });

  it("leaves the agent's own command, and a fallback named after the agent, to be used wherever they are", async () => {
    const own = machine();
    own.program(".grok/bin/cursor-agent");
    expect(await own.status(".grok/bin")).toEqual({ installed: true, version: "9.8.7" });

    const named = machine();
    named.program("tools/bin/codebuddy");
    expect(await named.status("tools/bin", ACP_AGENTS.find((spec) => spec.id === "codebuddy")!)).toEqual({ installed: true, version: "9.8.7" });
  });

  it("takes an entry point that has no version flag as installed when it is on PATH, without running it", async () => {
    const m = machine();
    m.program("tools/bin/codebuddy-acp-server");
    expect(await m.status("tools/bin", ACP_AGENTS.find((spec) => spec.id === "codebuddy")!)).toEqual({ installed: true, version: undefined });
    expect(m.ran()).toBe(false);
  });
});
