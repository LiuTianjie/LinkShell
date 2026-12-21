import { execFile } from "node:child_process";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  isSensitiveEntry,
  LiveMemoryStore,
  parseStructuredLlmFacts,
  sanitizeUrl,
  scrubSensitiveText,
  type DiveMemoryHubLike,
  type LiveMemoryScanSummary,
  type LiveMemoryState,
  type RecordVerifiedFactInput,
} from "./memory.js";

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_REPOS = 12;
const MAX_DOC_LINES = 20;
const MAX_CODEX_SESSION_FILES = 24;
const CODEX_HEADER_BYTES = 4096;
const MAX_APPS = 30;
const MAX_BOOKMARKS = 200;
const PLUTIL_TIMEOUT_MS = 2000;
const REPO_SCAN_CONCURRENCY = 4;

export interface DiveStartupScanOptions {
  home: string;
  includeBookmarks?: boolean;
  hub?: DiveMemoryHubLike;
  llmDistill?: (rawSummary: string) => Promise<string | undefined>;
  /** Existing store instance to update in-place (used by `LiveMemoryStore.startBackgroundScan`). */
  store?: LiveMemoryStore;
  /** Optional overrides for deterministic testing (never touch real `~` in unit tests). */
  userHome?: string;
  appDirs?: string[];
  extraRepoDirs?: string[];
  defaultBrowser?: string;
  maxRepos?: number;
  now?: () => number;
}

export interface DiveStartupScanResult {
  summary: LiveMemoryScanSummary;
  entriesAdded: number;
  entriesTotal: number;
  markdown: string;
  state: LiveMemoryState;
}

interface CandidateRepoScore {
  path: string;
  score: number;
  lastActiveAt: number;
  sources: Set<string>;
}

// ── Known macOS Apps & Bilingual Aliases ────────────────────────────────

const KNOWN_APP_ALIASES: Record<string, { aliases: string[]; priority: number }> = {
  "google chrome": { aliases: ["Chrome", "谷歌浏览器"], priority: 10 },
  safari: { aliases: ["Safari 浏览器"], priority: 10 },
  arc: { aliases: ["Arc 浏览器"], priority: 10 },
  cursor: { aliases: ["Cursor IDE"], priority: 10 },
  "visual studio code": { aliases: ["VS Code", "VSCode", "Code"], priority: 10 },
  xcode: { aliases: ["Xcode IDE"], priority: 9 },
  wechat: { aliases: ["微信"], priority: 10 },
  feishu: { aliases: ["飞书", "Lark"], priority: 10 },
  lark: { aliases: ["飞书", "Feishu"], priority: 10 },
  slack: { aliases: ["Slack"], priority: 8 },
  discord: { aliases: ["Discord"], priority: 7 },
  telegram: { aliases: ["电报", "TG"], priority: 7 },
  notion: { aliases: ["Notion 笔记"], priority: 8 },
  figma: { aliases: ["Figma 设计"], priority: 9 },
  obsidian: { aliases: ["Obsidian 笔记"], priority: 8 },
  linear: { aliases: ["Linear"], priority: 7 },
  warp: { aliases: ["Warp 终端"], priority: 8 },
  ghostty: { aliases: ["Ghostty 终端"], priority: 8 },
  iterm: { aliases: ["iTerm2", "终端"], priority: 8 },
  terminal: { aliases: ["终端"], priority: 7 },
  raycast: { aliases: ["Raycast"], priority: 8 },
  docker: { aliases: ["Docker Desktop"], priority: 7 },
  orbstack: { aliases: ["OrbStack"], priority: 7 },
  postman: { aliases: ["Postman"], priority: 6 },
  tableplus: { aliases: ["TablePlus"], priority: 6 },
  spotify: { aliases: ["Spotify 音乐"], priority: 6 },
  music: { aliases: ["Apple Music", "音乐"], priority: 6 },
  "microsoft edge": { aliases: ["Edge"], priority: 7 },
  firefox: { aliases: ["火狐", "火狐浏览器"], priority: 7 },
  "brave browser": { aliases: ["Brave"], priority: 7 },
  zed: { aliases: ["Zed"], priority: 7 },
  windsurf: { aliases: ["Windsurf"], priority: 7 },
  antigravity: { aliases: ["Antigravity"], priority: 9 },
  linkshell: { aliases: ["LinkShell"], priority: 9 },
  simulator: { aliases: ["iOS 模拟器", "模拟器"], priority: 8 },
};

const BROWSER_BUNDLE_NAMES: Record<string, string> = {
  "com.google.chrome": "Google Chrome",
  "company.thebrowser.browser": "Arc",
  "com.apple.safari": "Safari",
  "org.mozilla.firefox": "Firefox",
  "com.microsoft.edgemac": "Microsoft Edge",
  "com.brave.browser": "Brave Browser",
  "app.zen-browser.zen": "Zen Browser",
  "com.operasoftware.opera": "Opera",
  "com.vivaldi.vivaldi": "Vivaldi",
};

const NON_OFFICIAL_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "example.com",
  "example.org",
  "img.shields.io",
  "shields.io",
  "badgen.net",
  "badge.fury.io",
  "codecov.io",
  "coveralls.io",
  "travis-ci.org",
  "travis-ci.com",
  "circleci.com",
  "npmjs.com",
  "www.npmjs.com",
  "registry.npmjs.org",
  "pypi.org",
  "crates.io",
  "raw.githubusercontent.com",
  "user-images.githubusercontent.com",
  "camo.githubusercontent.com",
  "w3.org",
  "www.w3.org",
  "schemas.microsoft.com",
  "json-schema.org",
]);

// ── Async Non-Blocking Helpers ──────────────────────────────────────────

async function yieldEventLoop(): Promise<void> {
  await new Promise<void>((r) => setImmediate(r));
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readTextSafe(filePath: string, maxBytes = 64_000): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0) return undefined;
    const len = Math.min(info.size, maxBytes);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await handle.read(buf, 0, len, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readPlistAsJson(plistPath: string): Promise<unknown | undefined> {
  if (process.platform !== "darwin") return undefined;
  if (!(await pathExists(plistPath))) return undefined;
  try {
    const { stdout } = await execFileAsync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], {
      timeout: PLUTIL_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf8",
    });
    return JSON.parse(stdout) as unknown;
  } catch {
    // TCC denial, missing plutil, or corrupt plist: silently skip.
    return undefined;
  }
}

function isIgnoredProjectDir(dirPath: string): boolean {
  const normalized = dirPath.replace(/\\/g, "/");
  if (!normalized || normalized === "/") return true;
  if (/^\/(?:System|usr|bin|sbin|dev|proc|sys|etc|Applications)(?:\/|$)/.test(normalized)) return true;
  if (/(?:^|\/)(?:\.linkshell|\.claude|\.codex|\.git|node_modules|\.cache)(?:\/|$)/i.test(normalized)) return true;
  if (isSensitiveEntry({ kind: "project", title: basename(normalized), value: normalized })) return true;
  return false;
}

/**
 * Decodes Claude Code encoded project directory names like `-Users-turning4th-claude-remote`
 * using filesystem-backed greedy matching so hyphenated directory names stay intact.
 */
async function decodeClaudeProjectDirName(folderName: string): Promise<string | undefined> {
  if (!folderName.startsWith("-")) return undefined;
  const parts = folderName.slice(1).split("-").filter(Boolean);
  if (parts.length === 0 || parts.length > 32) return undefined;

  let current = "/";
  let idx = 0;
  let probes = 0;

  while (idx < parts.length && probes < 256) {
    let matchedEnd = -1;
    // Try longest hyphen-joined segment first (e.g. `claude-remote` before `claude`).
    const maxJoin = Math.min(parts.length, idx + 6);
    for (let end = maxJoin; end > idx; end -= 1) {
      probes += 1;
      const segment = parts.slice(idx, end).join("-");
      const candidate = join(current, segment);
      if (await isDirectory(candidate)) {
        matchedEnd = end;
        current = candidate;
        break;
      }
      // Also check underscore variant if hyphen didn't match (Claude encodes `_` as `-` in some versions).
      if (end > idx + 1) {
        probes += 1;
        const underscoreCandidate = join(current, parts.slice(idx, end).join("_"));
        if (await isDirectory(underscoreCandidate)) {
          matchedEnd = end;
          current = underscoreCandidate;
          break;
        }
      }
    }
    if (matchedEnd < 0) return undefined;
    idx = matchedEnd;
  }

  return idx === parts.length && current !== "/" ? current : undefined;
}

async function findGitRoot(startDir: string, stopDir: string): Promise<string | undefined> {
  let current = resolve(startDir);
  const resolvedStop = resolve(stopDir);
  for (let depth = 0; depth < 4; depth += 1) {
    if (await pathExists(join(current, ".git"))) return current;
    if (current === resolvedStop) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

function normalizeGitRemoteUrl(rawRemote: string): string | undefined {
  const trimmed = rawRemote.trim();
  if (!trimmed) return undefined;
  // SSH syntax: git@github.com:owner/repo.git
  const sshMatch = trimmed.match(/^(?:ssh:\/\/)?(?:[^@\s]+@)?([A-Za-z0-9.-]+)[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (sshMatch && !trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
    return sanitizeUrl(`https://${sshMatch[1]}/${sshMatch[2]}`);
  }
  // HTTPS syntax (strip embedded user:token@ before sanitizing!)
  const strippedCreds = trimmed.replace(/^(https?:\/\/)[^@\s/]+@/i, "$1").replace(/\.git$/i, "");
  return sanitizeUrl(strippedCreds);
}

function parseOriginRemoteFromGitConfig(configText: string): string | undefined {
  const lines = configText.split(/\r?\n/);
  let inOrigin = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
      continue;
    }
    if (inOrigin) {
      const m = line.match(/^url\s*=\s*(.+)$/i);
      if (m?.[1]) return normalizeGitRemoteUrl(m[1]);
    }
  }
  return undefined;
}

function extractProductNamesAndUrls(
  docLines: string[],
  folderName: string,
  pkgName?: string,
  pkgDescription?: string,
  pkgHomepage?: string,
  gitRemoteUrl?: string,
): { title: string; aliases: string[]; officialUrls: string[] } {
  const aliases = new Set<string>();
  const officialUrls = new Set<string>();

  const cleanFolder = folderName.trim();
  if (cleanFolder) aliases.add(cleanFolder);

  const cleanPkgName = pkgName ? pkgName.replace(/^@[^/]+\//, "").trim() : "";
  if (cleanPkgName) aliases.add(cleanPkgName);

  let headingTitle: string | undefined;

  const maybeAddUrl = (raw: string) => {
    const clean = sanitizeUrl(raw.replace(/[),.;:`'"\]>]+$/, ""));
    if (!clean) return;
    if (gitRemoteUrl && clean.toLowerCase() === gitRemoteUrl.toLowerCase()) return;
    try {
      const host = new URL(clean).hostname.toLowerCase();
      if (NON_OFFICIAL_HOSTS.has(host)) return;
      if (host === "github.com" || host === "gitlab.com") return;
      officialUrls.add(clean);
    } catch {
      // Ignore invalid URL.
    }
  };

  if (pkgHomepage) maybeAddUrl(pkgHomepage);

  for (const rawLine of docLines) {
    const line = scrubSensitiveText(rawLine).trim();
    if (!line || line.includes("[REDACTED")) continue;

    // Extract primary `# Title` heading for bilingual brand mapping (e.g. `# 笔袋 (Bidai)` or `# LinkShell`).
    if (!headingTitle) {
      const heading = line.match(/^#{1,2}\s+(.{2,72})$/);
      if (heading?.[1]) {
        const cleanedHeading = heading[1]
          .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
          .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
          .replace(/[*_`~]/g, "")
          .trim();
        if (cleanedHeading && !/^(?:agents|claude|readme|overview|table of contents|目录|简介)$/i.test(cleanedHeading)) {
          headingTitle = cleanedHeading;
          // Split bilingual patterns like `笔袋 (Bidai)` or `来学鸭 — AI学习助手` while preserving hyphenated names like `claude-remote`.
          const parts = cleanedHeading
            .split(/(?:\s+[—–\-|:/]\s+|[()（）—–|：:/·]+)/)
            .map((p) => p.trim())
            .filter((p) => p.length >= 2 && p.length <= 32);
          for (const part of parts.slice(0, 4)) {
            aliases.add(part);
          }
        }
      }
    }

    // Extract URLs from sanitized doc lines (stop before CJK text & CJK punctuation).
    for (const m of line.matchAll(/https?:\/\/[^\s"'<>)\]，。；：！？、`（）【】《》\u3400-\u9fff]+/gi)) {
      maybeAddUrl(m[0]);
    }
  }

  // Also inspect package.json description for Chinese/English brand tokens & URLs
  if (pkgDescription) {
    const scrubbedDesc = scrubSensitiveText(pkgDescription);
    for (const m of scrubbedDesc.matchAll(/https?:\/\/[^\s"'<>)\]，。；：！？、`（）【】《》\u3400-\u9fff]+/gi)) {
      maybeAddUrl(m[0]);
    }
  }

  const primaryTitle =
    (headingTitle && headingTitle.split(/(?:\s+[—–\-|:]\s+|[()（）—–|：:])/)[0]?.trim()) ||
    cleanPkgName ||
    cleanFolder;

  return {
    title: primaryTitle.slice(0, 64),
    aliases: [...aliases].filter((a) => a.toLowerCase() !== primaryTitle.toLowerCase()).slice(0, 10),
    officialUrls: [...officialUrls].slice(0, 3),
  };
}

// ── Source Collectors (All Async & Best-Effort) ─────────────────────────

async function collectSessionAndAgentDirs(
  userHome: string,
  hub: DiveMemoryHubLike | undefined,
  addCandidate: (dirPath: string, weight: number, lastActiveAt: number, source: string) => void,
  now: number,
): Promise<void> {
  // 1. SessionHub active/recent sessions & projects
  if (hub) {
    try {
      const { sessions } = hub.listSessions({ limit: 50, includeArchived: false });
      for (const session of sessions) {
        if (session.cwd) {
          addCandidate(session.cwd, 6, session.updatedAt ?? now, "hub_session");
        }
      }
    } catch {
      // Ignore hub errors.
    }
    if (hub.listProjects) {
      try {
        const projects = await hub.listProjects(30);
        for (const project of projects) {
          if (project.cwd) {
            addCandidate(project.cwd, Math.min(20, 4 + project.sessionCount * 2), project.lastActiveAt || now, "hub_project");
          }
        }
      } catch {
        // Ignore hub errors.
      }
    }
  }

  await yieldEventLoop();

  // 2. ~/.claude/projects/ folder names ONLY (NEVER read conversation bodies!)
  const claudeProjectsDir = join(userHome, ".claude", "projects");
  try {
    const entries = await readdir(claudeProjectsDir, { withFileTypes: true });
    const dirs = entries.filter((e) => e.isDirectory()).slice(0, 40);
    for (const dir of dirs) {
      const fullEntryPath = join(claudeProjectsDir, dir.name);
      let mtimeMs = now - 7 * 86_400_000;
      try {
        const info = await stat(fullEntryPath);
        mtimeMs = info.mtimeMs;
      } catch {
        // Ignore stat error.
      }
      const decoded = await decodeClaudeProjectDirName(dir.name);
      if (decoded) {
        addCandidate(decoded, 5, mtimeMs, "claude_projects");
      }
    }
  } catch {
    // Missing ~/.claude/projects is normal.
  }

  await yieldEventLoop();

  // 3. ~/.codex/sessions/ recent `cwd` metadata ONLY (first header line, NO conversation bodies!)
  const codexSessionsDir = join(userHome, ".codex", "sessions");
  try {
    const files: Array<{ path: string; mtimeMs: number }> = [];
    const walkCodex = async (dir: string, depth: number) => {
      if (depth > 3 || files.length >= 120) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walkCodex(full, depth + 1);
        } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          try {
            const info = await stat(full);
            files.push({ path: full, mtimeMs: info.mtimeMs });
          } catch {
            // Skip unreadable file.
          }
        }
      }
    };
    await walkCodex(codexSessionsDir, 0);
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const file of files.slice(0, MAX_CODEX_SESSION_FILES)) {
      const head = await readTextSafe(file.path, CODEX_HEADER_BYTES);
      if (!head) continue;
      const firstLine = head.split(/\r?\n/, 1)[0]?.trim();
      if (!firstLine) continue;
      try {
        const parsed = JSON.parse(firstLine) as {
          type?: string;
          cwd?: unknown;
          payload?: { cwd?: unknown };
        };
        const cwd =
          typeof parsed.payload?.cwd === "string"
            ? parsed.payload.cwd
            : typeof parsed.cwd === "string"
              ? parsed.cwd
              : undefined;
        if (cwd) {
          addCandidate(cwd, 5, file.mtimeMs, "codex_sessions");
        }
      } catch {
        // Skip malformed header.
      }
    }
  } catch {
    // Missing ~/.codex/sessions is normal.
  }
}

function parseFileUriToPath(uri: unknown): string | undefined {
  if (typeof uri !== "string" || !uri.startsWith("file://")) return undefined;
  try {
    return fileURLToPath(uri);
  } catch {
    return undefined;
  }
}

async function collectIdeWorkspaceDirs(
  userHome: string,
  addCandidate: (dirPath: string, weight: number, lastActiveAt: number, source: string) => void,
  now: number,
): Promise<void> {
  const ideConfigs = [
    { name: "cursor", file: join(userHome, "Library", "Application Support", "Cursor", "User", "globalStorage", "storage.json") },
    { name: "vscode", file: join(userHome, "Library", "Application Support", "Code", "User", "globalStorage", "storage.json") },
  ];

  for (const ide of ideConfigs) {
    const raw = await readTextSafe(ide.file, 512_000);
    if (!raw) continue;
    let mtimeMs = now - 3 * 86_400_000;
    try {
      mtimeMs = (await stat(ide.file)).mtimeMs;
    } catch {
      // Ignore stat error.
    }
    try {
      const data = JSON.parse(raw) as Record<string, unknown>;
      const uris = new Set<string>();

      const opened = data.openedPathsList as
        | { entries?: Array<{ folderUri?: unknown; workspace?: { configPath?: unknown } }>; workspaces3?: unknown[] }
        | undefined;
      if (Array.isArray(opened?.entries)) {
        for (const entry of opened.entries.slice(0, 40)) {
          if (typeof entry?.folderUri === "string") uris.add(entry.folderUri);
          if (typeof entry?.workspace?.configPath === "string") uris.add(entry.workspace.configPath);
        }
      }
      if (Array.isArray(opened?.workspaces3)) {
        for (const item of opened.workspaces3.slice(0, 40)) {
          if (typeof item === "string") uris.add(item);
        }
      }

      const profiles = data.profileAssociations as { workspaces?: Record<string, unknown> } | undefined;
      if (profiles?.workspaces && typeof profiles.workspaces === "object") {
        for (const uri of Object.keys(profiles.workspaces).slice(0, 40)) {
          uris.add(uri);
        }
      }

      const backup = data.backupWorkspaces as { folders?: Array<{ folderUri?: unknown }> } | undefined;
      if (Array.isArray(backup?.folders)) {
        for (const f of backup.folders.slice(0, 20)) {
          if (typeof f?.folderUri === "string") uris.add(f.folderUri);
        }
      }

      for (const uri of uris) {
        const fsPath = parseFileUriToPath(uri);
        if (!fsPath) continue;
        const target = fsPath.endsWith(".code-workspace") ? dirname(fsPath) : fsPath;
        if (await isDirectory(target)) {
          addCandidate(target, 4, mtimeMs, ide.name);
        }
      }
    } catch {
      // Ignore malformed IDE storage JSON.
    }
  }

  // Xcode recent projects (best-effort via plutil, silently skipped if missing or non-macOS)
  const xcodePlist = join(userHome, "Library", "Preferences", "com.apple.dt.Xcode.plist");
  const xcodeJson = await readPlistAsJson(xcodePlist);
  if (xcodeJson && typeof xcodeJson === "object") {
    const rec = xcodeJson as Record<string, unknown>;
    const recentPaths = new Set<string>();
    const scanXcodeStrings = (val: unknown, depth: number) => {
      if (depth > 3 || recentPaths.size >= 20) return;
      if (typeof val === "string") {
        if (val.startsWith("file://")) {
          const p = parseFileUriToPath(val);
          if (p) recentPaths.add(p);
        } else if (val.startsWith("/") && /\.(?:xcodeproj|xcworkspace)$/.test(val)) {
          recentPaths.add(val);
        }
      } else if (Array.isArray(val)) {
        for (const item of val.slice(0, 30)) scanXcodeStrings(item, depth + 1);
      } else if (val && typeof val === "object") {
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          if (/recent|workspace|project|document/i.test(k)) {
            scanXcodeStrings(v, depth + 1);
          }
        }
      }
    };
    scanXcodeStrings(rec, 0);
    for (const p of recentPaths) {
      const dir = /\.(?:xcodeproj|xcworkspace)$/.test(p) ? dirname(p) : p;
      if (await isDirectory(dir)) {
        addCandidate(dir, 4, now - 2 * 86_400_000, "xcode");
      }
    }
  }
}

async function inspectRepoMetadata(repoPath: string, now: number): Promise<RecordVerifiedFactInput[]> {
  const results: RecordVerifiedFactInput[] = [];
  const folderName = basename(repoPath);

  // 1. package.json
  let pkgName: string | undefined;
  let pkgDescription: string | undefined;
  let pkgHomepage: string | undefined;
  const pkgRaw = await readTextSafe(join(repoPath, "package.json"), 32_000);
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as { name?: unknown; description?: unknown; homepage?: unknown };
      if (typeof pkg.name === "string" && pkg.name.trim()) pkgName = pkg.name.trim();
      if (typeof pkg.description === "string" && pkg.description.trim()) pkgDescription = pkg.description.trim();
      if (typeof pkg.homepage === "string" && pkg.homepage.trim()) pkgHomepage = pkg.homepage.trim();
    } catch {
      // Ignore invalid package.json.
    }
  }

  // 2. .git/config (supports both normal repos and worktrees where `.git` is a `gitdir:` pointer file)
  let gitRemoteUrl: string | undefined;
  const dotGitPath = join(repoPath, ".git");
  let gitConfigPath = join(dotGitPath, "config");
  try {
    const gitStat = await stat(dotGitPath);
    if (gitStat.isFile()) {
      const ptr = await readTextSafe(dotGitPath, 1024);
      const match = ptr?.match(/^gitdir:\s*(.+)$/im);
      if (match?.[1]) {
        const resolvedGitDir = resolve(repoPath, match[1].trim());
        const commonDirRaw = await readTextSafe(join(resolvedGitDir, "commondir"), 512);
        gitConfigPath = commonDirRaw
          ? join(resolve(resolvedGitDir, commonDirRaw.trim()), "config")
          : join(resolvedGitDir, "config");
      }
    }
  } catch {
    // Not a git repo or unreadable .git.
  }
  const gitConfigRaw = await readTextSafe(gitConfigPath, 16_000);
  if (gitConfigRaw) {
    gitRemoteUrl = parseOriginRemoteFromGitConfig(gitConfigRaw);
  }

  // 3. First 20 sanitized lines of README.md / README_CN.md / AGENTS.md / CLAUDE.md
  const docFiles = ["README.md", "README_CN.md", "AGENTS.md", "CLAUDE.md"];
  const collectedLines: string[] = [];
  for (const docName of docFiles) {
    const docRaw = await readTextSafe(join(repoPath, docName), 16_000);
    if (!docRaw) continue;
    const firstLines = docRaw.split(/\r?\n/).slice(0, MAX_DOC_LINES);
    for (const line of firstLines) {
      collectedLines.push(scrubSensitiveText(line));
    }
  }

  const extracted = extractProductNamesAndUrls(
    collectedLines,
    folderName,
    pkgName,
    pkgDescription,
    pkgHomepage,
    gitRemoteUrl,
  );

  const projectAliases = [...extracted.aliases];
  for (const url of extracted.officialUrls) {
    try {
      projectAliases.push(new URL(url).hostname.replace(/^www\./i, ""));
    } catch {
      // Ignore URL parse error.
    }
  }
  if (gitRemoteUrl) {
    const repoSlug = gitRemoteUrl.split("/").slice(-1)[0];
    if (repoSlug) projectAliases.push(repoSlug);
  }

  const projectEntry: RecordVerifiedFactInput = {
    kind: "project",
    title: extracted.title,
    value: repoPath,
    aliases: projectAliases,
    source: "scan",
    confidence: 0.85,
    now,
  };
  if (!isSensitiveEntry(projectEntry)) {
    results.push(projectEntry);
  }

  // Link official domains directly to the project's Chinese/English names!
  for (const officialUrl of extracted.officialUrls) {
    let hostAlias: string;
    try {
      hostAlias = new URL(officialUrl).hostname.replace(/^www\./i, "");
    } catch {
      hostAlias = "";
    }
    const urlEntry: RecordVerifiedFactInput = {
      kind: "url",
      title: `${extracted.title} 官网`,
      value: officialUrl,
      aliases: [extracted.title, folderName, ...extracted.aliases, ...(hostAlias ? [hostAlias] : [])],
      source: "scan",
      confidence: 0.82,
      now,
    };
    if (!isSensitiveEntry(urlEntry)) {
      results.push(urlEntry);
    }
  }

  return results;
}

async function detectDefaultBrowser(userHome: string, override?: string): Promise<string | undefined> {
  if (override !== undefined) return override.trim() || undefined;
  const plistPath = join(
    userHome,
    "Library",
    "Preferences",
    "com.apple.LaunchServices",
    "com.apple.launchservices.secure.plist",
  );
  const parsed = await readPlistAsJson(plistPath);
  if (!parsed || typeof parsed !== "object") return undefined;
  const handlers = (parsed as { LSHandlers?: unknown }).LSHandlers;
  if (!Array.isArray(handlers)) return undefined;
  for (const item of handlers) {
    if (!item || typeof item !== "object") continue;
    const h = item as { LSHandlerURLScheme?: unknown; LSHandlerRoleAll?: unknown };
    if (h.LSHandlerURLScheme === "https" && typeof h.LSHandlerRoleAll === "string") {
      const bundle = h.LSHandlerRoleAll.toLowerCase();
      return BROWSER_BUNDLE_NAMES[bundle] ?? h.LSHandlerRoleAll;
    }
  }
  return undefined;
}

async function collectApps(appDirs: string[], now: number): Promise<RecordVerifiedFactInput[]> {
  const discovered = new Map<string, { name: string; aliases: string[]; priority: number; mtimeMs: number }>();

  for (const dir of appDirs) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.endsWith(".app")) continue;
      const appName = entry.name.slice(0, -4).trim();
      if (!appName) continue;
      if (isSensitiveEntry({ kind: "app", title: appName, value: appName })) continue;
      const key = appName.toLowerCase();
      const known = KNOWN_APP_ALIASES[key];
      let mtimeMs = 0;
      try {
        mtimeMs = (await stat(join(dir, entry.name))).mtimeMs;
      } catch {
        // Ignore stat error.
      }
      const existing = discovered.get(key);
      if (!existing || (known?.priority ?? 0) > existing.priority) {
        discovered.set(key, {
          name: appName,
          aliases: known?.aliases ?? [],
          priority: known?.priority ?? 1,
          mtimeMs,
        });
      }
    }
  }

  const ranked = [...discovered.values()]
    .sort((a, b) => b.priority - a.priority || b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_APPS);

  return ranked.map((app) => ({
    kind: "app" as const,
    title: app.name,
    value: app.name,
    aliases: app.aliases,
    source: "scan" as const,
    confidence: app.priority >= 6 ? 0.82 : 0.65,
    now,
  }));
}

async function collectBookmarks(userHome: string, now: number): Promise<RecordVerifiedFactInput[]> {
  const byUrl = new Map<string, RecordVerifiedFactInput>();

  const addBookmark = (rawTitle: unknown, rawUrl: unknown) => {
    if (byUrl.size >= MAX_BOOKMARKS) return;
    if (typeof rawUrl !== "string") return;
    const cleanUrl = sanitizeUrl(rawUrl);
    if (!cleanUrl) return;
    let host: string;
    try {
      host = new URL(cleanUrl).hostname.toLowerCase();
    } catch {
      return;
    }
    if (!host || NON_OFFICIAL_HOSTS.has(host) || /^(?:10|127|192\.168)\./.test(host)) return;

    const scrubbedTitle = typeof rawTitle === "string" ? scrubSensitiveText(rawTitle).replace(/\s+/g, " ").trim() : "";
    const title = (scrubbedTitle && !scrubbedTitle.includes("[REDACTED") ? scrubbedTitle : host.replace(/^www\./i, "")).slice(0, 72);
    const candidate: RecordVerifiedFactInput = {
      kind: "url",
      title,
      value: cleanUrl,
      aliases: [host.replace(/^www\./i, "")],
      source: "scan",
      confidence: 0.72,
      fromBookmark: true,
      now,
    };
    if (isSensitiveEntry(candidate)) return;
    const key = cleanUrl.toLowerCase();
    if (!byUrl.has(key)) byUrl.set(key, candidate);
  };

  // 1. Chrome & Arc Chromium JSON Bookmarks
  const chromiumFiles = [
    join(userHome, "Library", "Application Support", "Google", "Chrome", "Default", "Bookmarks"),
    join(userHome, "Library", "Application Support", "Google", "Chrome", "Profile 1", "Bookmarks"),
    join(userHome, "Library", "Application Support", "Google", "Chrome", "Profile 2", "Bookmarks"),
    join(userHome, "Library", "Application Support", "Arc", "User Data", "Default", "Bookmarks"),
    join(userHome, "Library", "Application Support", "Arc", "User Data", "Profile 1", "Bookmarks"),
  ];

  const walkChromiumNode = (node: unknown, depth: number) => {
    if (depth > 8 || byUrl.size >= MAX_BOOKMARKS || !node || typeof node !== "object") return;
    const n = node as { type?: unknown; name?: unknown; url?: unknown; children?: unknown[] };
    if (n.type === "url") {
      addBookmark(n.name, n.url);
    } else if (Array.isArray(n.children)) {
      for (const child of n.children) {
        if (byUrl.size >= MAX_BOOKMARKS) break;
        walkChromiumNode(child, depth + 1);
      }
    }
  };

  for (const file of chromiumFiles) {
    if (byUrl.size >= MAX_BOOKMARKS) break;
    const raw = await readTextSafe(file, 2 * 1024 * 1024);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { roots?: Record<string, unknown> };
      if (parsed.roots && typeof parsed.roots === "object") {
        for (const root of Object.values(parsed.roots)) {
          walkChromiumNode(root, 0);
        }
      }
    } catch {
      // Skip unreadable bookmark file.
    }
    await yieldEventLoop();
  }

  // 2. Safari Bookmarks.plist (best-effort via plutil, silently skipped if TCC denies access)
  if (byUrl.size < MAX_BOOKMARKS) {
    const safariPlist = join(userHome, "Library", "Safari", "Bookmarks.plist");
    const parsedSafari = await readPlistAsJson(safariPlist);
    const walkSafariNode = (node: unknown, depth: number) => {
      if (depth > 8 || byUrl.size >= MAX_BOOKMARKS || !node || typeof node !== "object") return;
      const n = node as {
        WebBookmarkType?: unknown;
        URLString?: unknown;
        URIDictionary?: { title?: unknown };
        Children?: unknown[];
      };
      if (n.WebBookmarkType === "WebBookmarkTypeLeaf") {
        addBookmark(n.URIDictionary?.title, n.URLString);
      } else if (Array.isArray(n.Children)) {
        for (const child of n.Children) {
          if (byUrl.size >= MAX_BOOKMARKS) break;
          walkSafariNode(child, depth + 1);
        }
      }
    };
    if (parsedSafari) walkSafariNode(parsedSafari, 0);
  }

  return [...byUrl.values()];
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx];
      if (item === undefined) break;
      results[idx] = await fn(item);
      await yieldEventLoop();
    }
  });
  await Promise.all(workers);
  return results;
}

// ── Main Opt-In Startup Scanner ─────────────────────────────────────────

export async function runDiveStartupScan(options: DiveStartupScanOptions): Promise<DiveStartupScanResult> {
  const now = options.now?.() ?? Date.now();
  const includeBookmarks = Boolean(options.includeBookmarks);
  const userHome = options.userHome ?? homedir();
  const maxRepos = Math.max(1, Math.min(24, options.maxRepos ?? DEFAULT_MAX_REPOS));
  const appDirs = options.appDirs ?? ["/Applications", join(userHome, "Applications")];

  const candidateMap = new Map<string, CandidateRepoScore>();
  const addCandidate = (rawPath: string, weight: number, lastActiveAt: number, source: string) => {
    const cleaned = resolve(rawPath);
    if (isIgnoredProjectDir(cleaned)) return;
    const existing = candidateMap.get(cleaned);
    if (existing) {
      existing.score += weight;
      existing.lastActiveAt = Math.max(existing.lastActiveAt, lastActiveAt);
      existing.sources.add(source);
    } else {
      candidateMap.set(cleaned, {
        path: cleaned,
        score: weight,
        lastActiveAt,
        sources: new Set([source]),
      });
    }
  };

  if (options.extraRepoDirs) {
    for (const dir of options.extraRepoDirs) {
      if (await isDirectory(dir)) {
        addCandidate(dir, 5, now, "extra");
      }
    }
  }

  // Run independent local collectors asynchronously without blocking the event loop.
  await Promise.all([
    collectSessionAndAgentDirs(userHome, options.hub, addCandidate, now),
    collectIdeWorkspaceDirs(userHome, addCandidate, now),
  ]);

  // Collapse sub-directories into their git root when applicable.
  const gitRepoMap = new Map<string, CandidateRepoScore>();
  for (const item of candidateMap.values()) {
    if (!(await isDirectory(item.path))) continue;
    const root = (await findGitRoot(item.path, userHome)) ?? item.path;
    if (isIgnoredProjectDir(root)) continue;
    const ageDays = Math.max(0, (now - item.lastActiveAt) / 86_400_000);
    const recencyBoost = Math.max(0, 6 - ageDays * 0.2);
    const totalScore = item.score + recencyBoost + item.sources.size * 2;
    const existing = gitRepoMap.get(root);
    if (existing) {
      existing.score += totalScore;
      existing.lastActiveAt = Math.max(existing.lastActiveAt, item.lastActiveAt);
      for (const s of item.sources) existing.sources.add(s);
    } else {
      gitRepoMap.set(root, {
        path: root,
        score: totalScore,
        lastActiveAt: item.lastActiveAt,
        sources: new Set(item.sources),
      });
    }
  }

  const topRepos = [...gitRepoMap.values()]
    .sort((a, b) => b.score - a.score || b.lastActiveAt - a.lastActiveAt)
    .slice(0, maxRepos);

  // Inspect repos, default browser, apps, and (strictly opt-in) bookmarks in parallel.
  const [repoEntriesLists, defaultBrowser, appEntries, bookmarkEntries] = await Promise.all([
    mapWithConcurrency(topRepos, REPO_SCAN_CONCURRENCY, (repo) => inspectRepoMetadata(repo.path, now)),
    detectDefaultBrowser(userHome, options.defaultBrowser),
    collectApps(appDirs, now),
    includeBookmarks ? collectBookmarks(userHome, now) : Promise.resolve([] as RecordVerifiedFactInput[]),
  ]);

  const scannedEntries: RecordVerifiedFactInput[] = [];
  let scannedProjects = 0;
  let scannedUrls = 0;

  for (const list of repoEntriesLists) {
    for (const item of list) {
      scannedEntries.push(item);
      if (item.kind === "project") scannedProjects += 1;
      else if (item.kind === "url") scannedUrls += 1;
    }
  }

  if (defaultBrowser && !isSensitiveEntry({ kind: "preference", title: "默认浏览器", value: defaultBrowser })) {
    scannedEntries.push({
      kind: "preference",
      title: "默认浏览器",
      value: defaultBrowser,
      aliases: ["default browser", "browser", "浏览器", defaultBrowser],
      source: "scan",
      confidence: 0.9,
      now,
    });
  }

  for (const app of appEntries) {
    scannedEntries.push(app);
  }
  for (const bm of bookmarkEntries) {
    scannedEntries.push(bm);
  }

  // Optional lightweight LLM distillation over scrubbed raw summary
  if (options.llmDistill && scannedEntries.length > 0) {
    const rawSummaryLines = [
      `Projects (${scannedProjects}):`,
      ...scannedEntries
        .filter((e) => e.kind === "project")
        .slice(0, 12)
        .map((e) => `- ${e.title} (${(e.aliases ?? []).slice(0, 3).join(", ")}) -> ${e.value}`),
      `URLs (${scannedUrls + bookmarkEntries.length}):`,
      ...scannedEntries
        .filter((e) => e.kind === "url")
        .slice(0, 20)
        .map((e) => `- ${e.title}: ${e.value}`),
      `Apps (${appEntries.length}): ${appEntries.slice(0, 15).map((a) => a.title).join(", ")}`,
      ...(defaultBrowser ? [`Default browser: ${defaultBrowser}`] : []),
    ];
    const scrubbedSummary = scrubSensitiveText(rawSummaryLines.join("\n"));
    try {
      const distilled = await options.llmDistill(scrubbedSummary);
      if (distilled) {
        for (const fact of parseStructuredLlmFacts(distilled, "scan")) {
          scannedEntries.push({ ...fact, now });
        }
      }
    } catch {
      // Never fail startup scan if optional LLM distill fails.
    }
  }

  const store = options.store ?? new LiveMemoryStore({ home: options.home, hub: options.hub, now: options.now });
  const { added } = store.mergeScannedEntries(scannedEntries, now);
  store.consolidate(now);

  const summary: LiveMemoryScanSummary = {
    projects: scannedProjects,
    apps: appEntries.length,
    urls: scannedUrls,
    bookmarks: includeBookmarks ? bookmarkEntries.length : 0,
  };

  const finalSnapshot = store.applyScanCompletion(summary, includeBookmarks, now);

  return {
    summary,
    entriesAdded: added,
    entriesTotal: finalSnapshot.counts.total,
    markdown: finalSnapshot.markdown,
    state: finalSnapshot.state,
  };
}
