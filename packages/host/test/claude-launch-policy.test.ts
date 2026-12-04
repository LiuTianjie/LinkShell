import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acpAgentSettingsSchema, type SessionUpdate } from "@linkshell/wire";
import { ClaudeDriver } from "../src/drivers/claude/driver.js";
import {
  assertRemoteTakeoverCompatible,
  deserializeLaunchPolicy,
  LAUNCH_POLICY_STATE_KEY,
  launchPolicyResumeMeta,
  parseClaudeLaunchPolicy,
  parseCommandLineArgs,
  serializeLaunchPolicy,
} from "../src/drivers/claude/launch-policy.js";
import type { DesktopController, DriverHost } from "../src/drivers/types.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeHost(desktopController?: DesktopController) {
  const updates: { agent: string; nativeId: string; update: SessionUpdate }[] = [];
  const stateMap = new Map<string, Map<string, string>>();
  const agentMap = new Map<string, Map<string, string>>();
  const storeFor = (root: Map<string, Map<string, string>>, key: string) => {
    let bucket = root.get(key);
    if (!bucket) root.set(key, (bucket = new Map()));
    return {
      get: (k: string) => bucket!.get(k),
      set: (k: string, v: string) => {
        bucket!.set(k, v);
      },
    };
  };
  const host: DriverHost = {
    sessionSeen: () => {},
    update: (agent, nativeId, update) => updates.push({ agent, nativeId, update }),
    follow: async () => {},
    detached: () => {},
    queue: () => {},
    removed: () => {},
    tasks: () => [],
    desktop: () => desktopController,
    state: (agent, nativeId) => storeFor(stateMap, `${agent}:${nativeId}`),
    agentState: (agent) => storeFor(agentMap, agent),
    log: () => {},
  };
  return { host, updates, stateMap };
}

function makeTranscript(configDir: string, cwd: string, nativeId: string) {
  const projectDir = join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    join(projectDir, `${nativeId}.jsonl`),
    `${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n`,
  );
}

describe("Claude launch-policy parsing & serialization (C2)", () => {
  it("extracts representable restrictions, builds ACP resume meta, and preserves reclaimArgs", () => {
    const policy = parseClaudeLaunchPolicy(
      [
        "--allowedTools",
        "Bash(git status,diff)",
        "Read",
        "--disallowedTools=Bash(rm:*),Write",
        "--tools",
        "Read,Grep",
        "--allow-dangerously-skip-permissions",
        "--add-dir",
        "/opt/shared",
        "relative-lib",
        "--",
        "--max-turns",
        "3",
      ],
      { cwd: "/workspace/app" },
    );

    expect(policy.allowedTools).toEqual(["Bash(git status,diff)", "Read"]);
    expect(policy.disallowedTools).toEqual(["Bash(rm:*)", "Write"]);
    expect(policy.tools).toEqual(["Read", "Grep"]);
    expect(policy.allowDangerouslySkipPermissions).toBe(true);
    expect(policy.additionalDirs).toEqual(["/opt/shared", "/workspace/app/relative-lib"]);
    // Anything after `--` is positional prompt text, not CLI restriction flags.
    expect(policy.unrepresentableFlags).toEqual([]);
    expect(policy.reclaimArgs).toEqual([
      "--allowedTools",
      "Bash(git status,diff)",
      "Read",
      "--disallowedTools",
      "Bash(rm:*),Write",
      "--tools",
      "Read,Grep",
      "--allow-dangerously-skip-permissions",
      "--add-dir",
      "/opt/shared",
      "--add-dir",
      "relative-lib",
    ]);

    expect(launchPolicyResumeMeta(policy)).toEqual({
      claudeCodeOptions: {
        allowedTools: ["Bash(git status,diff)", "Read"],
        disallowedTools: ["Bash(rm:*)", "Write"],
        tools: ["Read", "Grep"],
        allowDangerouslySkipPermissions: true,
      },
      additionalRoots: ["/opt/shared", "/workspace/app/relative-lib"],
    });

    const roundtrip = deserializeLaunchPolicy(serializeLaunchPolicy(policy));
    expect(roundtrip).toEqual(policy);
    expect(deserializeLaunchPolicy("{bad json")).toBeUndefined();
  });

  it("handles --tools empty disable and preset default", () => {
    const disabled = parseClaudeLaunchPolicy(["--tools", ""]);
    expect(disabled.tools).toEqual([]);
    expect(disabled.reclaimArgs).toEqual(["--tools", ""]);

    const preset = parseClaudeLaunchPolicy(["--tools=default"]);
    expect(preset.tools).toEqual({ type: "preset", preset: "claude_code" });
    expect(preset.reclaimArgs).toEqual(["--tools", "default"]);
  });

  it("flags all unrepresentable restrictions and rejects remote takeover with policy_incompatible", () => {
    const policy = parseClaudeLaunchPolicy([
      "--strict-mcp-config",
      "--mcp-config",
      "/tmp/mcp.json",
      "--settings",
      "/tmp/settings.json",
      "--setting-sources=user,project",
      "--system-prompt",
      "Be strict",
      "--append-system-prompt=Extra rule",
      "--max-turns",
      "4",
      "--max-budget-usd=2.50",
    ]);
    expect(policy.unrepresentableFlags).toEqual([
      "--strict-mcp-config",
      "--mcp-config",
      "--settings",
      "--setting-sources",
      "--system-prompt",
      "--append-system-prompt",
      "--max-turns",
      "--max-budget-usd",
    ]);
    expect(() => assertRemoteTakeoverCompatible(policy)).toThrow(/无法在远程接管中保持/);
    try {
      assertRemoteTakeoverCompatible(policy);
    } catch (error: unknown) {
      expect((error as { appCode?: string }).appCode).toBe("policy_incompatible");
    }
  });

  it("tokenizes POSIX ps command lines with quotes for unmanaged holder inspection", () => {
    const args = parseCommandLineArgs(
      `/usr/local/bin/claude --resume s-1 --allowedTools "Bash(git status),Read" --system-prompt 'No network'`,
    );
    expect(args).toEqual(["--resume", "s-1", "--allowedTools", "Bash(git status),Read", "--system-prompt", "No network"]);
    const policy = parseClaudeLaunchPolicy(args);
    expect(policy.allowedTools).toEqual(["Bash(git status)", "Read"]);
    expect(policy.unrepresentableFlags).toEqual(["--system-prompt"]);
  });
});

describe("ClaudeDriver C1 safe handoff & C2 policy enforcement", () => {
  function createDriverHarness(desktopController?: DesktopController) {
    const root = mkdtempSync(join(tmpdir(), "lsh-claude-c1c2-"));
    dirs.push(root);
    const configDir = join(root, "claude-config");
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    const { host, updates, stateMap } = makeHost(desktopController);
    const driver = new ClaudeDriver({
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
      hostVersion: "test",
      adapter: { command: process.execPath, args: [] },
      claudeCommand: "claude",
    });
    const resumeCalls: { method: string; params: Record<string, unknown> }[] = [];
    const internal = driver as unknown as {
      host: DriverHost;
      modes: Map<string, string>;
      sessions: Map<string, Record<string, unknown>>;
      sessionParameters: (cwd: string, settings: unknown) => Promise<Record<string, unknown>>;
      rpc: (method: string, params: Record<string, unknown>) => Promise<unknown>;
      foreignHolders: (nativeId: string) => Promise<{ pid: number }[]>;
      commandLineHolders: (nativeId: string) => Promise<number[]>;
      readHolderArgs: (pid: number) => Promise<string[] | undefined>;
      elsewhere: (nativeId: string) => Promise<unknown>;
      hasHolderRecords: () => boolean;
      waitForNoLiveHolders: (nativeId: string, waitMs?: number) => Promise<boolean>;
    };
    internal.host = host;
    internal.sessionParameters = async (sessionCwd: string) => ({
      cwd: sessionCwd,
      mcpServers: [],
      _meta: { claudeCode: { emitRawSDKMessages: [{ type: "active_goal" }] } },
    });
    internal.rpc = async (method, params) => {
      resumeCalls.push({ method, params });
      return { configOptions: [] };
    };
    internal.foreignHolders = async () => [];
    internal.commandLineHolders = async () => [];
    internal.elsewhere = async () => undefined;
    internal.hasHolderRecords = () => true;

    const registerSession = (nativeId: string) => {
      makeTranscript(configDir, cwd, nativeId);
      internal.sessions.set(nativeId, {
        cwd,
        loaded: false,
        settings: acpAgentSettingsSchema.parse({}),
        messageAliases: new Map(),
        config: [],
        permissions: new Map(),
        questions: new Map(),
        toolCalls: new Set(),
        queue: [],
      });
    };

    return { driver, internal, host, updates, stateMap, resumeCalls, configDir, cwd, registerSession };
  }

  it("C1: aborts takeover with handoff_timeout and preserves desktop ownership when desktop.yield times out", async () => {
    const yieldMock = vi.fn(async () => "timeout" as const);
    const h = createDriverHarness({ yield: yieldMock, activity: () => {} });
    const launch = await h.driver.desktopLaunch([], undefined, { cwd: h.cwd });
    const nativeId = launch.nativeId!;
    h.registerSession(nativeId);

    await expect(h.driver.takeover(nativeId)).rejects.toMatchObject({ appCode: "handoff_timeout" });
    expect(yieldMock).toHaveBeenCalledTimes(1);
    expect(h.resumeCalls).toHaveLength(0);
    expect(h.internal.modes.get(nativeId)).toBe("desktop");
    expect(h.host.state("claude", nativeId).get("writer")).toBe("desktop");
  });

  it("C1: aborts takeover when desktop disconnects while a live Claude holder still remains, and proceeds once zero holders remain", async () => {
    const yieldMock = vi.fn(async () => "disconnected" as const);
    const h = createDriverHarness({ yield: yieldMock, activity: () => {} });
    const launch = await h.driver.desktopLaunch([], undefined, { cwd: h.cwd });
    const nativeId = launch.nativeId!;
    h.registerSession(nativeId);

    // Holder still alive -> refuse takeover to prevent concurrent transcript writers.
    h.internal.foreignHolders = async () => [{ pid: 999999 }];
    h.internal.waitForNoLiveHolders = async () => false;
    await expect(h.driver.takeover(nativeId)).rejects.toMatchObject({ appCode: "handoff_timeout" });
    expect(h.resumeCalls).toHaveLength(0);
    expect(h.internal.modes.get(nativeId)).toBe("desktop");

    // Once zero live holders remain, disconnected takeover proceeds safely.
    h.internal.foreignHolders = async () => [];
    h.internal.waitForNoLiveHolders = async () => true;
    await h.driver.takeover(nativeId);
    expect(h.resumeCalls).toHaveLength(1);
    expect(h.resumeCalls[0]?.method).toBe("session/resume");
    expect(h.internal.modes.get(nativeId)).toBe("remote");
  });

  it("C2: persists desktopLaunch restrictions, forwards them via _meta on takeover, and replays them on reclaim", async () => {
    const yieldMock = vi.fn(async () => "yielded" as const);
    const h = createDriverHarness({ yield: yieldMock, activity: () => {} });
    const launch = await h.driver.desktopLaunch(
      [
        "--allowedTools",
        "Read",
        "Grep",
        "--disallowedTools",
        "Bash",
        "--tools",
        "Read,Grep",
        "--allow-dangerously-skip-permissions",
        "--add-dir",
        "/tmp/extra-root",
      ],
      undefined,
      { cwd: h.cwd },
    );
    const nativeId = launch.nativeId!;
    h.registerSession(nativeId);

    expect(h.host.state("claude", nativeId).get(LAUNCH_POLICY_STATE_KEY)).toBeTruthy();

    await h.driver.takeover(nativeId);
    expect(yieldMock).toHaveBeenCalledTimes(1);
    expect(h.resumeCalls).toHaveLength(1);
    expect(h.resumeCalls[0]?.params._meta).toEqual({
      claudeCode: {
        emitRawSDKMessages: [{ type: "active_goal" }],
        options: {
          allowedTools: ["Read", "Grep"],
          disallowedTools: ["Bash"],
          tools: ["Read", "Grep"],
          allowDangerouslySkipPermissions: true,
        },
      },
      additionalRoots: ["/tmp/extra-root"],
    });

    const reclaimed = await h.driver.reclaim(nativeId, { cwd: h.cwd });
    expect(reclaimed.args).toEqual([
      "--resume",
      nativeId,
      "--allowedTools",
      "Read",
      "Grep",
      "--disallowedTools",
      "Bash",
      "--tools",
      "Read,Grep",
      "--allow-dangerously-skip-permissions",
      "--add-dir",
      "/tmp/extra-root",
    ]);
  });

  it("C2: refuses takeover with policy_incompatible BEFORE yielding desktop when unrepresentable restrictions exist", async () => {
    const yieldMock = vi.fn(async () => "yielded" as const);
    const h = createDriverHarness({ yield: yieldMock, activity: () => {} });
    const launch = await h.driver.desktopLaunch(["--strict-mcp-config", "--max-budget-usd", "3"], undefined, { cwd: h.cwd });
    const nativeId = launch.nativeId!;
    h.registerSession(nativeId);

    await expect(h.driver.takeover(nativeId)).rejects.toMatchObject({ appCode: "policy_incompatible" });
    // Desktop must NOT have been asked to yield!
    expect(yieldMock).not.toHaveBeenCalled();
    expect(h.resumeCalls).toHaveLength(0);
    expect(h.internal.modes.get(nativeId)).toBe("desktop");
  });

  it("C2: inspects unmanaged holder argv via best-effort ps to enforce or reject restrictions", async () => {
    const h = createDriverHarness(undefined);
    const nativeId = "unmanaged-1";
    h.registerSession(nativeId);
    h.internal.foreignHolders = async () => [{ pid: 42424 }];
    h.internal.readHolderArgs = async () => ["--resume", nativeId, "--system-prompt", "Restricted"];

    await expect(h.driver.takeover(nativeId)).rejects.toMatchObject({ appCode: "policy_incompatible" });
    expect(h.resumeCalls).toHaveLength(0);

    // Representable restriction from unmanaged holder is forwarded on resume.
    const nativeId2 = "unmanaged-2";
    h.registerSession(nativeId2);
    h.internal.readHolderArgs = async () => ["--resume", nativeId2, "--disallowedTools", "Bash", "--add-dir", "/var/data"];
    await h.driver.takeover(nativeId2);
    expect(h.resumeCalls).toHaveLength(1);
    expect(h.resumeCalls[0]?.params._meta).toEqual({
      claudeCode: {
        emitRawSDKMessages: [{ type: "active_goal" }],
        options: {
          disallowedTools: ["Bash"],
        },
      },
      additionalRoots: ["/var/data"],
    });
  });

  it("C2: macOS unquoted ps prompt containing flag-like words does not poison session with policy_incompatible", async () => {
    // Unquoted `claude "fix --settings bug"` under macOS `ps -o command=` flattens to tokens.
    const args = parseCommandLineArgs(`/usr/local/bin/claude fix --settings bug`);
    expect(parseClaudeLaunchPolicy(args, { stopAtPositional: true }).unrepresentableFlags).toEqual([]);

    // Known value-taking flags before positional prompt are still skipped cleanly, while flags before prompt still register.
    expect(
      parseClaudeLaunchPolicy(["--resume", "sess-1", "fix", "--settings", "bug"], { stopAtPositional: true })
        .unrepresentableFlags,
    ).toEqual([]);
    expect(
      parseClaudeLaunchPolicy(["--resume", "sess-1", "--settings", "custom.json"], { stopAtPositional: true })
        .unrepresentableFlags,
    ).toEqual(["--settings"]);

    // Best-effort `ps` detection must NOT persist unrepresentableFlags into SQLite after the holder exits.
    const h = createDriverHarness(undefined);
    const nativeId = "unmanaged-3";
    h.registerSession(nativeId);
    let holders: { pid: number }[] = [{ pid: 55555 }];
    h.internal.foreignHolders = async () => holders;
    h.internal.readHolderArgs = async () => ["--resume", nativeId, "--settings", "strict.json"];

    await expect(h.driver.takeover(nativeId)).rejects.toMatchObject({ appCode: "policy_incompatible" });
    // Once the unmanaged holder exits, takeover succeeds instead of being permanently poisoned in SQLite.
    holders = [];
    await h.driver.takeover(nativeId);
    expect(h.resumeCalls).toHaveLength(1);
  });
});
