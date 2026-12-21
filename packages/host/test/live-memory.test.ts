import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DIVE_MEMORY_JSON_FILE,
  DIVE_MEMORY_MD_FILE,
  DIVE_MEMORY_STATE_FILE,
  estimateTokens,
  isSensitiveEntry,
  LiveMemoryStore,
  MAX_L0_LINES,
  MAX_L0_TOKENS,
  sanitizeUrl,
  scrubSensitiveText,
  type DiveMemoryHubLike,
  type LiveMemorySnapshot,
} from "../src/live/memory.js";
import { runDiveStartupScan } from "../src/live/startup-scan.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "linkshell-dive-mem-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Dive memory privacy & secret guardrails", () => {
  it("scrubs API keys, Bearer/JWT/sk-/AIza/AQ. tokens, passwords, and sensitive files", () => {
    const raw = [
      "openai sk-proj-abcdef1234567890ABCDEF",
      "gemini AIzaSyD1234567890abcdefghijklmno",
      "oauth AQ.Ab8RN6L_1234567890abcdef123",
      "gh ghp_1234567890abcdefghij1234567890",
      "header Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890",
      "password=MySuperSecretPassword99",
      "Read /Users/dev/app/.env.local and ~/.linkshell/live-gemini.key and ~/.linkshell/auth.json and identity.json",
      "https://admin:hunter2@git.internal.local/repo",
      "https://docs.example.com/guide?token=verysecret123&tab=1",
    ].join("\n");

    const scrubbed = scrubSensitiveText(raw);
    expect(scrubbed).not.toContain("sk-proj-");
    expect(scrubbed).not.toContain("AIzaSyD");
    expect(scrubbed).not.toContain("AQ.Ab8RN6L");
    expect(scrubbed).not.toContain("ghp_1234");
    expect(scrubbed).not.toContain("eyJhbGci");
    expect(scrubbed).not.toContain("MySuperSecretPassword99");
    expect(scrubbed).not.toContain(".env.local");
    expect(scrubbed).not.toContain("live-gemini.key");
    expect(scrubbed).not.toContain("auth.json");
    expect(scrubbed).not.toContain("identity.json");
    expect(scrubbed).not.toContain("hunter2");
    expect(scrubbed).not.toContain("verysecret123");
    expect(scrubbed).toContain("https://docs.example.com/guide");
  });

  it("sanitizes benign URLs by stripping query/hash and rejects banking/payment/auth URLs", () => {
    expect(sanitizeUrl("https://docs.itool.tech/dive/guide/?token=abc&utm=1#intro")).toBe(
      "https://docs.itool.tech/dive/guide",
    );
    expect(sanitizeUrl("https://laixueya.com/?ref=home")).toBe("https://laixueya.com");

    expect(sanitizeUrl("javascript:alert(1)")).toBeUndefined();
    expect(sanitizeUrl("file:///etc/passwd")).toBeUndefined();
    expect(sanitizeUrl("https://user:pass@example.com/home")).toBeUndefined();
    expect(sanitizeUrl("https://accounts.google.com/o/oauth2/auth")).toBeUndefined();
    expect(sanitizeUrl("https://checkout.stripe.com/c/pay/cs_123")).toBeUndefined();
    expect(sanitizeUrl("https://ebank.icbc.com.cn/perbank/index.jsp")).toBeUndefined();
    expect(sanitizeUrl("https://pay.weixin.qq.com/index.php")).toBeUndefined();
    expect(sanitizeUrl("https://www.alipay.com/trade")).toBeUndefined();
    expect(sanitizeUrl("https://app.example.com/oauth/authorize")).toBeUndefined();
    expect(sanitizeUrl("https://app.example.com/login")).toBeUndefined();
    expect(sanitizeUrl("https://my.1password.com/vault")).toBeUndefined();
  });

  it("detects sensitive entries across kinds", () => {
    expect(isSensitiveEntry({ kind: "fact", title: "API", value: "sk-ant-api03-1234567890abcdefgh" })).toBe(true);
    expect(isSensitiveEntry({ kind: "fact", title: "Gemini", value: "AIzaSyA1234567890abcdefghijklm" })).toBe(true);
    expect(isSensitiveEntry({ kind: "fact", title: "Token", value: "AQ.Ab8RN6L_1234567890abcdef" })).toBe(true);
    expect(isSensitiveEntry({ kind: "project", title: "Env", value: "/work/app/.env" })).toBe(true);
    expect(isSensitiveEntry({ kind: "fact", title: "Auth", value: "~/.linkshell/auth.json" })).toBe(true);
    expect(isSensitiveEntry({ kind: "fact", title: "Id", value: "~/.linkshell/identity.json" })).toBe(true);
    expect(isSensitiveEntry({ kind: "fact", title: "Key", value: "/tmp/server.key" })).toBe(true);
    expect(isSensitiveEntry({ kind: "app", title: "1Password", value: "1Password" })).toBe(true);
    expect(isSensitiveEntry({ kind: "app", title: "Keychain Access", value: "Keychain Access" })).toBe(true);
    expect(isSensitiveEntry({ kind: "url", title: "Pay", value: "https://paypal.com/myaccount" })).toBe(true);

    expect(isSensitiveEntry({ kind: "project", title: "LinkShell", value: "/Users/dev/claude-remote" })).toBe(false);
    expect(isSensitiveEntry({ kind: "url", title: "来学鸭官网", value: "https://laixueya.com" })).toBe(false);
    expect(isSensitiveEntry({ kind: "app", title: "Cursor", value: "Cursor", aliases: ["Cursor IDE"] })).toBe(false);
  });
});

describe("LiveMemoryStore storage, budgets, pins, recall, consolidation & reflection", () => {
  it("initializes with needsPrompt=true, writes 0o600 files, and supports dismiss/clear/reload", () => {
    const home = makeTempDir();
    const store = new LiveMemoryStore({ home });

    const initial = store.getSnapshot();
    expect(initial.needsPrompt).toBe(true);
    expect(initial.prompted).toBe(false);
    expect(initial.markdown).toBe("");

    // Record a verified fact and verify 0o600 permissions on all three files
    const entry = store.recordVerifiedFact({
      kind: "url",
      title: "来学鸭官网",
      value: "https://laixueya.com/?utm=test",
      aliases: ["来学鸭", "laixueya"],
    });
    expect(entry?.value).toBe("https://laixueya.com");

    // Sensitive fact is silently rejected
    expect(
      store.recordVerifiedFact({
        kind: "fact",
        title: "Secret",
        value: "AIzaSyA1234567890abcdefghijklmnop",
      }),
    ).toBeNull();

    // Manual markdown scrubs secrets and drops banking/auth URLs while preserving benign lines
    const manualSnap = store.saveManualMarkdown(
      [
        "# Dive Memory",
        "- [pin] 常用文档: https://docs.itool.tech",
        "- [pin] 银行: https://ebank.icbc.com.cn/perbank",
        "- api_key=sk-proj-1234567890abcdefghij",
      ].join("\n"),
    );
    expect(manualSnap.markdown).toContain("https://docs.itool.tech");
    expect(manualSnap.markdown).not.toContain("icbc.com.cn");
    expect(manualSnap.markdown).not.toContain("sk-proj-");

    // Re-add verified URL so reload assertions test both
    store.recordVerifiedFact({
      kind: "url",
      title: "来学鸭官网",
      value: "https://laixueya.com/?utm=test",
      aliases: ["来学鸭", "laixueya"],
    });

    for (const file of [DIVE_MEMORY_MD_FILE, DIVE_MEMORY_JSON_FILE, DIVE_MEMORY_STATE_FILE]) {
      const mode = statSync(join(home, file)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Reload from disk and ensure secrets never landed on disk
    const rawJson = readFileSync(join(home, DIVE_MEMORY_JSON_FILE), "utf8");
    const rawMd = readFileSync(join(home, DIVE_MEMORY_MD_FILE), "utf8");
    expect(rawJson).not.toContain("AIzaSy");
    expect(rawMd).not.toContain("AIzaSy");
    expect(rawMd).toContain("https://laixueya.com");

    // Crash recovery: stale scanning=true in state file resets to false on load
    writeFileSync(
      join(home, DIVE_MEMORY_STATE_FILE),
      JSON.stringify({ prompted: true, optedIn: true, includeBookmarks: false, scanning: true }),
      { mode: 0o600 },
    );
    const reloaded = new LiveMemoryStore({ home });
    expect(reloaded.getSnapshot().scanning).toBe(false);
    expect(reloaded.getSnapshot().needsPrompt).toBe(false);

    // Clear resets entries & markdown
    const cleared = reloaded.clearAll();
    expect(cleared.counts.total).toBe(0);
    expect(cleared.markdown).toBe("");
    expect(cleared.prompted).toBe(true);

    // Dismiss on fresh home suppresses prompt
    const freshHome = makeTempDir();
    const fresh = new LiveMemoryStore({ home: freshHome });
    expect(fresh.getSnapshot().needsPrompt).toBe(true);
    const dismissed = fresh.dismissPrompt();
    expect(dismissed.needsPrompt).toBe(false);
    expect(dismissed.prompted).toBe(true);
    expect(dismissed.optedIn).toBe(false);
  });

  it("enforces <= 500 estimated tokens & <= 32 lines while preserving [pin] lines and ranking active items", () => {
    const home = makeTempDir();
    let clock = 1_700_000_000_000;
    const store = new LiveMemoryStore({ home, now: () => clock });

    // Save a manual [pin] rule first
    store.saveManualMarkdown("# Dive Memory\n- [pin] 始终用 Google Chrome 打开内部管理后台\n- [pin] 提分侠官网: https://tifenxia.com\n");

    // Seed 65 entries: stale low-hit scan entries vs recent hot verified entries
    const staleTs = clock - 90 * 86_400_000;
    for (let i = 0; i < 40; i += 1) {
      store.mergeScannedEntries(
        [
          {
            kind: "project",
            title: `stale-archive-project-number-${i}`,
            value: `/Users/dev/archive/stale-archive-project-number-${i}`,
            aliases: [`oldproj${i}`],
            source: "scan",
            confidence: 0.6,
            now: staleTs,
          },
        ],
        staleTs,
      );
    }

    for (let i = 0; i < 20; i += 1) {
      store.mergeScannedEntries(
        [
          {
            kind: "url",
            title: `Bookmark Site ${i}`,
            value: `https://site-${i}.example.net/docs/overview`,
            fromBookmark: true,
            source: "scan",
            confidence: 0.7,
            now: staleTs,
          },
        ],
        staleTs,
      );
    }

    // Add hot verified project & URL
    const hotProject = store.recordVerifiedFact({
      kind: "project",
      title: "LinkShell",
      value: "/Users/dev/claude-remote",
      aliases: ["linkshell", "远程编程"],
      source: "verified_action",
      now: clock,
    });
    expect(hotProject).not.toBeNull();
    // Simulate repeated recalls to make LinkShell hot
    store.recall("LinkShell");
    store.recall("LinkShell");
    store.recall("LinkShell");

    // Test conflict resolution: older scan URL vs newer verified URL for same title
    store.mergeScannedEntries(
      [
        {
          kind: "url",
          title: "笔袋官网",
          value: "https://old-bidai.example.net",
          source: "scan",
          now: staleTs,
        },
      ],
      staleTs,
    );
    clock += 1000;
    store.recordVerifiedFact({
      kind: "url",
      title: "笔袋官网",
      value: "https://bidai.itool.tech",
      aliases: ["笔袋", "bidai"],
      source: "verified_action",
      now: clock,
    });

    const snap = store.consolidate(clock);
    const lines = snap.markdown.split(/\r?\n/).filter((l) => l.trim().length > 0);
    expect(lines.length).toBeLessThanOrEqual(MAX_L0_LINES);
    expect(estimateTokens(snap.markdown)).toBeLessThanOrEqual(MAX_L0_TOKENS);

    // Pinned rules MUST survive consolidation
    expect(snap.markdown).toContain("始终用 Google Chrome 打开内部管理后台");
    expect(snap.markdown).toContain("https://tifenxia.com");
    // Hot project & newest verified URL promoted into L0; older conflicting URL replaced
    expect(snap.markdown).toContain("LinkShell");
    expect(snap.markdown).toContain("https://bidai.itool.tech");
    expect(snap.markdown).not.toContain("https://old-bidai.example.net");

    // Demoted stale item is NOT in L0 (evicted by budget) yet STILL recallable from L1!
    const demotedRecall = store.recall("stale-archive-project-number-39");
    expect(demotedRecall.length).toBeGreaterThan(0);
    expect(demotedRecall[0].value).toBe("/Users/dev/archive/stale-archive-project-number-39");
  });

  it("performs <15ms bilingual fuzzy/alias recall and increments hitCount", () => {
    const home = makeTempDir();
    const store = new LiveMemoryStore({ home });

    // Seed 300 entries to test recall latency under realistic load
    const bulk = Array.from({ length: 300 }, (_, i) => ({
      kind: "url" as const,
      title: `Reference Doc ${i}`,
      value: `https://docs-${i}.itool.tech/section`,
      aliases: [`ref${i}`],
      source: "scan" as const,
    }));
    store.mergeScannedEntries(bulk);
    store.recordVerifiedFact({
      kind: "url",
      title: "来学鸭官网",
      value: "https://laixueya.com",
      aliases: ["来学鸭", "laixueya", "lxy"],
    });
    store.saveManualMarkdown("# Dive Memory\n- [pin] 每周五下午三点导出周报到飞书\n");

    const beforeEntry = store.listEntries().find((e) => e.value === "https://laixueya.com");
    const initialHits = beforeEntry?.hitCount ?? 0;

    const t0 = performance.now();
    const hits = store.recall("帮我打开来学鸭官网");
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(15);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].value).toBe("https://laixueya.com");

    const afterEntry = store.listEntries().find((e) => e.value === "https://laixueya.com");
    expect(afterEntry?.hitCount).toBe(initialHits + 1);

    // Also matches manual L0 pin lines
    const pinHits = store.recall("导出周报 飞书");
    expect(pinHits.some((h) => h.value.includes("导出周报"))).toBe(true);
  });

  it("builds bounded L0 + L2 prompt context with active hub sessions while scrubbing sensitive titles", () => {
    const home = makeTempDir();
    const mockHub: DiveMemoryHubLike = {
      listSessions: () => ({
        sessions: [
          {
            id: "codex:1",
            agent: "codex",
            title: "Optimize Dive memory",
            cwd: "/Users/dev/claude-remote",
            status: "running",
          },
          {
            id: "claude:2",
            agent: "claude",
            title: "Debug sk-proj-secret1234567890abcdef",
            cwd: "/Users/dev/bidai",
            status: "idle",
          },
        ],
      }),
    };

    const store = new LiveMemoryStore({ home, hub: mockHub });
    store.recordVerifiedFact({
      kind: "project",
      title: "LinkShell",
      value: "/Users/dev/claude-remote",
    });

    const ctx = store.getPromptContext({
      frontApp: "Cursor",
      windows: [
        { app: "Cursor", title: "memory.ts — claude-remote", focused: true },
        { app: "1Password", title: "Personal Vault" },
        { app: "Google Chrome", title: "Login https://accounts.google.com/signin" },
      ],
    });

    expect(ctx).toContain("[Personal Memory — L0]");
    expect(ctx).toContain("[Live Workspace — L2]");
    expect(ctx).toContain("Cursor");
    expect(ctx).toContain("Optimize Dive memory");
    expect(ctx).not.toContain("1Password");
    expect(ctx).not.toContain("Personal Vault");
    expect(ctx).not.toContain("sk-proj-secret");
    expect(ctx).not.toContain("accounts.google.com");
  });

  it("reflectSession extracts only verified non-corrected actions, respects privacy pauses, and runs llmReflect safely", async () => {
    const home = makeTempDir();
    const store = new LiveMemoryStore({ home });

    const llmReflect = vi.fn(async () =>
      JSON.stringify([
        { kind: "alias", title: "提分侠", value: "tifenxia-app", aliases: ["tfx"] },
        { kind: "fact", title: "Leak", value: "sk-live-1234567890abcdefghij" },
      ]),
    );

    const res = await store.reflectSession({
      hadPrivacyPause: false,
      transcript: [
        { role: "user", text: "今天天气怎么样" },
        { role: "user", text: "记住 笔袋官网是 https://bidai.itool.tech" },
        { role: "user", text: "记住 秘密密码是 supersecret123", privacyPaused: true },
      ],
      verifiedActions: [
        { tool: "open_url", args: { url: "https://laixueya.com/home?token=secret123" }, ok: true },
        { tool: "open_url", args: { url: "https://wrong-guess.example.net" }, ok: false },
        { tool: "open_url", args: { url: "https://corrected.example.net" }, ok: true, userCorrected: true },
        { tool: "open_app", args: { name: "Figma" }, ok: true },
        { tool: "delegate_coding_agent", args: { agent: "codex", cwd: "/Users/dev/tifenxia" }, ok: true },
      ],
      llmReflect,
    });

    expect(res.added).toBeGreaterThanOrEqual(4);
    expect(res.skippedPrivacy).toBe(true);
    expect(res.consolidated).toBe(true);
    expect(llmReflect).toHaveBeenCalledTimes(1);

    const entries = store.listEntries();
    expect(entries.some((e) => e.value === "https://laixueya.com/home")).toBe(true);
    expect(entries.some((e) => e.value === "https://bidai.itool.tech")).toBe(true);
    expect(entries.some((e) => e.title === "Figma")).toBe(true);
    expect(entries.some((e) => e.value === "/Users/dev/tifenxia")).toBe(true);
    expect(entries.some((e) => e.title === "提分侠")).toBe(true);

    // Failed, corrected, ephemeral, secret, and privacy-paused content must NOT be stored
    expect(entries.some((e) => e.value.includes("wrong-guess"))).toBe(false);
    expect(entries.some((e) => e.value.includes("corrected.example"))).toBe(false);
    expect(entries.some((e) => e.value.includes("天气"))).toBe(false);
    expect(entries.some((e) => e.value.includes("sk-live"))).toBe(false);
    expect(entries.some((e) => e.value.includes("supersecret"))).toBe(false);

    // When hadPrivacyPause is true, transcript and llmReflect are completely skipped
    const llmReflectSkipped = vi.fn(async () => "[]");
    const privRes = await store.reflectSession({
      hadPrivacyPause: true,
      transcript: [{ role: "user", text: "记住 隐私网站是 https://private-site.example.net" }],
      verifiedActions: [],
      llmReflect: llmReflectSkipped,
    });
    expect(privRes.skippedPrivacy).toBe(true);
    expect(llmReflectSkipped).not.toHaveBeenCalled();
    expect(store.listEntries().some((e) => e.value.includes("private-site"))).toBe(false);
  });
});

describe("Dive opt-in background startup scanner", () => {
  function setupMockWorkspace() {
    const root = makeTempDir("linkshell-dive-scan-");
    const home = join(root, "linkshell-home");
    const userHome = join(root, "user-home");
    const appsDir = join(root, "Applications");
    const reposRoot = join(userHome, "repos");

    mkdirSync(home, { recursive: true });
    mkdirSync(appsDir, { recursive: true });
    mkdirSync(reposRoot, { recursive: true });

    // Repo 1: Chinese/English brand + official URL + credentialed git remote + decoy secret in README
    const repoLxy = join(reposRoot, "laixueya-web");
    mkdirSync(join(repoLxy, ".git"), { recursive: true });
    writeFileSync(
      join(repoLxy, "package.json"),
      JSON.stringify({
        name: "@itool/laixueya",
        description: "来学鸭官方 Web 端",
        homepage: "https://laixueya.com/?utm_source=pkg",
      }),
    );
    writeFileSync(
      join(repoLxy, ".git", "config"),
      '[remote "origin"]\n\turl = https://ghp_1234567890abcdefghijklmnop1234@github.com/itool/laixueya-web.git\n',
    );
    writeFileSync(
      join(repoLxy, "README.md"),
      [
        "# 来学鸭 (LaiXueYa)",
        "",
        "来学鸭官网：https://laixueya.com，AI 学习助手。",
        "API_KEY=sk-proj-secret1234567890abcdef",
        "Check .env.local before running.",
      ].join("\n"),
    );

    // Repo 2: Discovered via ~/.claude/projects encoded directory name (hyphenated!)
    const repoBidai = join(reposRoot, "bidai-app");
    mkdirSync(join(repoBidai, ".git"), { recursive: true });
    writeFileSync(join(repoBidai, "package.json"), JSON.stringify({ name: "bidai-app" }));
    writeFileSync(join(repoBidai, "AGENTS.md"), "# 笔袋 (Bidai)\n官网地址 https://bidai.itool.tech\n");

    const claudeEncodedName = repoBidai.replace(/\//g, "-");
    const claudeProjDir = join(userHome, ".claude", "projects", claudeEncodedName);
    mkdirSync(claudeProjDir, { recursive: true });
    // Put a sensitive conversation body inside ~/.claude/projects to prove scanner NEVER reads it
    writeFileSync(
      join(claudeProjDir, "session-secret.jsonl"),
      JSON.stringify({ role: "user", content: "NeverReadThisClaudeBody https://never-read-claude.example.net" }) + "\n",
    );

    // Repo 3: Discovered via ~/.codex/sessions first-line session_meta cwd (line 2 secret body MUST NOT be read!)
    const repoLinkshell = join(reposRoot, "claude-remote");
    mkdirSync(join(repoLinkshell, ".git"), { recursive: true });
    writeFileSync(join(repoLinkshell, "README.md"), "# LinkShell\nFollow coding agents from phone.\n");

    const codexDayDir = join(userHome, ".codex", "sessions", "2026", "12", "20");
    mkdirSync(codexDayDir, { recursive: true });
    writeFileSync(
      join(codexDayDir, "rollout-2026-12-20.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "s1", cwd: repoLinkshell } }),
        JSON.stringify({ type: "message", content: "NeverReadCodexBody https://never-read-codex.example.net" }),
      ].join("\n") + "\n",
    );

    // Repo 4: Discovered via Cursor recent workspace storage.json
    const repoTifenxia = join(reposRoot, "tifenxia-pro");
    mkdirSync(join(repoTifenxia, ".git"), { recursive: true });
    writeFileSync(join(repoTifenxia, "README.md"), "# 提分侠 (Tifenxia)\nhttps://tifenxia.itool.tech\n");

    const cursorStorageDir = join(userHome, "Library", "Application Support", "Cursor", "User", "globalStorage");
    mkdirSync(cursorStorageDir, { recursive: true });
    writeFileSync(
      join(cursorStorageDir, "storage.json"),
      JSON.stringify({
        openedPathsList: {
          entries: [{ folderUri: pathToFileURL(repoTifenxia).href }],
        },
      }),
    );

    // Mock macOS apps (including a password manager that must be filtered out)
    for (const app of ["Cursor.app", "WeChat.app", "Google Chrome.app", "1Password.app"]) {
      mkdirSync(join(appsDir, app), { recursive: true });
    }

    // Mock Chrome Bookmarks JSON (benign with query token + sensitive banking/auth URLs)
    const chromeDefault = join(userHome, "Library", "Application Support", "Google", "Chrome", "Default");
    mkdirSync(chromeDefault, { recursive: true });
    writeFileSync(
      join(chromeDefault, "Bookmarks"),
      JSON.stringify({
        roots: {
          bookmark_bar: {
            type: "folder",
            children: [
              {
                type: "url",
                name: "iTool Docs",
                url: "https://docs.itool.tech/dive?token=eyJhbGciOiJIUzI1NiJ9.eyJ1IjoxfQ.abcdef123456&tab=2#top",
              },
              {
                type: "url",
                name: "ICBC Bank",
                url: "https://ebank.icbc.com.cn/perbank/index.jsp",
              },
              {
                type: "url",
                name: "Google Login",
                url: "https://accounts.google.com/signin",
              },
              {
                type: "url",
                name: "Local Dev",
                url: "http://localhost:3000/debug",
              },
            ],
          },
        },
      }),
    );

    const mockHub: DiveMemoryHubLike = {
      listSessions: () => ({
        sessions: [{ id: "codex:abc", agent: "codex", cwd: repoLxy, title: "Fix landing", updatedAt: Date.now() }],
      }),
      listProjects: async () => [{ cwd: repoLxy, name: "laixueya-web", lastActiveAt: Date.now(), sessionCount: 5 }],
    };

    return { home, userHome, appsDir, mockHub, repoLxy, repoBidai, repoLinkshell, repoTifenxia };
  }

  it("scans mock repos, IDE workspaces, Claude/Codex metadata & apps while strictly skipping bookmarks by default", async () => {
    const { home, userHome, appsDir, mockHub, repoLxy, repoBidai, repoLinkshell, repoTifenxia } = setupMockWorkspace();

    const result = await runDiveStartupScan({
      home,
      userHome,
      appDirs: [appsDir],
      defaultBrowser: "Google Chrome",
      includeBookmarks: false,
      hub: mockHub,
    });

    expect(result.summary.projects).toBe(4);
    expect(result.summary.bookmarks).toBe(0);
    expect(result.summary.apps).toBe(3); // Cursor, WeChat, Google Chrome (1Password excluded!)
    expect(estimateTokens(result.markdown)).toBeLessThanOrEqual(MAX_L0_TOKENS);
    expect(result.markdown.split(/\r?\n/).filter((l) => l.trim()).length).toBeLessThanOrEqual(MAX_L0_LINES);

    // Secrets & conversation bodies never persisted
    const diskJson = readFileSync(join(home, DIVE_MEMORY_JSON_FILE), "utf8");
    const diskMd = readFileSync(join(home, DIVE_MEMORY_MD_FILE), "utf8");
    for (const raw of [diskJson, diskMd]) {
      expect(raw).not.toContain("ghp_1234");
      expect(raw).not.toContain("sk-proj-secret");
      expect(raw).not.toContain("NeverReadThisClaudeBody");
      expect(raw).not.toContain("NeverReadCodexBody");
      expect(raw).not.toContain("1Password");
      expect(raw).not.toContain("docs.itool.tech/dive"); // bookmarks disabled!
    }

    // Automatic Chinese/English product name <-> local path <-> official domain linking!
    const store = new LiveMemoryStore({ home });
    expect(store.recall("来学鸭官网")[0]?.value).toBe("https://laixueya.com");
    expect(store.recall("来学鸭项目").some((h) => h.value === repoLxy)).toBe(true);
    expect(store.recall("笔袋官网")[0]?.value).toBe("https://bidai.itool.tech");
    expect(store.recall("Bidai").some((h) => h.value === repoBidai)).toBe(true);
    expect(store.recall("LinkShell").some((h) => h.value === repoLinkshell)).toBe(true);
    expect(store.recall("提分侠").some((h) => h.value === repoTifenxia)).toBe(true);
    expect(store.recall("微信").some((h) => h.title === "WeChat")).toBe(true);
  });

  it("includes sanitized bookmarks when includeBookmarks=true and deduplicates concurrent startBackgroundScan calls", async () => {
    const { home, userHome, appsDir, mockHub } = setupMockWorkspace();
    const store = new LiveMemoryStore({ home, hub: mockHub });

    // Pre-existing user pin must survive scan!
    store.saveManualMarkdown("# Dive Memory\n- [pin] 不要自动关闭 Xcode\n");

    const updates: LiveMemorySnapshot[] = [];
    const llmDistill = vi.fn(async (rawSummary: string) => {
      // Ensure rawSummary sent to LLM contains zero secrets
      expect(rawSummary).not.toContain("sk-proj-");
      expect(rawSummary).not.toContain("ghp_1234");
      return JSON.stringify([
        { kind: "alias", title: "鸭子", value: "来学鸭", aliases: ["lxy"] },
        { kind: "fact", title: "BadSecret", value: "AIzaSyA1234567890abcdefghijklmno" },
      ]);
    });

    const scanOpts = {
      includeBookmarks: true,
      llmDistill,
      onUpdate: (snap: LiveMemorySnapshot) => updates.push(snap),
      scanOptions: {
        userHome,
        appDirs: [appsDir],
        defaultBrowser: "Arc",
      },
    };

    // Launch two concurrent scans — must dedupe into a single in-flight promise!
    const p1 = store.startBackgroundScan(scanOpts);
    const p2 = store.startBackgroundScan(scanOpts);
    expect(p1).toBe(p2);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(llmDistill).toHaveBeenCalledTimes(1);

    // Observer saw scanning=true followed by scanning=false
    expect(updates[0]?.scanning).toBe(true);
    expect(updates[updates.length - 1]?.scanning).toBe(false);
    expect(updates[updates.length - 1]?.needsPrompt).toBe(false);

    // Benign bookmark included with query token stripped; sensitive banking/auth/localhost excluded
    expect(r1.summary.bookmarks).toBe(1);
    const bmHits = store.recall("iTool Docs");
    expect(bmHits[0]?.value).toBe("https://docs.itool.tech/dive");

    const diskJson = readFileSync(join(home, DIVE_MEMORY_JSON_FILE), "utf8");
    expect(diskJson).not.toContain("eyJhbGci");
    expect(diskJson).not.toContain("icbc.com.cn");
    expect(diskJson).not.toContain("accounts.google.com");
    expect(diskJson).not.toContain("localhost:3000");
    expect(diskJson).not.toContain("AIzaSyA");

    // Pre-existing [pin] survived scan & consolidation
    expect(store.getSnapshot().markdown).toContain("不要自动关闭 Xcode");
    // Clean LLM distilled alias landed
    expect(store.recall("鸭子").some((h) => h.value === "来学鸭")).toBe(true);
  });
});
