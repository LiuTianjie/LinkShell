import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RpcError,
  methods,
  sessionUpdateSchema,
  type SessionConfigOption,
  type SessionNotice,
  type SessionUpdate,
} from "@linkshell/wire";
import { readTranscript, transcriptLine } from "../src/drivers/claude/transcript.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import { threadGitInfoOf, type CodexThread } from "../src/drivers/codex/mapper.js";
import {
  configOptions,
  effective,
  serviceTiersOf,
  settingsFrom,
  settingsFromConfig,
  settingsFromTurnContext,
  turnOverrides,
  type CodexModel,
} from "../src/drivers/codex/settings.js";
import { gitCommit, gitDiff, gitPush, gitRevertHunk } from "../src/git-diff.js";
import { applyWorktreeSetupConfig, createWorktree } from "../src/worktrees.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(prefix = "lsh-git-ux-"): string {
  const dir = makeTempDir(prefix);
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.email", "test@linkshell.dev"]);
  runGit(dir, ["config", "user.name", "LinkShell Test"]);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ls_retracted wire contract & Codex thread/reverted retraction", () => {
  it("validates ls_retracted updates and new git RPC schemas in @linkshell/wire", () => {
    const parsed = sessionUpdateSchema.parse({
      sessionUpdate: "ls_retracted",
      targetTurnCount: 2,
      dropTurns: 1,
      mode: "conversation",
      reason: "thread_reverted",
    });
    expect(parsed).toEqual({
      sessionUpdate: "ls_retracted",
      targetTurnCount: 2,
      dropTurns: 1,
      mode: "conversation",
      reason: "thread_reverted",
    });

    expect(
      methods["git.revertHunk"].params.parse({
        cwd: "/repo",
        path: "src/index.ts",
        patch: "@@ -1,1 +1,1 @@\n-old\n+new\n",
      }),
    ).toEqual({
      cwd: "/repo",
      path: "src/index.ts",
      patch: "@@ -1,1 +1,1 @@\n-old\n+new\n",
    });

    expect(methods["git.push"].params.parse({ cwd: "/repo" })).toEqual({ cwd: "/repo" });
  });

  it("emits ls_retracted with exact remaining turn count when Codex reverts turns", async () => {
    const driver = new CodexDriver({
      socketPath: "/unused",
      hostVersion: "test",
      sharedSocketPath: false,
    });
    const updates: SessionUpdate[] = [];
    const notices: SessionNotice[] = [];
    const logs: string[] = [];

    let serverTurns = [
      { id: "turn-1", items: [], status: "completed" as const },
      { id: "turn-2", items: [], status: "completed" as const },
      { id: "turn-3", items: [], status: "completed" as const },
    ];

    vi.spyOn(
      driver as unknown as {
        readThread: (threadId: string, scope?: string) => Promise<CodexThread>;
      },
      "readThread",
    ).mockImplementation(async (threadId) => ({
      id: threadId,
      cwd: "/repo",
      createdAt: 1000,
      updatedAt: 1000,
      turns: serverTurns,
    }));

    const attached = new Set(["thr-1"]);
    Object.assign(driver, {
      attached,
      host: {
        log: (msg: string) => logs.push(msg),
        state: () => new Map<string, string>(),
        notice: (_agent: string, _id: string, notice: SessionNotice) => notices.push(notice),
        update: (_agent: string, _id: string, update: SessionUpdate) => updates.push(update),
      },
    });

    const internal = driver as unknown as {
      recordThreadTurns: (id: string, turns: typeof serverTurns) => void;
      onNotification: (method: string, params: unknown, from: "own" | "shared") => void;
    };
    internal.recordThreadTurns("thr-1", serverTurns);

    // Revert last 2 turns so only turn-1 remains.
    serverTurns = [{ id: "turn-1", items: [], status: "completed" }];
    internal.onNotification("thread/reverted", { threadId: "thr-1" }, "own");

    await vi.waitFor(() =>
      expect(updates).toContainEqual({
        sessionUpdate: "ls_retracted",
        targetTurnCount: 1,
        dropTurns: 2,
        mode: "conversation",
        reason: "thread_reverted",
      }),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]?.severity).toBe("warning");
    expect(logs.some((line) => line.includes("thr-1 was reverted"))).toBe(true);

    // Synthetic thread/reverted when no turns were actually dropped does not emit duplicate ls_retracted.
    updates.length = 0;
    internal.onNotification("thread/reverted", { threadId: "thr-1" }, "own");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(updates).toEqual([]);
  });
});

describe("Codex serviceTiers / additionalSpeedTiers & gitInfo fidelity", () => {
  const tieredModels: CodexModel[] = [
    {
      id: "gpt-5-pro",
      model: "gpt-5-pro",
      displayName: "GPT-5 Pro",
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
      defaultServiceTier: "default",
      serviceTiers: [
        { id: "default", name: "Standard", description: "Standard throughput" },
        { id: "fast", name: "Fast", description: "Priority speed tier" },
        { id: "flex", name: "Flex", description: "Lower-cost flexible tier" },
      ],
    },
    {
      id: "gpt-5-speed-legacy",
      model: "gpt-5-speed-legacy",
      displayName: "GPT-5 Legacy Speed",
      additionalSpeedTiers: ["fast"],
    },
    {
      id: "gpt-5-single",
      model: "gpt-5-single",
      displayName: "GPT-5 Single",
      serviceTiers: [{ id: "default", name: "Standard" }],
    },
  ];

  it("exposes service_tier SessionConfigOption for multi-tier models and maps overrides to turn/start", () => {
    const options = configOptions({ model: "gpt-5-pro", effort: "high" }, {}, tieredModels);
    const tierOpt = options.find((opt) => opt.id === "service_tier");
    expect(tierOpt).toEqual({
      id: "service_tier",
      name: "Service tier",
      category: "model_config",
      current: "default",
      values: [
        { value: "default", name: "Standard", description: "Standard throughput" },
        { value: "fast", name: "Fast", description: "Priority speed tier" },
        { value: "flex", name: "Flex", description: "Lower-cost flexible tier" },
      ],
    });

    // Legacy additionalSpeedTiers fallback includes default + fast.
    expect(serviceTiersOf(tieredModels[1])).toEqual([
      { value: "default", name: "Default" },
      { value: "fast", name: "Fast" },
    ]);

    // Single-tier model does not expose a redundant service_tier picker.
    expect(
      configOptions({ model: "gpt-5-single" }, {}, tieredModels).some(
        (opt) => opt.id === "service_tier",
      ),
    ).toBe(false);

    // Switching to a model that lacks "flex" falls back cleanly to default.
    expect(
      effective(
        { model: "gpt-5-pro", serviceTier: "flex" },
        { model: "gpt-5-speed-legacy" },
        tieredModels,
      ).serviceTier,
    ).toBe("default");

    expect(turnOverrides({ model: "gpt-5-pro", serviceTier: "fast" })).toEqual({
      model: "gpt-5-pro",
      serviceTier: "fast",
    });

    expect(settingsFrom({ model: "gpt-5-pro", serviceTier: "fast" }).serviceTier).toBe("fast");
    expect(settingsFromTurnContext({ model: "gpt-5-pro", service_tier: "flex" }).serviceTier).toBe("flex");
    expect(settingsFromConfig({ model: "gpt-5-pro", service_tier: "fast" }).serviceTier).toBe("fast");
  });

  it("validates and persists service_tier via CodexDriver.setConfig and preserves CodexThread.gitInfo", async () => {
    const driver = new CodexDriver({
      socketPath: "/unused",
      hostVersion: "test",
      sharedSocketPath: false,
    });
    vi.spyOn(
      driver as unknown as { rpc: (method: string, params: unknown) => Promise<unknown> },
      "rpc",
    ).mockImplementation(async (method) => {
      if (method === "model/list") return { data: tieredModels, nextCursor: null };
      if (method === "config/read") return { config: { model: "gpt-5-pro" } };
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const memory = new Map<string, string>();
    const configs: SessionConfigOption[][] = [];
    Object.assign(driver, {
      attached: new Set(["thr-tier"]),
      settings: new Map([["thr-tier", { model: "gpt-5-pro" }]]),
      host: {
        log: vi.fn(),
        state: () => memory,
        update: (_agent: string, _id: string, update: SessionUpdate) => {
          if (update.sessionUpdate === "ls_config") configs.push(update.options);
        },
      },
    });

    await driver.setConfig("thr-tier", "service_tier", "fast");
    expect(JSON.parse(memory.get("overrides")!)).toMatchObject({ serviceTier: "fast" });
    expect(configs.at(-1)?.find((opt) => opt.id === "service_tier")?.current).toBe("fast");

    await expect(driver.setConfig("thr-tier", "service_tier", "invalid-tier")).rejects.toThrow(
      "不支持的服务档位",
    );

    const thread: CodexThread = {
      id: "thr-git",
      cwd: "/repo",
      createdAt: 100,
      updatedAt: 200,
      gitInfo: {
        sha: "abc1234",
        branch: "feat/fast-tier",
        originUrl: "https://github.com/org/repo.git",
      },
    };
    expect(threadGitInfoOf(thread)).toEqual({
      sha: "abc1234",
      branch: "feat/fast-tier",
      originUrl: "https://github.com/org/repo.git",
    });
  });
});

describe("Claude transcript pr-link & cost-state metadata extraction", () => {
  it("extracts official prUrl and costUsd without emitting noisy timeline message bubbles", () => {
    const prLine = JSON.stringify({
      type: "pr-link",
      uuid: "pr-1",
      prUrl: "https://github.com/example/linkshell/pull/42",
      timestamp: "2026-12-29T07:00:00.000Z",
    });
    const prResult = transcriptLine(prLine);
    expect(prResult.prUrl).toBe("https://github.com/example/linkshell/pull/42");
    expect(prResult.updates).toEqual([
      {
        sessionUpdate: "session_info_update",
        prUrl: "https://github.com/example/linkshell/pull/42",
      },
    ]);

    const costLine = JSON.stringify({
      type: "cost-state",
      uuid: "cost-1",
      totalCostUSD: 0.4825,
      timestamp: "2026-12-29T07:01:00.000Z",
    });
    const costResult = transcriptLine(costLine);
    expect(costResult.costUsd).toBe(0.4825);
    expect(costResult.updates).toEqual([
      {
        sessionUpdate: "usage_update",
        cost: { amount: 0.4825, currency: "USD" },
      },
    ]);

    // Sidechain records are ignored safely.
    expect(
      transcriptLine(
        JSON.stringify({
          type: "pr-link",
          isSidechain: true,
          prUrl: "https://github.com/example/linkshell/pull/99",
        }),
      ),
    ).toEqual({ updates: [] });

    const dir = makeTempDir("lsh-claude-transcript-");
    const file = join(dir, "session.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "custom-title", customTitle: "Ship PR #42" }),
        prLine,
        costLine,
      ].join("\n") + "\n",
      "utf8",
    );
    const parsed = readTranscript(file, { includeSubagents: false });
    expect(parsed.title).toBe("Ship PR #42");
    expect(parsed.prUrl).toBe("https://github.com/example/linkshell/pull/42");
    expect(parsed.costUsd).toBe(0.4825);
  });
});

describe("gitRevertHunk, partial gitCommit, gitPush, and .linkshell/worktree.json", () => {
  it("reverts 1 of 2 hunks in a modified file while preserving the second hunk intact", async () => {
    const repo = initGitRepo("lsh-hunk-revert-");
    const filePath = join(repo, "src", "service.ts");
    mkdirSync(join(repo, "src"), { recursive: true });

    const originalLines = [
      "export const top = 'original-top';",
      "const line2 = 2;",
      "const line3 = 3;",
      "const line4 = 4;",
      "const line5 = 5;",
      "const line6 = 6;",
      "const line7 = 7;",
      "const line8 = 8;",
      "const line9 = 9;",
      "export const bottom = 'original-bottom';",
    ];
    writeFileSync(filePath, `${originalLines.join("\n")}\n`, "utf8");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "init"]);

    const modifiedLines = [...originalLines];
    modifiedLines[0] = "export const top = 'edited-top';";
    modifiedLines[9] = "export const bottom = 'edited-bottom';";
    writeFileSync(filePath, `${modifiedLines.join("\n")}\n`, "utf8");

    // Revert ONLY the first hunk (line 1) using a raw unified hunk header + body.
    const firstHunkPatch = [
      "@@ -1,3 +1,3 @@",
      "-export const top = 'original-top';",
      "+export const top = 'edited-top';",
      " const line2 = 2;",
      " const line3 = 3;",
    ].join("\n");

    const res = await gitRevertHunk({
      cwd: repo,
      path: "src/service.ts",
      patch: firstHunkPatch,
    });
    expect(res).toEqual({ ok: true });

    const afterFirstRevert = readFileSync(filePath, "utf8").trimEnd().split("\n");
    expect(afterFirstRevert[0]).toBe("export const top = 'original-top';");
    expect(afterFirstRevert[9]).toBe("export const bottom = 'edited-bottom';");

    // Rejects path traversal and mismatched file headers in patch payload.
    await expect(
      gitRevertHunk({
        cwd: repo,
        path: "../escape.ts",
        patch: firstHunkPatch,
      }),
    ).rejects.toMatchObject({ code: -32000, data: { code: "invalid_params" } });

    await expect(
      gitRevertHunk({
        cwd: repo,
        path: "src/service.ts",
        patch: `--- a/src/other.ts\n+++ b/src/other.ts\n${firstHunkPatch}\n`,
      }),
    ).rejects.toMatchObject({ code: -32000, data: { code: "invalid_params" } });
  });

  it("commits selected files only and pushes to a local bare remote (auto-setting upstream then fast-forwarding)", async () => {
    const bareRemote = makeTempDir("lsh-bare-remote-");
    execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore" });

    const repo = initGitRepo("lsh-push-repo-");
    runGit(repo, ["remote", "add", "origin", bareRemote]);
    writeFileSync(join(repo, "README.md"), "# hello\n", "utf8");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "initial"]);

    // Switch to a new feature branch with NO upstream set yet.
    runGit(repo, ["checkout", "-b", "feat/shipping"]);
    writeFileSync(join(repo, "keep.txt"), "commit-me\n", "utf8");
    writeFileSync(join(repo, "leave.txt"), "uncommitted\n", "utf8");

    // Partial commit: only keep.txt is committed; leave.txt stays untracked.
    const commit1 = await gitCommit({
      cwd: repo,
      message: "feat: partial commit",
      paths: ["keep.txt"],
    });
    expect(commit1.branch).toBe("feat/shipping");
    const remainingDiff = await gitDiff({ cwd: repo });
    expect(remainingDiff.files.map((f) => f.path)).toEqual(["leave.txt"]);

    // First push sets upstream (-u origin HEAD).
    const push1 = await gitPush({ cwd: repo });
    expect(push1).toMatchObject({
      ok: true,
      branch: "feat/shipping",
      remote: "origin",
      setUpstream: true,
    });
    expect(runGit(bareRemote, ["rev-parse", "refs/heads/feat/shipping"])).toBe(commit1.sha);

    // Second commit + push uses existing upstream tracking branch (`setUpstream: false`).
    const commit2 = await gitCommit({
      cwd: repo,
      message: "feat: commit remaining",
      stageAll: true,
    });
    const push2 = await gitPush({ cwd: repo });
    expect(push2).toMatchObject({
      ok: true,
      branch: "feat/shipping",
      remote: "origin",
      setUpstream: false,
    });
    expect(runGit(bareRemote, ["rev-parse", "refs/heads/feat/shipping"])).toBe(commit2.sha);
  });

  it("applies .linkshell/worktree.json symlinks & copies and rejects path-traversal or external symlink escapes", async () => {
    const repo = initGitRepo("lsh-wt-config-");
    const home = makeTempDir("lsh-wt-home-");

    writeFileSync(join(repo, "index.js"), "console.log('app');\n", "utf8");
    mkdirSync(join(repo, ".linkshell"), { recursive: true });
    writeFileSync(
      join(repo, ".linkshell", "worktree.json"),
      JSON.stringify({
        symlinks: ["node_modules", "nonexistent-optional-cache"],
        copy: ["config/local.json", "certs"],
      }),
      "utf8",
    );
    runGit(repo, ["add", "index.js"]);
    runGit(repo, ["commit", "-m", "base commit"]);

    // Untracked dependencies & local files in source repo.
    mkdirSync(join(repo, "node_modules", "demo-pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "demo-pkg", "index.js"), "module.exports = 42;\n", "utf8");
    mkdirSync(join(repo, "config"), { recursive: true });
    writeFileSync(join(repo, "config", "local.json"), '{"port":3000}\n', "utf8");
    mkdirSync(join(repo, "certs"), { recursive: true });
    writeFileSync(join(repo, "certs", "dev.pem"), "DEV-CERT\n", "utf8");

    const created = await createWorktree(repo, home, "feature-test");
    expect(existsSync(created.path)).toBe(true);

    const wtNodeModules = join(created.path, "node_modules");
    expect(lstatSync(wtNodeModules).isSymbolicLink()).toBe(true);
    expect(realpathSync(wtNodeModules)).toBe(realpathSync(join(repo, "node_modules")));
    expect(readFileSync(join(wtNodeModules, "demo-pkg", "index.js"), "utf8")).toBe("module.exports = 42;\n");

    const wtLocalConfig = join(created.path, "config", "local.json");
    expect(lstatSync(wtLocalConfig).isSymbolicLink()).toBe(false);
    expect(readFileSync(wtLocalConfig, "utf8")).toBe('{"port":3000}\n');
    expect(readFileSync(join(created.path, "certs", "dev.pem"), "utf8")).toBe("DEV-CERT\n");

    // Rejects `../` traversal and cleans up the aborted worktree automatically.
    writeFileSync(
      join(repo, ".linkshell", "worktree.json"),
      JSON.stringify({ symlinks: ["../outside-secret"] }),
      "utf8",
    );
    await expect(createWorktree(repo, home, "traversal-attempt")).rejects.toBeInstanceOf(RpcError);

    // Rejects `.git` targets and absolute paths.
    const safeTarget = makeTempDir("lsh-wt-target-");
    writeFileSync(
      join(repo, ".linkshell", "worktree.json"),
      JSON.stringify({ copy: [".git/config"] }),
      "utf8",
    );
    expect(() => applyWorktreeSetupConfig(repo, safeTarget)).toThrow(/超出仓库范围/);

    writeFileSync(
      join(repo, ".linkshell", "worktree.json"),
      JSON.stringify({ copy: ["/etc/hosts"] }),
      "utf8",
    );
    expect(() => applyWorktreeSetupConfig(repo, safeTarget)).toThrow(/绝对路径/);

    // Rejects an in-repo symlink pointing outside the source repository root.
    const outsideDir = makeTempDir("lsh-outside-secret-");
    writeFileSync(join(outsideDir, "secret.txt"), "top-secret\n", "utf8");
    symlinkSync(outsideDir, join(repo, "escaped-link"));
    writeFileSync(
      join(repo, ".linkshell", "worktree.json"),
      JSON.stringify({ symlinks: ["escaped-link"] }),
      "utf8",
    );
    expect(() => applyWorktreeSetupConfig(repo, safeTarget)).toThrow(/超出仓库范围/);
  });
});
