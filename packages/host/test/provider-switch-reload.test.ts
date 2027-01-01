import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { SessionEvent } from "@linkshell/wire";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import { AcpDriver } from "../src/drivers/acp/driver.js";
import { ClaudeDriver } from "../src/drivers/claude/driver.js";
import {
  acpConfigFingerprint,
  codexConfigFingerprint,
  mergeRefreshedShellEnv,
  parseCodexModelCatalogPath,
} from "../src/drivers/provider-config.js";
import { startHost } from "../src/host.js";
import { connectHost } from "../src/rpc/client.js";

const FAKE_CODEX = resolve(import.meta.dirname, "fixtures/fake-codex.mjs");
const FAKE_ACP = resolve(import.meta.dirname, "fixtures/fake-acp.mjs");
const FAKE_CLAUDE = resolve(import.meta.dirname, "fixtures/fake-claude.mjs");

async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

/**
 * Simulates real `codex app-server`: reads `$CODEX_HOME/config.toml` ONCE at process startup
 * (just like Codex's `StaticModelsManager`), and records its boot count so tests prove the
 * host actually restarted `app-server` when the user switched providers.
 */
function writeBootCachedCodexShim(path: string, bootCounterFile: string): void {
  const body = `#!${process.execPath}
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.177.0\\n");
  process.exit(0);
}
if (args[0] === "features") {
  process.exit(0);
}
if (args[0] === "app-server") {
  const count = existsSync(${JSON.stringify(bootCounterFile)})
    ? Number(readFileSync(${JSON.stringify(bootCounterFile)}, "utf8").trim() || "0")
    : 0;
  writeFileSync(${JSON.stringify(bootCounterFile)}, String(count + 1), "utf8");
}

const codexHome = process.env.CODEX_HOME || join(process.env.HOME || "", ".codex");
const configToml = join(codexHome, "config.toml");
let configuredModel = "gpt-mini";
if (existsSync(configToml)) {
  const raw = readFileSync(configToml, "utf8");
  const match = /^\\s*model\\s*=\\s*"([^"]+)"/m.exec(raw);
  if (match?.[1]) configuredModel = match[1];
}

const child = spawn(process.execPath, [${JSON.stringify(FAKE_CODEX)}, ...args], {
  stdio: "inherit",
  env: {
    ...process.env,
    FAKE_CODEX_MODELS: "1",
    FAKE_CODEX_CONFIG_MODEL: configuredModel,
  },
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

describe.skipIf(process.platform === "win32")("Agent provider switch reload (models & conversations)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it("fingerprints Codex config.toml, auth.json, and custom model_catalog_json paths", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ls-prov-fp-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const codexHome = join(dir, ".codex");
    mkdirSync(codexHome, { recursive: true });
    const catalogFile = join(codexHome, "custom-models.json");
    writeFileSync(catalogFile, JSON.stringify({ models: ["a"] }), "utf8");
    const configToml = join(codexHome, "config.toml");
    writeFileSync(configToml, `model = "a"\nmodel_catalog_json = "custom-models.json"\n`, "utf8");
    const env = { HOME: dir, CODEX_HOME: codexHome };

    expect(parseCodexModelCatalogPath(configToml, env)).toBe(catalogFile);
    const fp1 = codexConfigFingerprint(env);
    writeFileSync(catalogFile, JSON.stringify({ models: ["a", "b"] }), "utf8");
    const fp2 = codexConfigFingerprint(env);
    expect(fp2).not.toBe(fp1);

    // ACP agents (e.g. opencode / gemini) also change fingerprint on config edits.
    const geminiDir = join(dir, ".gemini");
    mkdirSync(geminiDir, { recursive: true });
    const g1 = acpConfigFingerprint("gemini", env);
    writeFileSync(join(geminiDir, ".env"), "GEMINI_API_KEY=new-key\n", "utf8");
    const g2 = acpConfigFingerprint("gemini", env);
    expect(g2).not.toBe(g1);

    // mergeRefreshedShellEnv drops deleted provider vars while keeping LINKSHELL_* and CODEX_HOME.
    const merged = mergeRefreshedShellEnv(
      { LINKSHELL_HOME: "/tmp/ls", CODEX_HOME: codexHome, OPENAI_BASE_URL: "https://old.example" },
      { PATH: "/usr/bin", OPENAI_API_KEY: "sk-fresh" },
    );
    expect(merged.LINKSHELL_HOME).toBe("/tmp/ls");
    expect(merged.CODEX_HOME).toBe(codexHome);
    expect(merged.OPENAI_API_KEY).toBe("sk-fresh");
    expect(merged.OPENAI_BASE_URL).toBeUndefined();
  });

  it("restarts Codex app-server automatically when config.toml / auth.json switches providers, refreshing both models and existing conversations", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ls-codex-prov-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const binDir = join(dir, "bin");
    const codexHome = join(dir, ".codex");
    const workDir = join(dir, "work");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const bootCounter = join(dir, "boots.txt");
    const codexBin = join(binDir, "codex");
    writeBootCachedCodexShim(codexBin, bootCounter);
    writeFileSync(join(codexHome, "config.toml"), `model_provider = "provider_a"\nmodel = "gpt-mini"\n`, "utf8");
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-old" }), "utf8");

    const env = {
      ...process.env,
      HOME: dir,
      CODEX_HOME: codexHome,
      FAKE_CODEX_DISK: join(dir, "codex-disk"),
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
    };

    const host = await startHost({
      home: join(dir, "linkshell-home"),
      version: "test",
      drivers: (paths) => [
        new CodexDriver({
          socketPath: paths.codexSocket,
          command: codexBin,
          env,
          hostVersion: "test",
          sharedSocketPath: false,
        }),
      ],
      discoveryIntervalMs: 0,
      iceServers: false,
      log: () => {},
    });
    const client = await connectHost(host.paths.hostSocket);
    cleanups.push(async () => {
      client.close();
      await host.stop();
    });

    const events: SessionEvent[] = [];
    client.on("session.event", (event) => events.push(event));

    // Initial provider A: configured model is gpt-mini and app-server booted once.
    const firstModels = await client.call("agents.models", { agent: "codex", cwd: workDir });
    expect(firstModels.current).toBe("gpt-mini");
    expect(firstModels.configEpoch).toBeTruthy();
    expect(Number(readFileSync(bootCounter, "utf8").trim())).toBe(1);

    // Open a conversation and complete a turn on provider A.
    const { session } = await client.call("sessions.create", { agent: "codex", cwd: workDir });
    await client.call("sessions.subscribe", { sessionId: session.id, fromSeq: 0 });
    await client.call("sessions.prompt", {
      sessionId: session.id,
      clientMessageId: "m1",
      content: [{ type: "text", text: "turn on provider A" }],
    });
    await waitFor(() =>
      events.some((e) => e.sessionId === session.id && e.update.sessionUpdate === "ls_turn" && e.update.state === "ended"),
    );

    // Now switch Codex provider in config.toml + auth.json (just like CC Switch does).
    writeFileSync(join(codexHome, "config.toml"), `model_provider = "provider_b"\nmodel = "gpt-big"\n`, "utf8");
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-new-provider" }), "utf8");

    // 1. Model picker must immediately restart app-server and return provider B's configured model & new configEpoch.
    const nextModels = await client.call("agents.models", { agent: "codex", cwd: workDir });
    expect(nextModels.current).toBe("gpt-big");
    expect(nextModels.configEpoch).toBeTruthy();
    expect(nextModels.configEpoch).not.toBe(firstModels.configEpoch);
    expect(Number(readFileSync(bootCounter, "utf8").trim())).toBeGreaterThanOrEqual(2);

    // 2. Sending the next prompt in the SAME existing conversation must work cleanly on the new app-server.
    const endedBefore = events.filter(
      (e) => e.sessionId === session.id && e.update.sessionUpdate === "ls_turn" && e.update.state === "ended",
    ).length;
    await client.call("sessions.prompt", {
      sessionId: session.id,
      clientMessageId: "m2",
      content: [{ type: "text", text: "turn on provider B" }],
    });
    await waitFor(
      () =>
        events.filter(
          (e) => e.sessionId === session.id && e.update.sessionUpdate === "ls_turn" && e.update.state === "ended",
        ).length > endedBefore,
    );
    const latestConfig = [...events]
      .reverse()
      .find((e) => e.sessionId === session.id && e.update.sessionUpdate === "ls_config");
    const modelOpt =
      latestConfig?.update.sessionUpdate === "ls_config"
        ? latestConfig.update.options.find((opt) => opt.category === "model")
        : undefined;
    expect(modelOpt?.current).toBe("gpt-big");
  });

  it("invalidates persisted ACP model cache when an ACP agent's provider config changes", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ls-acp-prov-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const geminiDir = join(dir, ".gemini");
    const workDir = join(dir, "work");
    mkdirSync(geminiDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(geminiDir, ".env"), "GEMINI_API_KEY=old\n", "utf8");

    const env = {
      ...process.env,
      HOME: dir,
      FAKE_ACP_STORE: join(dir, "fake-acp-store.json"),
    };

    const host = await startHost({
      home: join(dir, "linkshell-home"),
      version: "test",
      drivers: () => [
        new AcpDriver(
          {
            id: "gemini",
            label: "Gemini",
            tier: "remote",
            command: FAKE_ACP,
            args: [],
            version: { command: FAKE_ACP, args: ["--version"] },
            discover: false,
          },
          { env, hostVersion: "test" },
        ),
      ],
      discoveryIntervalMs: 0,
      iceServers: false,
      log: () => {},
    });
    const client = await connectHost(host.paths.hostSocket);
    cleanups.push(async () => {
      client.close();
      await host.stop();
    });

    // Create a session so models get persisted into agentState("models").
    await client.call("sessions.create", { agent: "gemini", cwd: workDir });
    const cached = await client.call("agents.models", { agent: "gemini" });
    expect(cached.models.length).toBeGreaterThan(0);

    // Switch provider in ~/.gemini/.env: stale persisted cache must be invalidated immediately.
    writeFileSync(join(geminiDir, ".env"), "GEMINI_API_KEY=switched-provider-key\n", "utf8");
    const afterSwitch = await client.call("agents.models", { agent: "gemini" });
    expect(afterSwitch.models).toEqual([]);
  });

  it("keeps Claude's chosen model across clients and settings refreshes until the provider switches", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ls-claude-prov-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const configDir = join(dir, "claude-config");
    const workDir = join(dir, "work");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const env = {
      ...process.env,
      HOME: dir,
      CLAUDE_CONFIG_DIR: configDir,
      FAKE_ACP_CLAUDE_DIR: configDir,
      // No persisted ACP store: after a restart, resume returns the provider default.
      FAKE_ACP_CLAUDE_RESUME_LOG: join(dir, "resume.log"),
      FAKE_ACP_SESSION_OPTIONS: "1",
      FAKE_ACP_CLAUDE_SETTINGS_MODELS: "1",
    };

    const host = await startHost({
      home: join(dir, "linkshell-home"),
      version: "test",
      drivers: () => [
        new ClaudeDriver({
          env,
          hostVersion: "test",
          claudeCommand: FAKE_CLAUDE,
          adapter: { command: FAKE_ACP, args: [] },
          holderCheckMs: 500,
        }),
      ],
      discoveryIntervalMs: 0,
      iceServers: false,
      log: () => {},
    });
    const client = await connectHost(host.paths.hostSocket);
    const desktop = await connectHost(host.paths.hostSocket);
    cleanups.push(async () => {
      desktop.close();
      client.close();
      await host.stop();
    });

    const events: SessionEvent[] = [];
    client.on("session.event", (event) => events.push(event));

    const { session } = await client.call("sessions.create", { agent: "claude", cwd: workDir, model: "opus" });
    await client.call("sessions.subscribe", { sessionId: session.id, fromSeq: 0 });
    const currentModel = () => {
      const last = events.filter((e) => e.sessionId === session.id && e.update.sessionUpdate === "ls_config").at(-1)?.update;
      return last?.sessionUpdate === "ls_config" && last.options.find((o) => o.category === "model")?.current;
    };
    const prompt = async (peer: typeof client, id: string) => {
      const ended = () => events.filter((e) => e.sessionId === session.id && e.update.sessionUpdate === "ls_turn" && e.update.state === "ended").length;
      const before = ended();
      await peer.call("sessions.prompt", { sessionId: session.id, clientMessageId: id, content: [{ type: "text", text: id }] });
      await waitFor(() => ended() > before);
    };
    await prompt(client, "from phone");
    const modelsForProject = () => desktop.call("agents.models", { agent: "claude", cwd: workDir });
    const initial = await modelsForProject();
    writeFileSync(join(configDir, ".claude.json"), JSON.stringify({ projects: { [workDir]: { lastCost: 1 } } }));
    expect((await modelsForProject()).configEpoch).toBe(initial.configEpoch);
    await prompt(desktop, "from desktop");
    expect(existsSync(env.FAKE_ACP_CLAUDE_RESUME_LOG)).toBe(false);
    expect(currentModel()).toBe("opus");

    // A real settings reload on the same API should reapply the choice on resume.
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
    await modelsForProject();
    await prompt(client, "back on phone");
    expect(existsSync(env.FAKE_ACP_CLAUDE_RESUME_LOG)).toBe(true);
    expect(currentModel()).toBe("opus");

    // Switch provider via settings.json and immediately send a prompt (without waiting for tick or calling agents.models first).
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://new-provider.example.com",
          ANTHROPIC_AUTH_TOKEN: "sk-switched",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5.6[1m]",
          ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: "claude-sonnet-5.6",
          ANTHROPIC_MODEL: "claude-sonnet-5.6[1m]",
        },
      }),
      "utf8",
    );

    await prompt(client, "new provider");
    expect(currentModel()).toBe("default");
    const models = await modelsForProject();
    expect(models.models.some((entry) => entry.value === "claude-sonnet-5.6[1m]")).toBe(true);
  });
});
