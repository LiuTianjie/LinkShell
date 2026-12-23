import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { AgentInfo, SessionUpdate } from "@linkshell/wire";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import { grokAdapter } from "../src/drivers/acp/agents/grok.js";
import { AcpDriver } from "../src/drivers/acp/driver.js";
import { SessionHub } from "../src/hub.js";
import { HostStore } from "../src/store.js";

const FAKE_CODEX = resolve(import.meta.dirname, "fixtures/fake-codex.mjs");
const FAKE_ACP = resolve(import.meta.dirname, "fixtures/fake-acp.mjs");

async function waitFor(check: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Timed out waiting for condition");
}

function writeCodexShim(path: string, version: string, defaultModel: string): void {
  // Rewrite with distinct length/mtime so stat fingerprint changes immediately.
  const body = `#!${process.execPath}
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("codex-cli ${version}\\n");
  process.exit(0);
}
const child = spawn(process.execPath, [${JSON.stringify(FAKE_CODEX)}, ...args], {
  stdio: "inherit",
  env: { ...process.env, FAKE_CODEX_MODELS: "1", FAKE_CODEX_CONFIG_MODEL: ${JSON.stringify(defaultModel)} },
});
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.on("SIGINT", () => child.kill("SIGINT"));
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
`;
  writeFileSync(path, body, "utf8");
  chmodSync(path, 0o755);
}

function writeAcpShim(path: string, version: string): void {
  const body = `#!${process.execPath}
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("fake-agent ${version}\\n");
  process.exit(0);
}
const child = spawn(process.execPath, [${JSON.stringify(FAKE_ACP)}, ...args], {
  stdio: "inherit",
  env: process.env,
});
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
`;
  writeFileSync(path, body, "utf8");
  chmodSync(path, 0o755);
}

describe.skipIf(process.platform === "win32")("Agent hot-upgrade, live discovery, and Grok YOLO mode", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it("hot-swaps Codex app-server automatically when the binary upgrades on disk while idle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ls-codex-upgrade-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const codexBin = join(binDir, "codex");
    writeCodexShim(codexBin, "0.167.0", "gpt-5.4");

    const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`, HOME: dir };
    const driver = new CodexDriver({
      socketPath: join(dir, "codex.sock"),
      command: codexBin,
      env,
      hostVersion: "test",
      sharedSocketPath: false,
      installCheckIntervalMs: 60_000,
    });
    const store = new HostStore(join(dir, "state.db"));
    const hub = new SessionHub(store, [driver], () => {}, dir);
    cleanups.push(async () => {
      await hub.stop();
      store.close();
    });

    const changed: AgentInfo[] = [];
    hub.onAgent((agent) => changed.push(agent));

    await hub.start({ discoveryIntervalMs: 0 });
    expect(driver.status()).toMatchObject({ installed: true, version: "0.167.0" });
    const initialModels = await hub.agentModels("codex", dir);
    expect(initialModels.current).toBe("gpt-5.4");

    // Simulate user upgrading ~/.local/bin/codex to 0.177.4 (with new configured model).
    writeCodexShim(codexBin, "0.177.4", "gpt-5.3-codex");

    // Opening the model picker / creating a new session must immediately detect the upgraded binary
    // via filesystem fingerprint (bypassing the 60s cooldown), restart codex app-server, and serve the new config.
    const nextModels = await hub.agentModels("codex", dir);
    expect(driver.status()).toMatchObject({ installed: true, version: "0.177.4" });
    expect(nextModels.current).toBe("gpt-5.3-codex");
    expect(changed.some((entry) => entry.id === "codex" && entry.version === "0.177.4")).toBe(true);
  });

  it("defers Codex app-server restart while a turn is active and swaps once the turn completes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ls-codex-busy-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const codexBin = join(binDir, "codex");
    writeCodexShim(codexBin, "0.167.0", "gpt-5.4");

    const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`, HOME: dir };
    const driver = new CodexDriver({
      socketPath: join(dir, "codex.sock"),
      command: codexBin,
      env,
      hostVersion: "test",
      sharedSocketPath: false,
      installCheckIntervalMs: 60_000,
    });
    const store = new HostStore(join(dir, "state.db"));
    const hub = new SessionHub(store, [driver], () => {}, dir);
    cleanups.push(async () => {
      await hub.stop();
      store.close();
    });

    await hub.start({ discoveryIntervalMs: 0 });
    const session = await hub.createSession({ agent: "codex", cwd: dir });
    let turnStarted = false;
    let turnEnded = false;
    const subscriber = {
      event: (event: { update: SessionUpdate }) => {
        if (event.update.sessionUpdate === "ls_turn" && event.update.state === "started") turnStarted = true;
        if (event.update.sessionUpdate === "ls_turn" && event.update.state === "ended") turnEnded = true;
      },
    };
    await hub.subscribe(session.id, 0, subscriber);
    cleanups.push(() => hub.unsubscribe(session.id, subscriber));

    // Start a slow turn so Codex is actively running.
    await hub.prompt(session.id, "msg-slow-1", [{ type: "text", text: "SLOW" }]);
    await waitFor(() => turnStarted);

    // Upgrade binary on disk while turn is running.
    writeCodexShim(codexBin, "0.177.4", "gpt-5.3-codex");
    const swappedImmediately = await driver.refreshInstallation({ force: true });
    expect(swappedImmediately).toBe(false);
    // Must not interrupt the active turn.
    expect(driver.status().version).toBe("0.167.0");
    expect(turnEnded).toBe(false);

    // Once the turn finishes naturally, the deferred swap runs automatically.
    await waitFor(() => turnEnded, 8000);
    await waitFor(() => driver.status().version === "0.177.4", 8000);
    expect(driver.status()).toMatchObject({ installed: true, version: "0.177.4" });
  });

  it("discovers a newly installed agent in ~/.local/bin without restarting the host", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ls-new-agent-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    // Start with a HOME where ~/.local/bin does not exist yet.
    const env = { ...process.env, HOME: dir, PATH: "/usr/bin:/bin" };
    const driver = new AcpDriver(
      { id: "freshcli", label: "FreshCLI", tier: "remote", command: "fresh-agent-cli", args: [] },
      { env, hostVersion: "test" },
    );
    const store = new HostStore(join(dir, "state.db"));
    const hub = new SessionHub(store, [driver], () => {}, dir);
    cleanups.push(async () => {
      await hub.stop();
      store.close();
    });

    const changed: AgentInfo[] = [];
    hub.onAgent((agent) => changed.push(agent));

    await hub.start({ discoveryIntervalMs: 0 });
    expect(driver.status().installed).toBe(false);

    // User installs the CLI into ~/.local/bin after host startup.
    const localBin = join(dir, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    writeAcpShim(join(localBin, "fresh-agent-cli"), "2.1.0");

    await hub.refreshInstallationsIfStale(0);
    expect(driver.status()).toEqual({ installed: true, version: "2.1.0" });
    expect(changed.some((entry) => entry.id === "freshcli" && entry.installed && entry.version === "2.1.0")).toBe(true);
  });

  it("exposes YOLO (always-approve) mode on Grok and auto-approves permissions when enabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ls-grok-yolo-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const driver = new AcpDriver(
      { id: "grok", label: "Grok", tier: "remote", command: process.execPath, args: [FAKE_ACP], version: { command: process.execPath, args: [FAKE_ACP, "--version"] }, adapter: grokAdapter },
      { env: process.env, hostVersion: "test" },
    );
    const store = new HostStore(join(dir, "state.db"));
    const hub = new SessionHub(store, [driver], () => {}, dir);
    cleanups.push(async () => {
      await hub.stop();
      store.close();
    });

    await hub.start({ discoveryIntervalMs: 0 });
    const session = await hub.createSession({ agent: "grok", cwd: dir });
    const updates: SessionUpdate[] = [];
    let turnDone = false;
    const subscriber = {
      event: (event: { update: SessionUpdate }) => {
        updates.push(event.update);
        if (event.update.sessionUpdate === "ls_turn" && event.update.state === "ended") turnDone = true;
      },
    };
    await hub.subscribe(session.id, 0, subscriber);
    cleanups.push(() => hub.unsubscribe(session.id, subscriber));

    // Grok session config must include the synthesized `yolo` mode alongside native modes.
    const models = await hub.agentModels("grok", dir);
    const modeOption = models.config?.find((entry) => entry.category === "mode");
    expect(modeOption?.values.some((entry) => entry.value === "yolo")).toBe(true);

    // Enable YOLO mode on the session.
    await hub.setConfig(session.id, modeOption!.id, "yolo");
    const lastConfig = [...updates].reverse().find((u): u is Extract<SessionUpdate, { sessionUpdate: "ls_config" }> => u.sessionUpdate === "ls_config");
    expect(lastConfig?.options.find((entry) => entry.category === "mode")?.current).toBe("yolo");

    // "RUN" triggers a permission request in fake-acp.mjs; under YOLO it must auto-approve without emitting a pending permission prompt.
    turnDone = false;
    const beforeCount = updates.length;
    await hub.prompt(session.id, "msg-grok-yolo", [{ type: "text", text: "RUN" }]);
    await waitFor(() => turnDone);
    const afterUpdates = updates.slice(beforeCount);
    expect(afterUpdates.some((u) => u.sessionUpdate === "ls_permission")).toBe(false);

    // Switching back to default restores interactive permission prompts.
    await hub.setConfig(session.id, modeOption!.id, "default");
    const afterReset = [...updates].reverse().find((u): u is Extract<SessionUpdate, { sessionUpdate: "ls_config" }> => u.sessionUpdate === "ls_config");
    expect(afterReset?.options.find((entry) => entry.category === "mode")?.current).toBe("default");
  });
});
