import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import {
  modelQuotaGroupSchema,
  RpcError,
  type AgentAuth,
  type BackgroundTask,
  type ContentBlock,
  type GoalChange,
  type MethodResult,
  type ModelQuotaGroup,
  type ModelQuotaWindow,
  type Question,
  type QuestionAnswer,
  type SessionConfigOption,
  type SessionGoal,
  type SessionUpdate,
  type SubagentInfo,
  type ToolCallContent,
  type ToolDetail,
  type ToolKind,
  type TurnMode,
} from "@linkshell/wire";
import { QUESTION_OPTIONS } from "../../questions.js";
import type { DriverBehavior } from "../behavior.js";
import { inlineImage, MAX_INLINE_IMAGE } from "../images.js";
import { DiscoveryWatcher, type DiscoveryWatch } from "../../discovery-watch.js";
import type { AttachContext, DiscoveredSession, ForkOptions, HistoryItem, NativeSessionAvailability, SideOutput, SideRequest } from "../types.js";
import { antigravityInteraction } from "./antigravity-questions.js";
import type { AcpQuestionMapper } from "./questions.js";
import { nestUnder } from "../nesting.js";
import { AgySideRunner, resolveAgyBinary } from "./agy-side.js";
import { conversationApp, isDirectory, ListedSessions, readArchivedConversations, summaryTime } from "./antigravity/storage.js";
import { readAntigravitySwarm } from "./antigravity/swarm.js";
import { AcpDriver, type AcpAgentSpec } from "./driver.js";
import {
  isPrivateBoundaryError,
  parseWithBoundary,
  PrivateBoundaryError,
  PrivateCircuitBreaker,
  readBoundedResponseText,
  verifySqliteTableColumns,
} from "../private-boundary.js";
import { isExecutable } from "../binary-fingerprint.js";

const execFileAsync = promisify(execFile);

const ANTIGRAVITY_DESKTOP_INTEGRATION = "antigravity-desktop";
const DESKTOP_MODELS_STATE_KEY = "desktop-models-v1";
/** Hard response cap for local Antigravity LanguageServer ConnectRPC JSON payloads. */
export const MAX_ANTIGRAVITY_HTTP_BYTES = 16 * 1024 * 1024;
const MAX_ANTIGRAVITY_ERROR_BYTES = 64 * 1024;

const persistedDesktopModelsSchema = z.object({
  at: z.number().int().positive(),
  models: z.array(
    z.object({
      value: z.string().min(1),
      name: z.string().min(1),
      description: z.string().optional(),
      badge: z.string().optional(),
    }),
  ),
  quotas: z.array(modelQuotaGroupSchema).optional(),
  quotasAt: z.number().int().positive().optional(),
  defaultModel: z.string().optional(),
  contextWindows: z.record(z.string(), z.number().int().positive()).optional(),
});

const CONVERSATION_SUMMARIES_COLUMNS = [
  "conversation_id",
  "title",
  "last_modified_time",
  "workspace_uris",
  "status",
  "parent_conversation_id",
  "killed",
] as const;

const hubDescriptorSchema = z.looseObject({
  httpPort: z.coerce.number().int().min(1).max(65535),
  pid: z.number().int().positive(),
  csrfToken: z.string().trim().min(1),
  lsVersion: z.string().nullish(),
});

const lsResponseObjectSchema = z.record(z.string(), z.unknown());

const LS_RESPONSE_SCHEMAS: Record<string, z.ZodType<Record<string, unknown>>> = {
  GetAllCascadeTrajectories: z.looseObject({
    trajectorySummaries: z.record(z.string(), z.unknown()).nullish(),
  }),
  GetCascadeTrajectorySteps: z.looseObject({
    steps: z.array(z.looseObject({})).nullish(),
  }),
  StartCascade: z.looseObject({
    cascadeId: z.string().nullish(),
  }),
  ForkConversation: z.looseObject({
    newCascadeId: z.string().nullish(),
  }),
  GetUserStatus: z.looseObject({
    userStatus: z.looseObject({}).nullish(),
  }),
  GetCascadeModelConfigData: z.looseObject({
    clientModelConfigs: z.array(z.looseObject({})).nullish(),
    defaultOverrideModelConfig: z.looseObject({}).nullish(),
  }),
};

const conversationSummaryRowSchema = z.looseObject({
  conversation_id: z.string(),
  title: z.string().nullable().optional(),
  last_modified_time: z.union([z.string(), z.number()]).nullable().optional(),
  workspace_uris: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  parent_conversation_id: z.string().nullable().optional(),
  killed: z.union([z.number(), z.boolean()]).nullable().optional(),
  agent_name: z.string().nullable().optional(),
  nesting_depth: z.union([z.number(), z.string()]).nullable().optional(),
  source: z.string().nullable().optional(),
  app_data_dir: z.string().nullable().optional(),
});

let antigravityBoundaryLog: ((message: string) => void) | undefined;

/** Circuit breaker isolating undocumented Antigravity desktop IPC/SQLite drift from ACP operation. */
export const antigravityDesktopBreaker = new PrivateCircuitBreaker({
  name: ANTIGRAVITY_DESKTOP_INTEGRATION,
  failureThreshold: 3,
  cooldownMs: 60_000,
  onDegrade: (event) => {
    antigravityBoundaryLog?.(
      `[${event.integration}] degraded to ACP-only mode for ${Math.round(event.cooldownMs / 1000)}s after ${event.failures} boundary failures (${event.code ?? "error"}): ${event.reason}`,
    );
  },
  onRecover: (name) => {
    antigravityBoundaryLog?.(`[${name}] desktop integration recovered`);
  },
});

export function resetAntigravityDesktopBoundary(): void {
  antigravityDesktopBreaker.reset();
  lsCache = undefined;
}

/**
 * Official Google Antigravity ACP distribution metadata (from the ACP Registry:
 * `antigravity-acp/agent.json`).
 */
export const ANTIGRAVITY_ACP_VERSION = "1.4.0";

export interface AntigravityReleaseTarget {
  archiveUrl: string;
  binaryName: string;
  args: string[];
  sha256: string;
}

export const ANTIGRAVITY_ACP_TARGETS: Record<string, AntigravityReleaseTarget> = {
  "darwin-arm64": {
    archiveUrl: "https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.0-macos-aarch64.zip",
    binaryName: "agy_acp_server.par",
    args: [],
    sha256: "e02a46db4de4fbcc601a666b385fb1956cc67247221303f8a3e1345721dc2ac2",
  },
  "darwin-x64": {
    archiveUrl: "https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.0-macos-x86_64.zip",
    binaryName: "agy_acp_server.par",
    args: [],
    sha256: "3d841c240014380c0d45184145020ed86c17213e5d7019801d2777a22731969a",
  },
  "linux-x64": {
    archiveUrl: "https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.4.0-linux-x86_64.zip",
    binaryName: "agy_acp_server.par",
    args: ["--uid="],
    sha256: "b64e34ab83b848b7cf75552135a4b606196b45bc0a3f97409964f4b18040e523",
  },
  "linux-arm64": {
    archiveUrl: "https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.4.0-linux-aarch64.zip",
    binaryName: "agy_acp_server.par",
    args: ["--uid="],
    sha256: "004bd8f9c88e061923479a50203a1545be398eb4b9a9c8ed181f29a8f1ca45b0",
  },
  "win32-x64": {
    archiveUrl: "https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.4.0-windows-x86_64.zip",
    binaryName: "agy_acp_server.exe",
    args: [],
    sha256: "d62bc2a1ca587849ecce838574523886729be3fb12867d22a666f149401325de",
  },
  // win32-arm64 automated download is intentionally omitted until its authentic upstream
  // SHA-256 archive checksum is verified (never reuse the win32-x64 hash).
};

export interface ResolvedAntigravityLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  version: string;
}

export interface ResolvedAntigravityDesktop {
  dataDir: string;
  appPath?: string;
  languageServerPath?: string;
  logPath?: string;
  version: string;
}

function findOnPath(names: string[], env: NodeJS.ProcessEnv): string | undefined {
  const pathVar = env.PATH ?? process.env.PATH ?? "";
  for (const name of names) {
    if (isAbsolute(name) && isExecutable(name)) return name;
    for (const dir of pathVar.split(delimiter)) {
      if (!dir) continue;
      const candidate = join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

function findInManagedToolRoots(roots: string[], binaryName: string): { path: string; version: string } | undefined {
  const targetKey = `${process.platform}-${process.arch}`;
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const direct = join(root, binaryName);
    if (isExecutable(direct)) return { path: direct, version: ANTIGRAVITY_ACP_VERSION };
    try {
      const versions = readdirSync(root).sort().reverse();
      for (const version of versions) {
        const archCandidate = join(root, version, targetKey, binaryName);
        if (isExecutable(archCandidate)) return { path: archCandidate, version };
        const flatCandidate = join(root, version, binaryName);
        if (isExecutable(flatCandidate)) return { path: flatCandidate, version };
      }
    } catch {
      // ignore unreadable directories
    }
  }
  return undefined;
}

/**
 * Resolves the Antigravity ACP server binary, sibling localharness binary,
 * required environment variables (`AGY_ACP_FORCE_FILE_STORAGE=1`, `PYTHONUNBUFFERED=1`),
 * and platform-specific arguments (`--uid=` on Linux for `.par`).
 */
export function resolveAntigravityLaunch(env: NodeJS.ProcessEnv = process.env): ResolvedAntigravityLaunch | undefined {
  const binaryName = process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par";
  const harnessName = process.platform === "win32" ? "localharness_external.exe" : "localharness_external";

  const explicitPath = env.LINKSHELL_ANTIGRAVITY_ACP_PATH?.trim();
  let binaryPath: string | undefined;
  let version = ANTIGRAVITY_ACP_VERSION;

  if (explicitPath && isExecutable(explicitPath)) {
    binaryPath = explicitPath;
  } else {
    const home = env.HOME || homedir();
    const linkshellHome = env.LINKSHELL_HOME || join(home, ".linkshell");
    const toolRoots = [join(linkshellHome, "tools", "antigravity-acp")];
    const managed = findInManagedToolRoots(toolRoots, binaryName);
    if (managed) {
      binaryPath = managed.path;
      version = managed.version;
    } else {
      binaryPath = findOnPath(
        process.platform === "win32"
          ? ["agy-acp.exe", "agy_acp_server.exe", "agy-acp", "agy_acp_server.par"]
          : ["agy-acp", "agy_acp_server", "agy_acp_server.par"],
        env,
      );
    }
  }

  if (!binaryPath) return undefined;

  const dir = dirname(binaryPath);
  const siblingHarness = join(dir, harnessName);
  const harnessPath = env.ANTIGRAVITY_HARNESS_PATH?.trim() || (isExecutable(siblingHarness) ? siblingHarness : undefined);

  const dedicatedTmp = join(tmpdir(), "linkshell-antigravity-tmp");
  try {
    mkdirSync(dedicatedTmp, { recursive: true });
  } catch {
    // fallback to system tmpdir if creation fails
  }

  const isPar = basename(binaryPath).endsWith(".par");
  const args = process.platform === "linux" && isPar ? ["--uid="] : [];

  const launchEnv: Record<string, string> = {
    AGY_ACP_FORCE_FILE_STORAGE: env.AGY_ACP_FORCE_FILE_STORAGE ?? "1",
    PYTHONUNBUFFERED: env.PYTHONUNBUFFERED ?? "1",
    TMPDIR: dedicatedTmp,
    TMP: dedicatedTmp,
    TEMP: dedicatedTmp,
    ...(harnessPath ? { ANTIGRAVITY_HARNESS_PATH: harnessPath } : {}),
  };

  return {
    command: binaryPath,
    args,
    env: launchEnv,
    version,
  };
}

function readHead(filePath: string, bytes: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readTail(filePath: string, bytes: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return "";
    const start = Math.max(0, size - bytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

interface ValidatedHubDescriptor {
  httpPort: number;
  pid: number;
  csrfToken: string;
  lsVersion?: string;
  mtimeMs: number;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM (common on Windows when Antigravity runs elevated or with a restricted DACL, and on
    // Unix across privilege boundaries) proves the PID is alive; only ESRCH means it exited.
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

export function readHubDescriptor(filePath: string, expectedPort?: number): ValidatedHubDescriptor | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > 4096 || (process.getuid && (file.uid !== process.getuid() || (file.mode & 0o022) !== 0))) {
      return undefined;
    }
    const raw: unknown = JSON.parse(readFileSync(fd, "utf8"));
    const hub = parseWithBoundary(hubDescriptorSchema, raw, ANTIGRAVITY_DESKTOP_INTEGRATION, "hub descriptor");
    if (expectedPort !== undefined && hub.httpPort !== expectedPort) return undefined;
    if (!isProcessAlive(hub.pid)) return undefined; // A descriptor can outlive its desktop.
    return {
      httpPort: hub.httpPort,
      pid: hub.pid,
      csrfToken: hub.csrfToken,
      ...(hub.lsVersion?.trim() ? { lsVersion: hub.lsVersion.trim() } : {}),
      mtimeMs: file.mtimeMs,
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function listLiveHubDescriptors(dataDir: string): ValidatedHubDescriptor[] {
  const daemonDir = join(dataDir, "daemon");
  if (!existsSync(daemonDir)) return [];
  const descriptors: ValidatedHubDescriptor[] = [];
  try {
    for (const entry of readdirSync(daemonDir)) {
      const match = /^hub_(\d+)\.json$/.exec(entry);
      if (!match) continue;
      const descriptor = readHubDescriptor(join(daemonDir, entry), Number(match[1]));
      if (descriptor) descriptors.push(descriptor);
    }
  } catch {
    return [];
  }
  descriptors.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return descriptors;
}

function findLatestLogInDirs(roots: string[]): string | undefined {
  let best: { path: string; mtimeMs: number } | undefined;
  const consider = (candidate: string) => {
    try {
      const st = statSync(candidate);
      if (!st.isFile()) return;
      if (!best || st.mtimeMs > best.mtimeMs) best = { path: candidate, mtimeMs: st.mtimeMs };
    } catch {
      // ignore missing/unreadable file
    }
  };
  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    consider(join(root, "language_server.log"));
    try {
      // Electron/VSCode-style apps on Windows can also place logs inside timestamped subdirectories.
      const subdirs = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
        .reverse()
        .slice(0, 6);
      for (const sub of subdirs) {
        consider(join(root, sub, "language_server.log"));
      }
    } catch {
      // ignore unreadable log directory
    }
  }
  return best?.path;
}

// Watchers, discovery and every RPC resolve the desktop; the answer only changes when the app is installed or moved.
const DESKTOP_CACHE_MS = 5000;
let desktopCache: { key: string; at: number; value: ResolvedAntigravityDesktop } | undefined;

/**
 * Resolves an installed Antigravity Desktop app (macOS, Windows, or Linux)
 * and its conversation store (`~/.gemini/antigravity`).
 */
function resolveAntigravityDesktop(env: NodeJS.ProcessEnv = process.env): ResolvedAntigravityDesktop | undefined {
  if (env.PATH === "" && !env.ANTIGRAVITY_APP_DATA_DIR) return undefined;
  const key = [
    process.platform,
    env.HOME ?? "",
    env.USERPROFILE ?? "",
    env.APPDATA ?? "",
    env.LOCALAPPDATA ?? "",
    env.XDG_CONFIG_HOME ?? "",
    env.ANTIGRAVITY_APP_DATA_DIR ?? "",
    env.ANTIGRAVITY_LOG_PATH ?? "",
    env.LINKSHELL_ANTIGRAVITY_APP_PATH ?? "",
    env.PATH ?? "",
  ].join("\n");
  if (desktopCache && desktopCache.key === key && Date.now() - desktopCache.at < DESKTOP_CACHE_MS) return desktopCache.value;
  const value = resolveAntigravityDesktopUncached(env);
  desktopCache = value ? { key, at: Date.now(), value } : undefined;
  return value;
}

function resolveAntigravityDesktopUncached(env: NodeJS.ProcessEnv): ResolvedAntigravityDesktop | undefined {
  const home = env.HOME || env.USERPROFILE || homedir();
  const dataCandidates = [
    env.ANTIGRAVITY_APP_DATA_DIR?.trim(),
    join(home, ".gemini", "antigravity"),
    join(home, ".gemini", "antigravity-ide"),
  ].filter((entry): entry is string => Boolean(entry));
  const dataDir = dataCandidates.find(
    (dir) => existsSync(join(dir, "conversation_summaries.db")) || existsSync(join(dir, "brain")) || existsSync(join(dir, "daemon")),
  );

  const localAppData = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
  const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
  const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";

  const explicitApp = env.LINKSHELL_ANTIGRAVITY_APP_PATH?.trim();
  let appPath: string | undefined;
  if (explicitApp && existsSync(explicitApp)) {
    appPath = explicitApp;
  } else if (env.PATH !== "") {
    if (process.platform === "darwin") {
      appPath = ["/Applications/Antigravity.app", join(home, "Applications", "Antigravity.app")].find((candidate) =>
        existsSync(candidate),
      );
    } else if (process.platform === "win32") {
      appPath = [
        join(localAppData, "Programs", "Antigravity", "Antigravity.exe"),
        join(localAppData, "Antigravity", "Antigravity.exe"),
        join(programFiles, "Antigravity", "Antigravity.exe"),
      ].find((candidate) => isExecutable(candidate));
    } else if (env.DISPLAY || env.WAYLAND_DISPLAY) {
      appPath = findOnPath(["antigravity", "Antigravity"], env);
    }
  }

  const lsCandidates =
    process.platform === "darwin"
      ? [
          "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
          join(home, "Applications", "Antigravity.app", "Contents", "Resources", "bin", "language_server"),
        ]
      : process.platform === "win32"
        ? [
            join(localAppData, "Programs", "Antigravity", "resources", "bin", "language_server.exe"),
            join(localAppData, "Antigravity", "resources", "bin", "language_server.exe"),
            join(programFiles, "Antigravity", "resources", "bin", "language_server.exe"),
          ]
        : [];
  const languageServerPath = lsCandidates.find((candidate) => isExecutable(candidate));
  if (!dataDir && !languageServerPath && !appPath) return undefined;

  const explicitLog = env.ANTIGRAVITY_LOG_PATH?.trim();
  const logCandidates = [
    explicitLog,
    ...(process.platform === "darwin"
      ? [join(home, "Library", "Logs", "Antigravity", "language_server.log")]
      : process.platform === "win32"
        ? [
            join(appData, "Antigravity", "logs", "language_server.log"),
            join(localAppData, "Antigravity", "logs", "language_server.log"),
            join(home, ".config", "Antigravity", "logs", "language_server.log"),
          ]
        : [
            ...(env.XDG_CONFIG_HOME?.trim() ? [join(env.XDG_CONFIG_HOME.trim(), "Antigravity", "logs", "language_server.log")] : []),
            join(home, ".config", "Antigravity", "logs", "language_server.log"),
          ]),
  ].filter((entry): entry is string => Boolean(entry));
  let logPath = logCandidates.find((candidate) => existsSync(candidate));
  if (!logPath && process.platform === "win32") {
    logPath = findLatestLogInDirs([
      join(appData, "Antigravity", "logs"),
      join(localAppData, "Antigravity", "logs"),
    ]);
  }

  const resolvedDataDir = dataDir ?? join(home, ".gemini", "antigravity");
  let version = "desktop";
  if (logPath) {
    const match = /Language server version:\s*([^\s\r\n]+)/i.exec(readHead(logPath, 16 * 1024));
    if (match?.[1]) version = match[1];
  }
  if (version === "desktop") {
    const liveHub = listLiveHubDescriptors(resolvedDataDir)[0];
    if (liveHub?.lsVersion) version = liveHub.lsVersion;
  }
  if (version === "desktop" && process.platform === "darwin") {
    try {
      const plist = readFileSync("/Applications/Antigravity.app/Contents/Info.plist", "utf8");
      const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
      if (match?.[1]) version = match[1].trim();
    } catch {
      // ignore unreadable plist
    }
  }

  return {
    dataDir: resolvedDataDir,
    ...(appPath ? { appPath } : {}),
    languageServerPath,
    logPath,
    version,
  };
}

const AUTH_URL_PATTERN = /Open the following link to authenticate the ACP server:\s*(https?:\/\/\S+)/i;

export function extractAntigravityAuthUrl(line: string): string | undefined {
  const match = AUTH_URL_PATTERN.exec(line.trim());
  return match?.[1];
}

export async function antigravityAuthStatus(env: NodeJS.ProcessEnv): Promise<AgentAuth> {
  if (env.GEMINI_API_KEY?.trim()) {
    return { state: "ok", method: "gemini-api-key" };
  }
  if (env.GOOGLE_API_KEY?.trim() || (env.GOOGLE_CLOUD_PROJECT?.trim() && env.GOOGLE_CLOUD_LOCATION?.trim())) {
    return { state: "ok", method: "agent-platform" };
  }
  return { state: "unknown" };
}

export function antigravitySpec(): AcpAgentSpec {
  return {
    id: "antigravity",
    label: "Antigravity",
    tier: "remote",
    command: "agy-acp",
    args: [],
    discover: true,
    authStatus: antigravityAuthStatus,
  };
}

// ── Antigravity Desktop transcript & language_server helpers ──────────

interface TranscriptToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

interface TranscriptMedia {
  mime_type?: string;
  mimeType?: string;
  uri?: string;
  inline_data?: string;
  inlineData?: string;
}

interface TranscriptStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  content?: string;
  error?: string;
  thinking?: string;
  tool_calls?: TranscriptToolCall[];
  media?: TranscriptMedia[];
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
}

/**
 * Resolves the context window (tokens) for an Antigravity model ID or display label.
 * Prefers server-reported values from `GetCascadeModelConfigData` when available, then falls
 * back to known family limits (Gemini 4 Neon/Carbon/Hydrogen/Orchestrator = 1M; Claude = 200k
 * unless explicitly 1M; GPT-OSS = 128k; GPT-5 = 400k).
 */
export function antigravityContextWindow(
  model: string | undefined,
  knownWindows?: ReadonlyMap<string, number>,
): number {
  const trimmed = model?.trim();
  if (trimmed) {
    const exact = knownWindows?.get(trimmed) ?? knownWindows?.get(trimmed.toLowerCase());
    if (typeof exact === "number" && Number.isFinite(exact) && exact > 0) return Math.trunc(exact);
  }
  const lower = trimmed?.toLowerCase() ?? "";
  if (/(?:\[2m\]|(?:-|_)2m\b)/i.test(lower)) return 2_000_000;
  if (/(?:\[1m\]|(?:-|_)1m\b|\b1m\s*context)/i.test(lower)) return 1_000_000;
  if (/(?:\[200k\]|(?:-|_)200k\b)/i.test(lower)) return 200_000;
  if (/(?:\[128k\]|(?:-|_)128k\b)/i.test(lower)) return 128_000;
  if (/\b(?:claude|sonnet|opus|haiku)\b/i.test(lower)) return 200_000;
  if (/\b(?:gpt-oss|llama|deepseek|qwen)\b/i.test(lower)) return 128_000;
  if (/\bgpt-5\b/i.test(lower)) return 400_000;
  if (/\bgpt-4\b/i.test(lower)) return 128_000;
  if (/\bo[134](?:-|\b)/i.test(lower)) return 200_000;
  return 1_000_000;
}

/** Used only while the language server can't be asked (GetSlashCommands); mirrors its system commands. */
const ANTIGRAVITY_DESKTOP_COMMANDS = [
  { name: "goal", description: "设定持续目标，让 Antigravity 持续推进直到完成", hint: "<目标描述>" },
  { name: "plan", description: "先制定分步执行计划，再动手实现", hint: "<任务描述>" },
  { name: "boost", description: "深度思考、多视角分析与严格验证模式", hint: "<复杂问题或任务>" },
  { name: "swarm", description: "启动多 Agent Swarm 协作编队，通过共享讨论板并行推进任务", hint: "<任务描述>" },
  { name: "teamwork", description: "启动多 Agent 协作团队共同完成大型项目", hint: "<项目任务>" },
  { name: "grill-me", description: "通过互动提问对齐方案细节与设计决策", hint: "<主题>" },
  { name: "browser", description: "调用浏览器子 Agent 完成网页任务", hint: "<网页任务>" },
  { name: "compact", description: "压缩并总结当前对话上下文以释放窗口空间" },
  { name: "schedule", description: "创建定时任务或后台周期自动化", hint: "<定时指令>" },
  { name: "learn", description: "总结并持久化当前经验与约定供后续会话使用" },
];

/** Chinese descriptions for the language server's system commands; skills keep their own (they are user-authored). */
const SYSTEM_COMMAND_TEXT = new Map([
  ...ANTIGRAVITY_DESKTOP_COMMANDS.map((command) => [command.name, command] as const),
  ["teamwork-preview", { name: "teamwork-preview", description: "启动多 Agent 协作团队共同完成大型项目", hint: "<项目任务>" }],
]);

function unquoteArg(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    trimmed === "true" ||
    trimmed === "false" ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function parseToolArgs(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    result[k] = unquoteArg(v);
  }
  return result;
}

function stripTruncationMarkers(text: string): string {
  return text.replace(/\n?\.\.\.\s*<truncated\s+\d+\s+bytes>\s*\.\.\.\n?/gi, "\n").replace(/<truncated\s+\d+\s+bytes>/gi, "");
}

function stripStepHeader(text: string): string {
  return text.replace(/^Created At: [^\n]*\n(?:Completed At: [^\n]*\n)?/, "");
}

/** A tool's output step that says it didn't do its work: it errored, was cancelled or was refused as invalid. */
function outputFailed(step: TranscriptStep): boolean {
  return step.status === "ERROR" || step.status === "CANCELED" || step.status === "INVALID";
}

function toolOutputText(step: TranscriptStep): string {
  const raw = typeof step.content === "string" && step.content.trim() ? step.content : step.error ?? "";
  return stripStepHeader(stripTruncationMarkers(raw)).trim();
}

const ANTIGRAVITY_WRAPPER_TAGS =
  "ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE|CONTEXT_SUMMARY|EPILOGUE|GOAL_MODE|PLAN|TEAMWORK|BOOST|GOAL|SWARM|SWARM_BOARD|ORCHESTRATOR|WORKFLOW";

export function cleanAntigravityUserInput(content: string): string {
  const closedMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(content);
  if (closedMatch) return stripTruncationMarkers(closedMatch[1]!).trim();
  const openMatch = new RegExp(
    `<USER_REQUEST>\\s*([\\s\\S]*?)(?:<(?:${ANTIGRAVITY_WRAPPER_TAGS})>|$)`,
    "i",
  ).exec(content);
  if (openMatch) return stripTruncationMarkers(openMatch[1]!).trim();
  return stripTruncationMarkers(
    content.replace(
      new RegExp(`<(${ANTIGRAVITY_WRAPPER_TAGS})>[\\s\\S]*?<\\/\\1>`, "gi"),
      "",
    ),
  )
    .replace(/<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->/gi, "")
    .trim();
}

const SYSTEM_MESSAGE_PREAMBLE = /The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*/gi;

function extractTopLevelTagBodies(content: string, tagName: string): string[] {
  const bodies: string[] = [];
  const tokenRe = new RegExp(`<(/?)${tagName}>`, "gi");
  let depth = 0;
  let outerStart = -1;
  let lastCloseIdx = -1;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(content)) !== null) {
    const isClose = match[1] === "/";
    if (!isClose) {
      if (depth === 0) {
        outerStart = match.index + match[0].length;
        lastCloseIdx = -1;
      }
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      lastCloseIdx = match.index;
      if (depth === 0 && outerStart !== -1) {
        bodies.push(content.slice(outerStart, match.index));
        outerStart = -1;
        lastCloseIdx = -1;
      }
    }
  }
  if (depth > 0 && outerStart !== -1 && lastCloseIdx > outerStart) {
    bodies.push(content.slice(outerStart, lastCloseIdx));
  }
  return bodies;
}

function stripTopLevelTagBlock(content: string, tagName: string): string {
  const tokenRe = new RegExp(`<(/?)${tagName}>`, "gi");
  let depth = 0;
  let outerOpenIdx = -1;
  let lastCloseEnd = -1;
  let cursor = 0;
  let out = "";
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(content)) !== null) {
    const isClose = match[1] === "/";
    if (!isClose) {
      if (depth === 0) {
        out += content.slice(cursor, match.index);
        outerOpenIdx = match.index;
        lastCloseEnd = -1;
      }
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      lastCloseEnd = match.index + match[0].length;
      if (depth === 0) {
        cursor = lastCloseEnd;
        outerOpenIdx = -1;
        lastCloseEnd = -1;
      }
    }
  }
  if (depth > 0 && outerOpenIdx !== -1) {
    if (lastCloseEnd > outerOpenIdx) {
      out += content.slice(lastCloseEnd);
    } else {
      out += content.slice(outerOpenIdx);
    }
  } else {
    out += content.slice(cursor);
  }
  return out;
}

function stripUserAndSystemBlocks(content: string): string {
  const withoutPreamble = content.replace(SYSTEM_MESSAGE_PREAMBLE, "");
  let stripped = stripTopLevelTagBlock(withoutPreamble, "SYSTEM_MESSAGE");
  stripped = stripTopLevelTagBlock(stripped, "USER_REQUEST");
  // Handle an unclosed <USER_REQUEST> that precedes a trailing metadata tag.
  stripped = stripped.replace(
    new RegExp(`<USER_REQUEST>[\\s\\S]*?(?=<(?:${ANTIGRAVITY_WRAPPER_TAGS})>|$)`, "gi"),
    "",
  );
  return stripped;
}

function transformOutsideMarkdownCode(content: string, fn: (segment: string) => string): string {
  const fencedRe = /(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\2[ \t]*(?=\n|$)|$)/g;
  const applyInline = (plain: string): string => {
    const inlineRe = /`[^`\n]+`/g;
    let out = "";
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = inlineRe.exec(plain)) !== null) {
      if (match.index > last) out += fn(plain.slice(last, match.index));
      out += match[0];
      last = match.index + match[0].length;
    }
    if (last < plain.length) out += fn(plain.slice(last));
    return out;
  };
  let out = "";
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = fencedRe.exec(content)) !== null) {
    if (match.index > last) out += applyInline(content.slice(last, match.index));
    out += match[0];
    last = match.index + match[0].length;
  }
  if (last < content.length) out += applyInline(content.slice(last));
  return out;
}

export function cleanAntigravityAgentContent(content: string): {
  text: string;
  goalComplete: boolean;
  goalCancelled: boolean;
} {
  let goalComplete = false;
  let goalCancelled = false;
  const text = transformOutsideMarkdownCode(stripTruncationMarkers(content), (segment) => {
    let cleaned = segment.replace(SYSTEM_MESSAGE_PREAMBLE, "");
    for (const tag of ["SYSTEM_MESSAGE", "EPILOGUE", "GOAL_MODE", "ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE"]) {
      cleaned = stripTopLevelTagBlock(cleaned, tag);
    }
    if (/<!--\s*GOAL_COMPLETE\s*-->/i.test(cleaned)) goalComplete = true;
    if (/<!--\s*GOAL_CANCELLED\s*-->/i.test(cleaned)) goalCancelled = true;
    return cleaned.replace(/<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->/gi, "");
  }).trim();
  return { text, goalComplete, goalCancelled };
}

function hasGoalSlashCommandMetadata(content: string | undefined): boolean {
  if (!content) return false;
  const metadataOnly = stripUserAndSystemBlocks(content);
  const blocks = extractTopLevelTagBodies(metadataOnly, "ADDITIONAL_METADATA");
  return blocks.some((body) => /\/goal is a \[Slash Command\]:/i.test(body));
}

const SLASH_MODES = new Map<string, TurnMode>([["boost", "boost"], ["swarm", "swarm"], ["teamwork", "teamwork"], ["teamwork-preview", "teamwork"], ["plan", "plan"], ["goal", "goal"]]);

/** The mode a slash command at the start of a message asks for. */
export function antigravitySlashMode(text: string | undefined): TurnMode | undefined {
  const name = /^\/([A-Za-z0-9_.:-]+)(?:\s|$)/.exec(text?.trim() ?? "")?.[1]?.toLowerCase();
  return name ? SLASH_MODES.get(name) : undefined;
}

/**
 * The mode a user message puts the turn in. The app expands a mode's slash command into
 * metadata after the request (`<ORCHESTRATOR>` for Boost, `<TEAMWORK>`, the `native_swarm`
 * skill), which is what the agent acts on; the command's own text is the fallback.
 */
export function antigravityInputMode(content: string | undefined, requestText: string): TurnMode | undefined {
  if (content) {
    const metadata = stripUserAndSystemBlocks(content);
    if (/<ORCHESTRATOR>/i.test(metadata)) return "boost";
    if (/<TEAMWORK>/i.test(metadata)) return "teamwork";
    if (/<SKILL>[\s\S]*?(?:native_swarm|"swarm" skill)/i.test(metadata)) return "swarm";
    for (const match of metadata.matchAll(/\/([A-Za-z0-9_.:-]+) is a \[Slash Command\]/gi)) {
      const mode = SLASH_MODES.get(match[1]!.toLowerCase());
      if (mode) return mode;
    }
  }
  return antigravitySlashMode(requestText);
}

/** The mode a turn starting now is in: what its message asked for, else plan mode or an active goal carried over. */
export function antigravityTurnMode(state: TranscriptParseState): TurnMode | undefined {
  return state.inputMode ?? (state.planMode ? "plan" : undefined) ?? (state.goal?.status === "active" ? "goal" : undefined);
}

function trackPlanMode(call: TranscriptToolCall | undefined, failed: boolean, state: TranscriptParseState): void {
  if (failed) return;
  if (call?.name === "enter_plan_mode") state.planMode = true;
  else if (call?.name === "exit_plan_mode") state.planMode = false;
}

function extractModelSelectionFromContent(content: string | undefined): string | undefined {
  if (!content) return undefined;
  // Model changes only come from <USER_SETTINGS_CHANGE> metadata blocks, never user prose or
  // quoted subagent reports. Names carry dots ("Claude Opus 5.5 (High)", "Gemini 3.8 Flash (Low)"):
  // one ends at the sentence's full stop, a dot followed by a space or the line's end.
  const metadataOnly = stripUserAndSystemBlocks(content);
  const blocks = extractTopLevelTagBodies(metadataOnly, "USER_SETTINGS_CHANGE");
  if (blocks.length === 0) return undefined;
  const regex = /changed setting `?Model Selection`? from .+? to (.+?)(?:\.(?=\s|$)|<\/USER_SETTINGS_CHANGE>|$)/gim;
  let last: string | undefined;
  for (const block of blocks) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(block)) !== null) {
      const candidate = match[1]?.trim();
      if (candidate && candidate.toLowerCase() !== "none") {
        last = candidate;
      }
    }
  }
  return last;
}

function parseGoalDurationSeconds(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  let total = 0;
  let matched = false;
  const hours = /(\d+)\s*h/i.exec(raw);
  const mins = /(\d+)\s*m/i.exec(raw);
  const secs = /(\d+)\s*s/i.exec(raw);
  if (hours?.[1]) {
    total += Number(hours[1]) * 3600;
    matched = true;
  }
  if (mins?.[1]) {
    total += Number(mins[1]) * 60;
    matched = true;
  }
  if (secs?.[1]) {
    total += Number(secs[1]);
    matched = true;
  }
  return matched ? total : undefined;
}

function parseGoalSystemMessage(
  content: string | undefined,
  previousGoal: SessionGoal | null,
): SessionGoal | undefined {
  if (!content) return undefined;
  const withoutPreamble = content.replace(SYSTEM_MESSAGE_PREAMBLE, "");
  const blocks = /<SYSTEM_MESSAGE>/i.test(withoutPreamble)
    ? extractTopLevelTagBodies(withoutPreamble, "SYSTEM_MESSAGE")
    : [withoutPreamble];
  let matched: SessionGoal | undefined;
  for (const block of blocks) {
    const body = block.trim();
    // Authentic stop-hook blocks start with the stop-hook banner, never with `[Message]` or prose.
    if (!/^Stop hook blocked termination:\s*You are still working toward the user's goal\b/i.test(body)) {
      continue;
    }
    const iterMatch = /^Continuation:\s*#(\d+)\s*$/im.exec(body);
    const timeMatch = /^Time spent so far:\s*([^\r\n]+)$/im.exec(body);
    const origMatch = /^Original request:\s*([\s\S]*)$/im.exec(body);
    if (!iterMatch && !origMatch && previousGoal?.status !== "active") {
      continue;
    }
    const rawObjective = origMatch?.[1]?.trim().replace(/^\/goal(?:\s+|$)/i, "").trim();
    const objective = rawObjective || previousGoal?.objective || "持续目标";
    const iterations = iterMatch?.[1] ? Number(iterMatch[1]) : previousGoal?.iterations;
    const timeUsedSeconds = parseGoalDurationSeconds(timeMatch?.[1]) ?? previousGoal?.timeUsedSeconds;
    matched = {
      objective,
      status: "active",
      ...(iterations !== undefined ? { iterations } : {}),
      ...(timeUsedSeconds !== undefined ? { timeUsedSeconds } : {}),
    };
  }
  return matched;
}

function lastGoalStatusInItems(items: HistoryItem[]): SessionGoal["status"] | null | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const updates = items[i]!.updates;
    for (let j = updates.length - 1; j >= 0; j--) {
      const update = updates[j]!;
      if (update.sessionUpdate === "ls_goal") {
        return update.goal?.status ?? null;
      }
    }
  }
  return undefined;
}

function readStepMediaBlocks(media: TranscriptMedia[] | undefined): ContentBlock[] {
  if (!Array.isArray(media) || media.length === 0) return [];
  const blocks: ContentBlock[] = [];
  for (const entry of media) {
    const mimeType = entry.mime_type || entry.mimeType || "image/png";
    const isImage = mimeType.toLowerCase().startsWith("image/");
    const inline = entry.inline_data || entry.inlineData;
    const rawUri = entry.uri;
    let filePath: string | undefined;
    if (typeof rawUri === "string" && rawUri.length > 0) {
      if (rawUri.startsWith("file://")) {
        try {
          filePath = fileURLToPath(rawUri.replace(/[?#].*$/, ""));
        } catch {
          filePath = rawUri.replace(/^file:\/\//i, "").replace(/[?#].*$/, "");
        }
      } else {
        filePath = rawUri;
      }
    }

    if (!isImage) {
      // Never stuff non-image binaries (e.g. multi-MB PDFs) into image blocks / SQLite.
      if (filePath && rawUri) {
        blocks.push({
          type: "resource_link",
          uri: rawUri.startsWith("file://") ? rawUri : pathToFileURL(filePath).href,
          name: basename(filePath) || mimeType,
          mimeType,
        });
      } else if (typeof inline === "string" && inline.length > 0) {
        const kb = Math.max(1, Math.round((inline.length * 0.75) / 1024));
        blocks.push({ type: "text", text: `[附件：${mimeType}，约 ${kb} KB]` });
      }
      continue;
    }

    if (typeof inline === "string" && inline.length > 0) {
      const image = inlineImage(inline, mimeType);
      if (image) {
        blocks.push(image);
      } else {
        const mb = Math.max(1, Math.round((inline.length * 0.75) / (1024 * 1024)));
        blocks.push({ type: "text", text: `[图片过大（约 ${mb} MB），未内联]` });
      }
      continue;
    }

    if (filePath && rawUri) {
      try {
        if (existsSync(filePath)) {
          const stat = statSync(filePath);
          if (stat.isFile() && stat.size > 0) {
            if (stat.size * 1.37 <= MAX_INLINE_IMAGE) {
              const image = inlineImage(readFileSync(filePath).toString("base64"), mimeType);
              if (image) blocks.push(image);
            } else {
              blocks.push({
                type: "resource_link",
                uri: rawUri.startsWith("file://") ? rawUri : pathToFileURL(filePath).href,
                name: basename(filePath) || mimeType,
                mimeType,
              });
            }
          }
        }
      } catch {
        // ignore unreadable media file
      }
    }
  }
  return blocks;
}

export interface AskQuestionItem {
  question: string;
  isMultiSelect?: boolean;
  options?: { id: string; text: string }[];
}

export interface PendingDesktopAskQuestion {
  stepIndex: number;
  toolCallId: string;
  title: string;
  questions: AskQuestionItem[];
}

function parseAskQuestionEntries(args: Record<string, unknown>): AskQuestionItem[] {
  const rawQuestions = Array.isArray(args.questions) ? args.questions : [];
  const entries: AskQuestionItem[] = [];
  for (const raw of rawQuestions) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const question = typeof rec.question === "string" ? rec.question.trim() : "";
    if (!question) continue;
    const isMultiSelect = rec.is_multi_select === true || rec.isMultiSelect === true;
    const rawOpts = Array.isArray(rec.options) ? rec.options : [];
    const options = rawOpts
      .map((opt, idx) => {
        if (typeof opt === "string") return { id: String(idx + 1), text: opt };
        if (opt && typeof opt === "object") {
          const o = opt as Record<string, unknown>;
          const text = typeof o.text === "string" ? o.text : typeof o.label === "string" ? o.label : "";
          const id = typeof o.id === "string" ? o.id : String(idx + 1);
          return text ? { id, text } : undefined;
        }
        return undefined;
      })
      .filter((entry): entry is { id: string; text: string } => Boolean(entry));
    entries.push({
      question,
      ...(isMultiSelect ? { isMultiSelect: true } : {}),
      ...(options.length > 0 ? { options } : {}),
    });
  }
  return entries;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Diffs bigger than this stay out of the event log; the phone shows the file path and summary instead. */
const MAX_DIFF_CHARS = 200_000;

function editContent(name: string, path: string, args: Record<string, unknown>): ToolCallContent[] | undefined {
  const diffs: ToolCallContent[] = [];
  if (name === "write_to_file" || name === "write_file") {
    const newText = typeof args.CodeContent === "string" ? args.CodeContent : typeof args.Content === "string" ? args.Content : undefined;
    if (newText !== undefined) diffs.push({ type: "diff", path, oldText: null, newText });
  } else if (name === "replace_file_content" || name === "edit_file") {
    const oldText = typeof args.TargetContent === "string" ? args.TargetContent : typeof args.Target === "string" ? args.Target : undefined;
    const newText = typeof args.ReplacementContent === "string" ? args.ReplacementContent : typeof args.Replacement === "string" ? args.Replacement : undefined;
    if (oldText !== undefined && newText !== undefined) diffs.push({ type: "diff", path, oldText, newText });
  } else if (name === "multi_replace_file_content") {
    const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [];
    for (const chunk of chunks) {
      if (!chunk || typeof chunk !== "object") continue;
      const rec = chunk as Record<string, unknown>;
      if (typeof rec.TargetContent === "string" && typeof rec.ReplacementContent === "string") {
        diffs.push({ type: "diff", path, oldText: rec.TargetContent, newText: rec.ReplacementContent });
      }
    }
  }
  const size = diffs.reduce((total, diff) => total + (diff.type === "diff" ? diff.newText.length + (diff.oldText?.length ?? 0) : 0), 0);
  return diffs.length > 0 && size <= MAX_DIFF_CHARS ? diffs : undefined;
}

/** The sub-agent or swarm worker conversations a tool output names. */
function subagentIdsFromOutput(output: string | undefined): string[] {
  if (!output) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const match of output.matchAll(/"(?:conversationId|conversation_id|sessionId|session_id)":\s*"([0-9a-f-]{36})"/gi)) {
    const id = match[1]!;
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * `invoke_subagent` and `swarm` (`action: "add"`) can start several workers at
 * once; the call itself carries the first, and each further one gets a call of
 * its own so its work nests apart.
 */
function extraSpawns(call: TranscriptToolCall, toolCallId: string, output: string | undefined): SessionUpdate[] {
  if (call.name !== "invoke_subagent" && call.name !== "swarm" && call.name !== "run_workflow") return [];
  const args = parseToolArgs(call.args);
  if (call.name === "swarm" && str(args.action) !== "add") return [];
  const ids = subagentIdsFromOutput(output);
  if (ids.length <= 1) return [];
  const specs = Array.isArray(args.Subagents) ? (args.Subagents as Record<string, unknown>[]) : [];
  const tasks = Array.isArray(args.tasks) ? (args.tasks as unknown[]).map((entry) => str(entry)) : [];
  const baseName = str(args.name);
  const brief = str(args.brief);
  const model = str(args.model);
  return ids.slice(1).map((nativeSessionId, offset) => {
    const spec = specs[offset + 1] ?? {};
    const workerIndex = offset + 2;
    const role =
      str(spec.Role) ??
      (call.name === "swarm" && baseName ? `${baseName}-${workerIndex}` : undefined);
    const task =
      str(spec.Prompt) ??
      (call.name === "swarm" ? [tasks[offset + 1], brief].filter(Boolean).join("\n\n") || undefined : undefined);
    const agentType = str(spec.TypeName) ?? (call.name === "swarm" ? "swarm" : call.name === "run_workflow" ? "workflow" : undefined);
    const workerModel = str(spec.Model) ?? model;
    return {
      sessionUpdate: "tool_call",
      toolCallId: `${toolCallId}#${offset + 1}`,
      title: role ?? (call.name === "swarm" ? `Swarm Worker ${workerIndex}` : "Sub-agent"),
      name: call.name ?? "invoke_subagent",
      kind: "other",
      status: "completed",
      detail: {
        type: "subagent",
        action: "spawn",
        ...(task ? { task: task.slice(0, 2000) } : {}),
        ...(agentType ? { agentType } : {}),
        ...(role ? { name: role } : {}),
        ...(workerModel ? { model: workerModel } : {}),
        nativeSessionId,
        canCancel: true,
      },
    } satisfies SessionUpdate;
  });
}

function mapAntigravityToolCall(
  stepIndex: number,
  callIndex: number,
  call: TranscriptToolCall,
  output?: { text: string; failed: boolean },
  pending = false,
): SessionUpdate {
  const name = call.name ?? "tool";
  const args = parseToolArgs(call.args);
  const summary =
    (typeof args.toolSummary === "string" && args.toolSummary.trim()) ||
    (typeof args.toolAction === "string" && args.toolAction.trim()) ||
    name;
  const toolCallId = call.id || `agy:tc:${stepIndex}:${callIndex}`;

  let kind: ToolKind = "other";
  let rawInput: Record<string, unknown> = args;
  let locations: { path: string; line?: number }[] | undefined;
  let detail: ToolDetail | undefined;
  let content: ToolCallContent[] | undefined;

  if (name === "run_command") {
    kind = "execute";
    rawInput = {
      command: typeof args.CommandLine === "string" ? args.CommandLine : summary,
      cwd: typeof args.Cwd === "string" ? args.Cwd : undefined,
    };
  } else if (name === "view_file" || name === "view_code_item" || name === "read_file") {
    kind = "read";
    const path = str(args.AbsolutePath) ?? str(args.File) ?? str(args.Path);
    const line = typeof args.StartLine === "number" ? args.StartLine : undefined;
    if (path) {
      rawInput = {
        file_path: path,
        ...(line && typeof args.EndLine === "number" ? { EndLine: args.EndLine } : {}),
      };
      locations = [{ path, ...(line ? { line } : {}) }];
    }
  } else if (name === "list_dir") {
    kind = "read";
    const path = str(args.DirectoryPath);
    if (path) {
      rawInput = { path };
      locations = [{ path }];
    }
  } else if (name === "grep_search" || name === "find_by_name" || name === "codebase_search") {
    kind = "search";
    const path = str(args.SearchPath) ?? str(args.SearchDirectory) ?? str(args.DirectoryPath);
    rawInput = {
      query: str(args.Query) ?? str(args.Pattern) ?? summary,
      ...(path ? { path } : {}),
    };
    if (path) locations = [{ path }];
  } else if (name === "replace_file_content" || name === "multi_replace_file_content" || name === "write_to_file" || name === "write_file" || name === "edit_file") {
    kind = "edit";
    const path = str(args.TargetFile) ?? str(args.Path);
    const line = typeof args.StartLine === "number" ? args.StartLine : undefined;
    if (path) {
      rawInput = { file_path: path, ...(args.IsArtifact === true ? { IsArtifact: true } : {}) };
      locations = [{ path, ...(line ? { line } : {}) }];
      content = editContent(name, path, args);
    }
  } else if (name === "search_web") {
    kind = "search";
    const query = typeof args.query === "string" ? args.query : summary;
    rawInput = { query };
    detail = { type: "web_search", query };
  } else if (name === "read_url_content") {
    kind = "fetch";
    rawInput = { url: typeof args.Url === "string" ? args.Url : summary };
  } else if (name === "call_mcp_tool" || name === "read_resource" || name === "list_resources") {
    const server = str(args.ServerName) ?? "mcp";
    const tool = str(args.ToolName) ?? (name === "call_mcp_tool" ? "tool" : name);
    rawInput = (args.Arguments && typeof args.Arguments === "object" ? args.Arguments : args) as Record<string, unknown>;
    detail = { type: "mcp", server, tool };
  } else if (name === "invoke_subagent") {
    const first = Array.isArray(args.Subagents) ? (args.Subagents[0] as Record<string, unknown> | undefined) : undefined;
    const nativeSessionId = subagentIdsFromOutput(output?.text)[0];
    const prompt = str(first?.Prompt) ?? str(args.Prompt);
    const agentType = str(first?.TypeName) ?? str(args.TypeName);
    const role = str(first?.Role) ?? str(args.Role);
    const model = str(first?.Model) ?? str(args.Model);
    detail = {
      type: "subagent",
      action: "spawn",
      ...(prompt ? { task: prompt.slice(0, 2000) } : {}),
      ...(agentType ? { agentType } : {}),
      ...(role ? { name: role } : {}),
      ...(model ? { model } : {}),
      ...(nativeSessionId ? { nativeSessionId, canCancel: true } : {}),
    };
  } else if (name === "swarm") {
    const action = str(args.action);
    const workerName = str(args.name) ?? str(args.title);
    const brief = str(args.brief);
    const model = str(args.model);
    const nativeSessionId = subagentIdsFromOutput(output?.text)[0];
    if (action === "kill") {
      detail = { type: "subagent", action: "stop", ...(workerName ? { name: workerName } : {}) };
    } else if (action === "status" || action === "models") {
      detail = { type: "subagent", action: "list" };
    } else if (action === "model" || action === "title") {
      detail = {
        type: "subagent",
        action: "message",
        ...(workerName ? { name: workerName } : {}),
        ...(model ? { model } : {}),
        ...(str(args.title) ? { task: str(args.title) } : {}),
      };
    } else {
      const sharded = Array.isArray(args.tasks) && args.tasks.length > 0 ? str(args.tasks[0]) : undefined;
      const count = typeof args.n === "number" && args.n > 1 ? args.n : Array.isArray(args.tasks) && args.tasks.length > 1 ? args.tasks.length : 1;
      const firstWorkerName = workerName && count > 1 ? `${workerName}-1` : workerName;
      const task = [sharded, brief].filter(Boolean).join("\n\n") || undefined;
      detail = {
        type: "subagent",
        action: "spawn",
        agentType: "swarm",
        ...(firstWorkerName ? { name: firstWorkerName } : {}),
        ...(task ? { task: task.slice(0, 2000) } : {}),
        ...(model ? { model } : {}),
        ...(nativeSessionId ? { nativeSessionId, canCancel: true } : {}),
      };
    }
  } else if (name === "run_workflow") {
    const description = str(args.Description);
    const nativeSessionId = subagentIdsFromOutput(output?.text)[0];
    detail = {
      type: "subagent",
      action: "spawn",
      agentType: "workflow",
      ...(description ? { name: description.slice(0, 80), task: description.slice(0, 2000) } : { name: "Workflow" }),
      ...(nativeSessionId ? { nativeSessionId, canCancel: true } : {}),
    };
  } else if (name === "read_board") {
    detail = { type: "subagent", action: "list", name: "Swarm Board" };
  } else if (name === "post_message") {
    const text = str(args.text);
    detail = {
      type: "subagent",
      action: "message",
      name: "Swarm Board",
      ...(text ? { task: text.slice(0, 2000) } : {}),
    };
  } else if (name === "swarm_wait") {
    detail = { type: "subagent", action: "wait", name: "Swarm Board" };
  } else if (name === "define_subagent") {
    const subName = str(args.Name);
    const desc = str(args.Description);
    detail = {
      type: "subagent",
      action: "list",
      ...(subName ? { name: subName } : {}),
      ...(desc ? { task: desc.slice(0, 2000) } : {}),
    };
  } else if (name === "update_focus") {
    kind = "think";
    const focus = str(args.focus);
    if (focus) rawInput = { focus };
  } else if (name === "send_message") {
    const recipient = str(args.Recipient);
    const msg = str(args.Message);
    detail = {
      type: "subagent",
      action: "message",
      ...(recipient ? { nativeSessionId: recipient } : {}),
      ...(msg ? { task: msg.slice(0, 2000) } : {}),
    };
  } else if (name === "manage_subagents") {
    const action = str(args.Action);
    detail = { type: "subagent", action: action === "list" ? "list" : "stop" };
  } else if (name === "ask_question") {
    const entries = parseAskQuestionEntries(args);
    if (entries.length > 0) {
      detail = {
        type: "question",
        text: entries[0]!.question,
        ...(entries.length > 1 ? { more: entries.length - 1 } : {}),
      };
    }
  }

  // A launch that failed started no agent: say so on the card, which otherwise waits for one.
  if (output?.failed && detail?.type === "subagent" && detail.action === "spawn") {
    detail = { ...detail, state: "failed", canCancel: false };
  }
  const cleanedOutput = output?.text || undefined;
  const resolvedTitle =
    name === "update_focus" && str(args.focus)
      ? str(args.focus)!
      : summary;

  return {
    sessionUpdate: "tool_call",
    toolCallId,
    title: resolvedTitle,
    name,
    kind,
    status: pending ? "in_progress" : output?.failed ? "failed" : "completed",
    rawInput,
    ...(cleanedOutput ? { rawOutput: { output: cleanedOutput } } : {}),
    ...(content ? { content } : {}),
    ...(locations ? { locations } : {}),
    ...(detail ? { detail } : {}),
  };
}

function planUpdateFromStepsCall(call: TranscriptToolCall): SessionUpdate | undefined {
  if (call.name !== "update_steps") return undefined;
  const args = parseToolArgs(call.args);
  const rawSteps = Array.isArray(args.steps) ? args.steps : [];
  const entries: { content: string; priority: "medium"; status: "pending" | "in_progress" | "completed" }[] = [];
  for (const raw of rawSteps) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const title = str(rec.title);
    if (!title) continue;
    const rawStatus = str(rec.status)?.toLowerCase() ?? "pending";
    if (rawStatus === "done" || rawStatus === "completed") {
      entries.push({ content: title, priority: "medium", status: "completed" });
    } else if (rawStatus === "skipped") {
      entries.push({ content: `${title}（已跳过）`, priority: "medium", status: "completed" });
    } else if (rawStatus === "failed") {
      entries.push({ content: `${title}（失败）`, priority: "medium", status: "pending" });
    } else if (rawStatus === "in_progress") {
      entries.push({ content: title, priority: "medium", status: "in_progress" });
    } else {
      entries.push({ content: title, priority: "medium", status: "pending" });
    }
  }
  if (entries.length === 0) return undefined;
  return { sessionUpdate: "plan", entries };
}

/** What has to be remembered between reads of a transcript so the next lines are understood the same way. */
export interface TranscriptParseState {
  goal: SessionGoal | null;
  lastModelLabel?: string;
  /** Latest raw model id reported on a `PLANNER_RESPONSE` step (e.g. `gemini-4-neon-xhigh`). */
  lastStepModel?: string;
  lastStepIndex?: number;
  /** A reply whose tool calls are still waiting for their outputs (the GENERIC steps that follow). */
  openCalls?: { stepIndex: number; calls: TranscriptToolCall[]; consumed: number };
  /**
   * What the conversation did last, which is how a sub-agent that stopped is told apart from one
   * that finished: `wait` is a swarm worker parked on the board, `call` a tool call that returned
   * with no reply after it, `input` a message it never answered.
   */
  lastActivity?: "reply" | "call" | "wait" | "input" | "error" | "cancelled";
  /** When the last step was written (ms). */
  lastStepAt?: number;
  /** Sub-agents the agent was told had failed or never started, with when (ms) and why. */
  failedChildren?: Record<string, { at: number; reason: string }>;
  /** When (ms) the app said it had stopped all of this conversation's sub-agents (its restart). */
  subagentsStoppedAt?: number;
  /** The mode the latest user message asked for (`/boost`, `/swarm`, `/teamwork`, `/plan`, `/goal`). */
  inputMode?: TurnMode;
  /** The agent is in plan mode (it called `enter_plan_mode`, and not yet `exit_plan_mode`). */
  planMode?: boolean;
  /** Commands left running in the background, by the app's task id (each update is the whole record). */
  tasks?: Record<string, BackgroundTask>;
}

const BACKGROUND_STARTED = /^Tool is running as a background task with task id: (\S+)(?:\s*\nTask Description: ([\s\S]*?))?(?:\nTask logs are available at:|$)/;
const BACKGROUND_KILLED = /Task "([^"]+)" cancelled\./;
const BACKGROUND_NONE_RUNNING = /No background tasks are currently running\./;
const BACKGROUND_ENDED = /content=Task id "([^"]+)" (finished|was canceled) with result:\n?([\s\S]*?)(?=\n\[Message\] |<\/SYSTEM_MESSAGE>|$)/g;
const BACKGROUND_RESTART = /All your (?:subagents and )?background tasks have been stopped due to server restart/;

/**
 * Tracks background shell tasks from tool outputs:
 * - `run_command` going async starts a task;
 * - `manage_task(Action="kill")` stops it immediately instead of waiting for a low-priority
 *   `SYSTEM_MESSAGE` that Antigravity may hold until the next turn;
 * - `manage_task(Action="list")` reporting none running reconciles any missed end notice.
 */
function backgroundTasksFromToolOutput(
  call: TranscriptToolCall,
  toolCallId: string,
  step: TranscriptStep,
  text: string,
  failed: boolean,
  state: TranscriptParseState,
): SessionUpdate[] {
  if (call.name === "run_command" && step.status === "RUNNING") {
    const match = BACKGROUND_STARTED.exec(text);
    if (!match) return [];
    const args = parseToolArgs(call.args);
    const command = (match[2] ?? str(args.CommandLine) ?? "").trim();
    const startedAt = Date.parse(step.created_at ?? "");
    const task: BackgroundTask = {
      id: match[1]!,
      kind: "shell",
      toolCallId,
      title: str(args.toolSummary)?.trim() || command.split("\n")[0]!.slice(0, 120) || "Background command",
      ...(command ? { command: command.slice(0, 2000) } : {}),
      state: "running",
      startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
    };
    (state.tasks ??= {})[task.id] = task;
    return [{ sessionUpdate: "ls_task", task }];
  }
  if (call.name === "manage_task" && !failed && state.tasks) {
    const args = parseToolArgs(call.args);
    const action = str(args.Action)?.trim();
    const at = Date.parse(step.created_at ?? "");
    const endedAt = Number.isFinite(at) ? at : Date.now();
    if (action === "kill" || BACKGROUND_KILLED.test(text)) {
      const taskId = BACKGROUND_KILLED.exec(text)?.[1] ?? str(args.TaskId)?.trim();
      const task = taskId ? state.tasks[taskId] : undefined;
      if (task && task.state === "running") {
        const stopped: BackgroundTask = { ...task, state: "stopped", endedAt };
        state.tasks[task.id] = stopped;
        return [{ sessionUpdate: "ls_task", task: stopped }];
      }
    } else if (action === "list" && BACKGROUND_NONE_RUNNING.test(text)) {
      const stopped: BackgroundTask[] = [];
      for (const task of Object.values(state.tasks)) {
        if (task.state === "running") {
          const next: BackgroundTask = { ...task, state: "stopped", endedAt };
          state.tasks[task.id] = next;
          stopped.push(next);
        }
      }
      return stopped.map((task) => ({ sessionUpdate: "ls_task", task }));
    }
  }
  return [];
}

/** What a system notice says about background tasks: one or more that ended, or all stopped by a restart. */
function backgroundTasksEnded(content: string | undefined, at: number, state: TranscriptParseState): SessionUpdate[] {
  if (!content || !state.tasks) return [];
  const stamped = Date.parse(MESSAGE_TIMESTAMP.exec(content)?.[1] ?? "");
  const endedAt = Number.isFinite(stamped) ? stamped : at || Date.now();
  const ended: BackgroundTask[] = [];
  for (const match of content.matchAll(BACKGROUND_ENDED)) {
    const task = state.tasks[match[1]!];
    if (task && task.state === "running") {
      const result = match[3]!.trim();
      const code = /Command exited with code (-?\d+)/.exec(result)?.[1];
      const exitCode = code === undefined ? undefined : Number(code);
      const next: BackgroundTask = {
        ...task,
        state: match[2] === "was canceled" ? "stopped" : exitCode !== undefined && exitCode !== 0 ? "failed" : "completed",
        endedAt,
        ...(result ? { summary: result.split("\n").filter((line) => line.trim()).slice(0, 3).join("\n").slice(0, 500) } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      };
      state.tasks[task.id] = next;
      ended.push(next);
    }
  }
  if (ended.length === 0 && BACKGROUND_RESTART.test(content)) {
    for (const task of Object.values(state.tasks)) {
      if (task.state === "running") {
        const next: BackgroundTask = { ...task, state: "stopped", endedAt };
        state.tasks[task.id] = next;
        ended.push(next);
      }
    }
  }
  return ended.map((task) => ({ sessionUpdate: "ls_task", task }));
}

/** The system notice Antigravity sends a parent when one of its sub-agents dies. */
const SUBAGENT_FAILED = /The subagent .*? with id "([0-9a-f-]{36})" encountered an error and has either stopped or failed to start execution:\s*([^\n]*)/g;
const MESSAGE_TIMESTAMP = /\[Message\] timestamp=(\S+)/;

function recordFailedChildren(content: string | undefined, at: number, state: TranscriptParseState): void {
  if (!content) return;
  const stamped = Date.parse(MESSAGE_TIMESTAMP.exec(content)?.[1] ?? "");
  // (The later wording, "Interrupted subagents are being resumed automatically", stops none.)
  if (content.includes("All your subagents and background tasks have been stopped due to server restart")) {
    state.subagentsStoppedAt = Number.isFinite(stamped) ? stamped : at;
  }
  if (!content.includes("encountered an error")) return;
  for (const match of content.matchAll(SUBAGENT_FAILED)) {
    state.failedChildren ??= {};
    state.failedChildren[match[1]!] = { at: Number.isFinite(stamped) ? stamped : at, reason: match[2]!.trim().slice(0, 500) };
  }
}

/** Calls of a reply that will never return: they were cut off by what the conversation did next. */
function lostCalls(open: { stepIndex: number; calls: TranscriptToolCall[]; consumed: number }): HistoryItem | undefined {
  const updates: SessionUpdate[] = [];
  for (let idx = open.consumed; idx < open.calls.length; idx++) {
    const call = open.calls[idx]!;
    if (call.name === "update_steps") continue;
    updates.push({ sessionUpdate: "tool_call_update", toolCallId: call.id || `agy:tc:${open.stepIndex}:${idx}`, status: "failed" });
  }
  return updates.length > 0 ? { itemId: `agy:tc-lost:${open.stepIndex}:${open.consumed}`, updates } : undefined;
}

/** Human-readable title of the latest unreturned tool call on a running watcher/child transcript. */
function activeToolTitle(open: TranscriptParseState["openCalls"]): string | undefined {
  if (!open) return undefined;
  for (let idx = open.calls.length - 1; idx >= open.consumed; idx--) {
    const call = open.calls[idx];
    if (!call?.name || call.name === "swarm_wait") continue;
    const args = parseToolArgs(call.args);
    if (call.name === "update_focus") {
      const focus = str(args.focus);
      if (focus) return focus.slice(0, 120);
    }
    const summary = str(args.toolSummary) ?? str(args.toolAction);
    if (summary) return summary.slice(0, 120);
    if (call.name === "run_command") {
      const cmd = str(args.CommandLine);
      if (cmd) return cmd.split("\n")[0]!.slice(0, 120);
    }
    const pathArg = str(args.Path) ?? str(args.AbsolutePath) ?? str(args.TargetFile);
    if (pathArg) return `${call.name} ${basename(pathArg)}`.slice(0, 120);
    return call.name;
  }
  return undefined;
}

/**
 * `exit_plan_mode` carries the plan the agent wrote while in plan mode: it becomes a plan card
 * (as Claude's ExitPlanMode does) instead of staying hidden in the call's arguments.
 */
function planUpdateFromExitPlanMode(call: TranscriptToolCall, toolCallId: string, output?: { failed: boolean }): SessionUpdate | undefined {
  if (call.name !== "exit_plan_mode" || !output || output.failed) return undefined;
  const plan = str(parseToolArgs(call.args).plan);
  return plan ? { sessionUpdate: "plan", planId: `agy-plan:${toolCallId}`, title: "Plan", entries: [], markdown: plan } : undefined;
}

export function newTranscriptParseState(): TranscriptParseState {
  return { goal: null };
}

/**
 * Turns transcript steps into history items, carrying `state` across calls so
 * the transcript can be read a few lines at a time. Tool calls whose outputs
 * haven't been written yet are `in_progress`; their outputs arrive later as
 * `tool_call_update`s.
 */
function parseTranscriptSteps(
  parsed: { index: number; step: TranscriptStep }[],
  state: TranscriptParseState,
  contextWindows?: ReadonlyMap<string, number>,
): { items: HistoryItem[]; pendingAskQuestion?: PendingDesktopAskQuestion } {
  const items: HistoryItem[] = [];
  let pendingAskQuestion: PendingDesktopAskQuestion | undefined;
  let lastPlannerWithUsage = -1;
  for (let i = parsed.length - 1; i >= 0; i--) {
    const candidate = parsed[i]!.step;
    if (
      candidate.type === "PLANNER_RESPONSE" &&
      (candidate.input_tokens ?? 0) + (candidate.cache_read_tokens ?? 0) > 0
    ) {
      lastPlannerWithUsage = i;
      break;
    }
  }

  for (let i = 0; i < parsed.length; i++) {
    const { index: stepIndex, step } = parsed[i]!;
    state.lastStepIndex = stepIndex;
    const stepAt = Date.parse(step.created_at ?? "");
    if (Number.isFinite(stepAt)) state.lastStepAt = stepAt;
    if (step.type === "GENERIC") {
      const open = state.openCalls;
      if (!open) continue;
      const callIdx = open.consumed;
      const call = open.calls[callIdx];
      open.consumed += 1;
      if (open.consumed >= open.calls.length) state.openCalls = undefined;
      const text = toolOutputText(step);
      if (call) {
        state.lastActivity = call.name === "swarm_wait" ? "wait" : "call";
        if (call.name === "update_steps") continue;
        const toolCallId = call.id || `agy:tc:${open.stepIndex}:${callIdx}`;
        const failed = outputFailed(step);
        trackPlanMode(call, failed, state);
        // The output is what names a spawned sub-agent's conversation, so its detail is only complete now.
        const settled = mapAntigravityToolCall(open.stepIndex, callIdx, call, { text, failed });
        const detail = settled.sessionUpdate === "tool_call" ? settled.detail : undefined;
        const plan = planUpdateFromExitPlanMode(call, toolCallId, { failed });
        items.push({
          itemId: `agy:tc-out:${stepIndex}`,
          updates: [
            {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: failed ? "failed" : "completed",
              ...(detail ? { detail } : {}),
              ...(text ? { rawOutput: { output: text } } : {}),
            },
            ...extraSpawns(call, toolCallId, text),
            ...(plan ? [plan] : []),
            ...backgroundTasksFromToolOutput(call, toolCallId, step, text, failed, state),
          ],
        });
      }
      continue;
    }
    // Outputs come right after their reply; anything else means the calls still waiting were cut off.
    const lost = state.openCalls ? lostCalls(state.openCalls) : undefined;
    if (lost) items.push(lost);
    state.openCalls = undefined;

    if (step.type === "USER_INPUT" || step.type === "SYSTEM_MESSAGE") state.lastActivity = "input";
    if (step.type === "USER_INPUT") {
      if (typeof step.content === "string") {
        const modelLabel = extractModelSelectionFromContent(step.content);
        if (modelLabel) state.lastModelLabel = modelLabel;
      }
      const rawText = typeof step.content === "string" ? cleanAntigravityUserInput(step.content) : "";
      state.inputMode = antigravityInputMode(step.content, rawText);
      const mediaBlocks = readStepMediaBlocks(step.media);
      let displayText = rawText;
      let goalUpdate: SessionUpdate | undefined;

      if (/^\/goal\s+(?:clear|stop|off|reset|none|cancel)\s*$/i.test(rawText)) {
        state.goal = null;
        goalUpdate = { sessionUpdate: "ls_goal", goal: null };
      } else if (/^\/goal(?:\s+|$)/i.test(rawText) || hasGoalSlashCommandMetadata(step.content)) {
        const objective = rawText.replace(/^\/goal(?:\s+|$)/i, "").trim() || "持续目标";
        displayText = objective;
        state.goal = { objective, status: "active" };
        goalUpdate = { sessionUpdate: "ls_goal", goal: state.goal };
      } else if (state.goal?.status === "complete") {
        state.goal = null;
        goalUpdate = { sessionUpdate: "ls_goal", goal: null };
      }

      if (!displayText && mediaBlocks.length === 0 && !goalUpdate) continue;
      const messageId = `agy:user:${stepIndex}`;
      const updates: SessionUpdate[] = [];
      for (const mediaBlock of mediaBlocks) {
        updates.push({ sessionUpdate: "user_message_chunk", messageId, content: mediaBlock });
      }
      if (displayText) {
        updates.push({ sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text: displayText } });
      }
      if (goalUpdate) updates.push(goalUpdate);
      items.push({ itemId: messageId, updates });
    } else if (step.type === "SYSTEM_MESSAGE") {
      recordFailedChildren(step.content, Number.isFinite(stepAt) ? stepAt : 0, state);
      const ended = backgroundTasksEnded(step.content, Number.isFinite(stepAt) ? stepAt : 0, state);
      if (ended.length > 0) items.push({ itemId: `agy:task:${stepIndex}`, updates: ended });
      const nextGoal = parseGoalSystemMessage(step.content, state.goal);
      if (nextGoal) {
        state.goal = nextGoal;
        items.push({ itemId: `agy:goal:${stepIndex}`, updates: [{ sessionUpdate: "ls_goal", goal: nextGoal }] });
      }
    } else if (step.type === "CHECKPOINT") {
      // A compaction: the transcript keeps the summary the agent resumes from; the phone shows that it happened.
      const toolCallId = `agy:checkpoint:${stepIndex}`;
      items.push({
        itemId: toolCallId,
        updates: [{ sessionUpdate: "tool_call", toolCallId, title: "上下文已压缩", kind: "think", status: "completed", detail: { type: "compaction" } }],
      });
    } else if (step.type === "ERROR_MESSAGE" || step.type === "CORTEX_STEP_TYPE_ERROR_MESSAGE") {
      state.lastActivity = "error";
      const errText = typeof step.content === "string" && step.content.trim()
        ? stripTruncationMarkers(step.content).trim()
        : (step.error ?? "").trim();
      if (errText) {
        items.push({ itemId: `agy:err:${stepIndex}`, updates: [{ sessionUpdate: "ls_error", code: "agent_error", message: errText }] });
      }
    } else if (step.type === "PLANNER_RESPONSE") {
      const updates: SessionUpdate[] = [];
      if (typeof step.thinking === "string") {
        const cleanThought = stripTruncationMarkers(step.thinking).trim();
        if (cleanThought) {
          const thoughtId = `agy:thought:${stepIndex}`;
          updates.push(
            { sessionUpdate: "agent_thought_chunk", messageId: thoughtId, content: { type: "text", text: cleanThought } },
            { sessionUpdate: "ls_message_done", messageId: thoughtId, role: "thought" },
          );
        }
      }

      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      // A reply stopped or failed while it was being written: its calls were never run.
      const abandoned = step.status === "CANCELED" || step.status === "ERROR";
      state.lastActivity = step.status === "CANCELED" ? "cancelled" : step.status === "ERROR" ? "error" : calls.length > 0 ? "call" : "reply";
      if (calls.length > 0) {
        // The GENERIC steps that follow hold these calls' outputs, in order.
        const outputs: { text: string; failed: boolean; step: TranscriptStep }[] = [];
        let lookahead = i + 1;
        while (lookahead < parsed.length && parsed[lookahead]!.step.type === "GENERIC" && outputs.length < calls.length) {
          const output = parsed[lookahead]!.step;
          outputs.push({ text: toolOutputText(output), failed: outputFailed(output), step: output });
          lookahead++;
        }
        const atTail = lookahead >= parsed.length && !abandoned;
        if (outputs.length === calls.length && calls.at(-1)?.name === "swarm_wait") state.lastActivity = "wait";
        calls.forEach((call, callIdx) => {
          // Without its output and with the conversation gone on (or the reply abandoned), the call never returned.
          const output = outputs[callIdx] ?? (atTail ? undefined : { text: "", failed: true });
          if (call.name === "update_steps") {
            const planUpdate = planUpdateFromStepsCall(call);
            if (planUpdate) updates.push(planUpdate);
            return;
          }
          const toolCallId = call.id || `agy:tc:${stepIndex}:${callIdx}`;
          updates.push(mapAntigravityToolCall(stepIndex, callIdx, call, output, !output));
          updates.push(...extraSpawns(call, toolCallId, output?.text));
          const plan = planUpdateFromExitPlanMode(call, toolCallId, output);
          if (plan) updates.push(plan);
          if (outputs[callIdx]) trackPlanMode(call, outputs[callIdx]!.failed, state);
          if (outputs[callIdx]) {
            updates.push(...backgroundTasksFromToolOutput(call, toolCallId, outputs[callIdx]!.step, outputs[callIdx]!.text, outputs[callIdx]!.failed, state));
          }
          if (call.name === "ask_question" && !output && atTail) {
            const args = parseToolArgs(call.args);
            const askEntries = parseAskQuestionEntries(args);
            if (askEntries.length > 0) {
              pendingAskQuestion = {
                stepIndex: stepIndex + 1 + callIdx,
                toolCallId: call.id || `agy:tc:${stepIndex}:${callIdx}`,
                title: str(args.toolSummary)?.trim() || str(args.toolAction)?.trim() || "Antigravity 有问题需要你回答",
                questions: askEntries,
              };
            }
          }
        });
        if (outputs.length < calls.length && atTail) {
          state.openCalls = { stepIndex, calls, consumed: outputs.length };
        }
        if (lookahead > i + 1) {
          for (let j = i + 1; j < lookahead; j++) {
            state.lastStepIndex = parsed[j]!.index;
            const at = Date.parse(parsed[j]!.step.created_at ?? "");
            if (Number.isFinite(at)) state.lastStepAt = at;
          }
          i = lookahead - 1;
        }
      }

      if (typeof step.content === "string" && step.content.trim()) {
        const { text: cleanText, goalComplete, goalCancelled } = cleanAntigravityAgentContent(step.content);
        if (cleanText) {
          const messageId = `agy:msg:${stepIndex}`;
          updates.push(
            { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: cleanText } },
            { sessionUpdate: "ls_message_done", messageId, role: "agent" },
          );
        }
        if (goalCancelled) {
          if (state.goal) {
            state.goal = null;
            updates.push({ sessionUpdate: "ls_goal", goal: null });
          }
        } else if (goalComplete) {
          if (state.goal) {
            state.goal = { ...state.goal, status: "complete" };
            updates.push({ sessionUpdate: "ls_goal", goal: state.goal });
          }
        }
      }

      // Each step is a distinct usage record; only the latest step with input tokens supplies context occupancy.
      const stepModel = typeof step.model === "string" && step.model.trim() ? step.model.trim() : undefined;
      if (stepModel) state.lastStepModel = stepModel;
      const usageModel = stepModel ?? state.lastStepModel ?? state.lastModelLabel;
      const input = (step.input_tokens ?? 0) + (step.cache_read_tokens ?? 0);
      if (input > 0 || (step.output_tokens ?? 0) > 0) {
        const timestamp = Date.parse(step.created_at ?? "");
        const isContextSnapshot =
          input > 0 &&
          (i === lastPlannerWithUsage ||
            (lastPlannerWithUsage >= 0 && parsed[lastPlannerWithUsage]!.index === stepIndex));
        updates.push({
          sessionUpdate: "usage_update",
          ...(isContextSnapshot
            ? {
                usedTokens: input,
                contextWindow: antigravityContextWindow(usageModel, contextWindows),
              }
            : {}),
          ...(Number.isFinite(timestamp)
            ? {
                accounting: {
                  id: `agy:step:${stepIndex}`,
                  scope: "turn" as const,
                  timestamp,
                  ...(usageModel ? { model: usageModel } : {}),
                },
              }
            : {}),
          tokens: {
            totalTokens: input + (step.output_tokens ?? 0),
            inputTokens: step.input_tokens ?? 0,
            outputTokens: step.output_tokens ?? 0,
            cachedReadTokens: step.cache_read_tokens ?? 0,
          },
        });
      }

      if (updates.length > 0) items.push({ itemId: `agy:step:${stepIndex}`, updates });
    }
  }

  return { items, ...(pendingAskQuestion ? { pendingAskQuestion } : {}) };
}

function parseTranscriptLines(lines: string[], startLine: number): { index: number; step: TranscriptStep }[] {
  const parsed: { index: number; step: TranscriptStep }[] = [];
  lines.forEach((line, offset) => {
    if (!line.trim()) return;
    try {
      const step = JSON.parse(line) as TranscriptStep;
      parsed.push({ index: step.step_index ?? startLine + offset, step });
    } catch {
      // a malformed line can't be recovered; skip it rather than stall every later line
    }
  });
  return parsed;
}

/**
 * Converts an Antigravity Desktop `transcript_full.jsonl` (or `transcript.jsonl`)
 * file into LinkShell's `HistoryItem[]` list, tracking Goal Mode (`ls_goal`),
 * model changes (`<USER_SETTINGS_CHANGE>`), and uploaded media. Lines before
 * `fromLine` only rebuild state.
 */
export function parseAntigravityTranscript(
  transcriptPath: string,
  fromLine = 0,
  contextWindows?: ReadonlyMap<string, number>,
): {
  items: HistoryItem[];
  nextLine: number;
  lastStepIndex?: number;
  lastModelLabel?: string;
  goal?: SessionGoal | null;
  pendingAskQuestion?: PendingDesktopAskQuestion;
  state: TranscriptParseState;
  /** Byte offset just past the last complete line: where a TranscriptTail picks up. */
  endOffset: number;
} {
  const state = newTranscriptParseState();
  if (!existsSync(transcriptPath)) return { items: [], nextLine: fromLine, state, endOffset: 0 };
  let text: string;
  try {
    text = readFileSync(transcriptPath, "utf8");
  } catch {
    return { items: [], nextLine: fromLine, state, endOffset: 0 };
  }
  // A line still being written has no newline yet: it is read next time, whole.
  const complete = text.endsWith("\n") ? text : text.slice(0, text.lastIndexOf("\n") + 1);
  const lines = complete.split("\n").filter((line) => line.trim().length > 0);
  const scanLimit = Math.min(fromLine, lines.length);
  parseTranscriptSteps(parseTranscriptLines(lines.slice(0, scanLimit), 0), state, contextWindows);
  const result = parseTranscriptSteps(parseTranscriptLines(lines.slice(scanLimit), scanLimit), state, contextWindows);
  return {
    items: result.items,
    nextLine: lines.length,
    lastStepIndex: state.lastStepIndex,
    lastModelLabel: state.lastModelLabel,
    goal: state.goal,
    ...(result.pendingAskQuestion ? { pendingAskQuestion: result.pendingAskQuestion } : {}),
    state,
    endOffset: Buffer.byteLength(complete, "utf8"),
  };
}

/**
 * Follows a transcript by byte offset so a long conversation (tens of MB) is
 * never re-read: each poll parses only the lines appended since the last.
 */
export class TranscriptTail {
  private offset: number;
  private remainder = Buffer.alloc(0);

  constructor(
    private path: string,
    readonly state: TranscriptParseState,
    offset: number,
    private readonly contextWindows?: ReadonlyMap<string, number>,
  ) {
    this.offset = offset;
  }

  read(currentPath: string): { items: HistoryItem[]; pendingAskQuestion?: PendingDesktopAskQuestion; changed: boolean } {
    let skipThrough: number | undefined;
    if (currentPath !== this.path) {
      // transcript.jsonl gave way to transcript_full.jsonl: re-read, but only emit what is new.
      this.path = currentPath;
      this.offset = 0;
      this.remainder = Buffer.alloc(0);
      skipThrough = this.state.lastStepIndex;
    }
    let fd: number | undefined;
    let chunk: Buffer;
    try {
      fd = openSync(this.path, "r");
      const size = fstatSync(fd).size;
      if (size < this.offset) {
        this.offset = 0;
        this.remainder = Buffer.alloc(0);
        skipThrough = this.state.lastStepIndex;
      }
      if (size === this.offset) return { items: [], changed: false };
      chunk = Buffer.alloc(size - this.offset);
      const read = readSync(fd, chunk, 0, chunk.length, this.offset);
      chunk = chunk.subarray(0, read);
      this.offset += read;
    } catch {
      return { items: [], changed: false };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const data = this.remainder.length ? Buffer.concat([this.remainder, chunk]) : chunk;
    const end = data.lastIndexOf(0x0a) + 1;
    this.remainder = Buffer.from(data.subarray(end));
    if (end === 0) return { items: [], changed: true };
    let steps = parseTranscriptLines(data.subarray(0, end).toString("utf8").split("\n"), 0);
    if (skipThrough !== undefined) steps = steps.filter((entry) => entry.index > skipThrough!);
    const result = parseTranscriptSteps(steps, this.state, this.contextWindows);
    return { ...result, changed: true };
  }
}

interface LanguageServerConnection {
  httpPort: number;
  csrfToken: string;
}

// Every watcher tick and every send needs the connection; finding it spawns `ps`, so it is kept while it answers.
const LS_CACHE_MS = 15_000;
let lsCache: { logPath: string; at: number; conn: LanguageServerConnection } | undefined;
let lsLookup: Promise<LanguageServerConnection | undefined> | undefined;

/** Whether the desktop app's language server was found running within the last minute. */
function languageServerSeen(): boolean {
  return Boolean(lsCache && Date.now() - lsCache.at < 60_000);
}

async function lsAnswers(conn: LanguageServerConnection): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${conn.httpPort}/exa.language_server_pb.LanguageServerService/GetStatus`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-codeium-csrf-token": conn.csrfToken },
      body: "{}",
      signal: AbortSignal.timeout(2000),
    });
    void response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

const AUTO_LAUNCH_TIMEOUT_MS = 20_000;
const AUTO_LAUNCH_POLL_MS = 400;
let autoLaunchInFlight: Promise<LanguageServerConnection | undefined> | undefined;

async function findRunningLanguageServer(
  desktop: ResolvedAntigravityDesktop | undefined,
  options?: { force?: boolean },
): Promise<LanguageServerConnection | undefined> {
  if (!desktop) return undefined;
  const cacheKey = `${desktop.dataDir}\n${desktop.logPath ?? ""}`;
  if (!options?.force && lsCache && lsCache.logPath === cacheKey && Date.now() - lsCache.at < LS_CACHE_MS) {
    return lsCache.conn;
  }
  if (options?.force) lsCache = undefined;
  lsLookup ??= lookupLanguageServer(desktop, cacheKey).finally(() => {
    lsLookup = undefined;
  });
  return lsLookup;
}

async function launchAntigravityApp(appPath: string): Promise<boolean> {
  try {
    if (process.platform === "darwin" && appPath.endsWith(".app")) {
      // `-g` keeps it in the background without stealing focus; `-j` starts it hidden.
      await execFileAsync("open", ["-gj", appPath], { timeout: 5000 });
      return true;
    }
    const child = spawn(appPath, [], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function ensureDesktopLanguageServer(
  desktop: ResolvedAntigravityDesktop | undefined,
  env: NodeJS.ProcessEnv,
  log?: (message: string) => void,
): Promise<{ conn?: LanguageServerConnection; autoLaunchAttempted: boolean }> {
  const existing = await findRunningLanguageServer(desktop);
  if (existing) return { conn: existing, autoLaunchAttempted: false };
  if (!desktop?.appPath || env.LINKSHELL_NO_AUTO_LAUNCH_ANTIGRAVITY === "1") {
    return { autoLaunchAttempted: false };
  }
  autoLaunchInFlight ??= (async () => {
    // Re-check once right before launching in case another caller just brought it up.
    const fresh = await findRunningLanguageServer(desktop, { force: true });
    if (fresh) return fresh;
    log?.(`[antigravity] desktop not running; auto-launching ${desktop.appPath}`);
    const launched = await launchAntigravityApp(desktop.appPath!);
    if (!launched) return undefined;
    const deadline = Date.now() + AUTO_LAUNCH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, AUTO_LAUNCH_POLL_MS));
      const conn = await findRunningLanguageServer(desktop, { force: true });
      if (conn) return conn;
    }
    return undefined;
  })().finally(() => {
    autoLaunchInFlight = undefined;
  });
  const conn = await autoLaunchInFlight;
  return { conn, autoLaunchAttempted: true };
}

async function listProcessCommandLines(): Promise<string[]> {
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process -Filter \"Name LIKE 'language_server%'\" | Select-Object -ExpandProperty CommandLine",
        ],
        { timeout: 3000, windowsHide: true },
      );
      return stdout.split(/\r?\n/).filter(Boolean);
    } catch {
      return [];
    }
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-ax", "-o", "args="], { timeout: 3000 });
    return stdout.split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

async function lookupLanguageServer(desktop: ResolvedAntigravityDesktop, cacheKey: string): Promise<LanguageServerConnection | undefined> {
  const triedPorts = new Set<number>();
  const logPath = desktop.logPath && existsSync(desktop.logPath) ? desktop.logPath : undefined;
  if (logPath) {
    // The log starts over with each launch; if it was appended to instead, check both head and tail so the latest port wins.
    const headPorts = [...readHead(logPath, 64 * 1024).matchAll(/listening on \w+ port at (\d+) for HTTP\b/gi)].map((match) => Number(match[1]));
    const tailPorts = [...readTail(logPath, 256 * 1024).matchAll(/listening on \w+ port at (\d+) for HTTP\b/gi)].map((match) => Number(match[1]));
    const httpPort = tailPorts.at(-1) ?? headPorts.at(-1);
    if (httpPort) {
      triedPorts.add(httpPort);
      // Prefer the descriptor matching the port announced in this desktop's launch log,
      // confirming it answers GetStatus before trusting it; if stale, fall through to live daemon hubs.
      const descriptor = join(desktop.dataDir, "daemon", `hub_${httpPort}.json`);
      if (existsSync(descriptor)) {
        const hub = readHubDescriptor(descriptor, httpPort);
        if (hub) {
          const conn = { httpPort: hub.httpPort, csrfToken: hub.csrfToken };
          if (await lsAnswers(conn)) {
            lsCache = { logPath: cacheKey, at: Date.now(), conn };
            return conn;
          }
        }
      } else {
        // Older desktops did not publish a per-user hub descriptor.
        const tokens: string[] = [];
        const lines = (await listProcessCommandLines()).filter((line) => line.includes("language_server") && line.includes("--csrf_token"));
        const own = (line: string) => (desktop.languageServerPath && line.includes(desktop.languageServerPath) ? 1 : 0);
        lines.sort((a, b) => own(b) - own(a));
        for (const line of lines) {
          const token = /--csrf_token[=\s]+([^\s"']+)/.exec(line)?.[1];
          if (token && !tokens.includes(token)) tokens.push(token);
        }
        for (const csrfToken of tokens) {
          const conn = { httpPort, csrfToken };
          if (await lsAnswers(conn)) {
            lsCache = { logPath: cacheKey, at: Date.now(), conn };
            return conn;
          }
        }
      }
    }
  }

  // Fall back to live verified hub descriptors inside Antigravity's own `daemon/` directory
  // (covers rotated/large logs, Windows/custom log layouts, and stale log ports), confirming
  // each candidate answers GetStatus on loopback.
  const liveHubs = listLiveHubDescriptors(desktop.dataDir);
  for (const hub of liveHubs) {
    if (triedPorts.has(hub.httpPort)) continue;
    const conn = { httpPort: hub.httpPort, csrfToken: hub.csrfToken };
    if (await lsAnswers(conn)) {
      lsCache = { logPath: cacheKey, at: Date.now(), conn };
      return conn;
    }
  }
  lsCache = undefined;
  return undefined;
}

export async function callLanguageServer<T = Record<string, unknown>>(
  conn: LanguageServerConnection,
  method: string,
  body: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<T> {
  return antigravityDesktopBreaker.guard(
    async () => {
      let response: Response;
      try {
        response = await fetch(`http://127.0.0.1:${conn.httpPort}/exa.language_server_pb.LanguageServerService/${method}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-codeium-csrf-token": conn.csrfToken,
          },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        // The app quit or restarted on another port: look it up again next time.
        lsCache = undefined;
        throw RpcError.app("agent_unavailable", `连不上 Antigravity 桌面端（${error instanceof Error ? error.message : String(error)}），请确认电脑上的 Antigravity 已打开`);
      }
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) lsCache = undefined;
        const text = await readBoundedResponseText(
          response,
          MAX_ANTIGRAVITY_ERROR_BYTES,
          ANTIGRAVITY_DESKTOP_INTEGRATION,
          `${method} error body`,
        ).catch(() => "");
        let message = text.slice(0, 300);
        try {
          message = (JSON.parse(text) as { message?: string }).message?.slice(0, 300) || message;
        } catch {
          // not a Connect error body
        }
        throw new Error(`Antigravity 桌面端接口 ${method} 调用失败（${response.status}）：${message}`);
      }
      const text = await readBoundedResponseText(
        response,
        MAX_ANTIGRAVITY_HTTP_BYTES,
        ANTIGRAVITY_DESKTOP_INTEGRATION,
        method,
      );
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw new PrivateBoundaryError(
          "schema_drift",
          ANTIGRAVITY_DESKTOP_INTEGRATION,
          `[${ANTIGRAVITY_DESKTOP_INTEGRATION}] ${method} returned invalid JSON`,
          "invalid JSON response",
        );
      }
      const schema = LS_RESPONSE_SCHEMAS[method] ?? lsResponseObjectSchema;
      return parseWithBoundary(schema, raw, ANTIGRAVITY_DESKTOP_INTEGRATION, method) as T;
    },
    {
      shouldTrip: (error) =>
        isPrivateBoundaryError(error, "payload_too_large") || isPrivateBoundaryError(error, "schema_drift"),
    },
  );
}

function parseWorkspaceCwd(workspaceUrisJson: string | undefined, fallbackCwd: string): string {
  if (!workspaceUrisJson) return fallbackCwd;
  try {
    const uris = JSON.parse(workspaceUrisJson) as unknown;
    if (Array.isArray(uris) && typeof uris[0] === "string") {
      const first = uris[0];
      if (first.startsWith("file://")) return fileURLToPath(first);
      if (isAbsolute(first)) return first;
    }
  } catch {
    // ignore invalid JSON
  }
  return fallbackCwd;
}

function resolveDesktopTranscriptPath(dataDir: string, nativeId: string): string {
  const logsDir = join(dataDir, "brain", nativeId, ".system_generated", "logs");
  const fullPath = join(logsDir, "transcript_full.jsonl");
  if (existsSync(fullPath)) return fullPath;
  return join(logsDir, "transcript.jsonl");
}

function extForMimeType(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  const sub = lower.split("/")[1]?.split(";")[0]?.trim() ?? "";
  if (sub === "jpeg" || sub === "jpg") return "jpg";
  if (sub === "webp") return "webp";
  if (sub === "gif") return "gif";
  if (sub === "png") return "png";
  if (lower.startsWith("audio/")) {
    if (sub === "mpeg" || sub === "mp3") return "mp3";
    if (sub === "wav" || sub === "x-wav" || sub === "wave") return "wav";
    if (sub === "mp4" || sub === "m4a" || sub === "x-m4a") return "m4a";
    if (sub === "ogg" || sub === "opus") return "ogg";
    if (sub === "aac") return "aac";
    if (sub === "flac") return "flac";
    if (sub === "webm") return "webm";
    return "bin";
  }
  return lower.startsWith("image/") ? "png" : "bin";
}

interface DesktopPendingQuestionAction {
  kind: "question";
  requestId: string;
  toolCallId: string;
  stepIndex: number;
  trajectoryId?: string;
  title: string;
  questions: AskQuestionItem[];
}

interface DesktopPendingPermissionAction {
  kind: "permission";
  requestId: string;
  toolCallId: string;
  stepIndex: number;
  trajectoryId: string;
  title: string;
  interactionType: "runCommand" | "filePermission" | "permission" | "mcp" | "openBrowserUrl" | "readUrlContent" | "approvalInteraction";
  proposedCommandLine?: string;
  absolutePathUri?: string;
}

type DesktopPendingAction = DesktopPendingQuestionAction | DesktopPendingPermissionAction;

export type AntigravityDesktopMode = "request-review" | "auto" | "turbo";

const ANTIGRAVITY_DESKTOP_MODES: { value: AntigravityDesktopMode; name: string; description: string }[] = [
  { value: "request-review", name: "Request Review", description: "沙箱内自动执行，敏感操作前先确认" },
  { value: "auto", name: "Auto", description: "自动判断安全命令，高风险操作前先确认" },
  { value: "turbo", name: "Turbo", description: "无限制全自动执行，所有操作不再询问" },
];

function parseAntigravityDesktopMode(value: string | undefined): AntigravityDesktopMode | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "request-review" || normalized === "auto" || normalized === "turbo") {
    return normalized;
  }
  return undefined;
}

export function desktopModeFromPolicy(policy: string | undefined): AntigravityDesktopMode {
  if (!policy) return "request-review";
  if (/(?:eager|turbo|always_proceed)/i.test(policy)) return "turbo";
  if (/(?:^|_)auto$/i.test(policy.trim())) return "auto";
  return "request-review";
}

export function policyFromDesktopMode(mode: AntigravityDesktopMode): string {
  switch (mode) {
    case "turbo":
      return "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER";
    case "auto":
      return "CASCADE_COMMANDS_AUTO_EXECUTION_AUTO";
    case "request-review":
      return "CASCADE_COMMANDS_AUTO_EXECUTION_OFF";
  }
}

interface DesktopWatcher {
  timer: ReturnType<typeof setInterval>;
  tail: TranscriptTail;
  lastStepIndex: number;
  running: boolean;
  detached: boolean;
  pollingInteractions: boolean;
  trajectoryId?: string;
  pendingAction?: DesktopPendingAction;
  /** An ask_question at the end of the transcript that has no answer yet (kept until later lines arrive). */
  transcriptPending?: PendingDesktopAskQuestion;
  resolvedStepIndices: Set<number>;
  selectedModel?: string;
  selectedMode?: AntigravityDesktopMode;
  lastModelLabel?: string;
  goal?: SessionGoal | null;
  pendingClientMessages: { clientMessageId: string; texts: string[]; confirm?: () => void }[];
  /** When the phone last started a turn, until the desktop is first seen running it. */
  sentAt?: number;
  /** Sub-agent conversations (and theirs) whose work is shown under the call that spawned them. */
  children: Map<string, ChildFollow>;
  /** The mode the running turn was announced with. */
  turnMode?: TurnMode;
}

interface ChildFollow {
  id: string;
  /** The spawning call, as the parent session knows it (already namespaced for a nested sub-agent). */
  parentToolCallId: string;
  /** Prepended to the sub-agent's message and tool call ids: every conversation numbers its own steps from 0. */
  prefix: string;
  depth: number;
  /** Unset until the sub-agent's transcript exists; then read from its start. */
  tail?: TranscriptTail;
  running: boolean;
  /** The spawning call's detail, which the sub-agent's outcome is added to. */
  detail?: SubagentDetail;
  /** The call the spawning call itself is nested under (a sub-agent's sub-agent). */
  callParent?: string;
  /** The spawning call was made up from the app's records, not read from a transcript: its status is ours to settle. */
  synthetic?: boolean;
}

type SubagentDetail = Extract<ToolDetail, { type: "subagent" }>;

/** Teamwork orchestrators spawn workers/explorers/reviewers up to depth 5+; cap generously to avoid truncation. */
const MAX_SUBAGENT_DEPTH = 8;

function namespaced(update: SessionUpdate, prefix: string): SessionUpdate {
  const next = { ...update } as SessionUpdate & { messageId?: string; toolCallId?: string };
  if (typeof next.messageId === "string") next.messageId = `${prefix}${next.messageId}`;
  if (typeof next.toolCallId === "string") next.toolCallId = `${prefix}${next.toolCallId}`;
  return next;
}

/** The sub-agents a conversation's items start: their conversation and the call (in `prefix`'s id space) that started each. */
function spawnsIn(items: HistoryItem[], prefix: string): { childId: string; toolCallId: string; detail: SubagentDetail }[] {
  const found: { childId: string; toolCallId: string; detail: SubagentDetail }[] = [];
  for (const item of items) {
    for (const update of item.updates) {
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") continue;
      const detail = update.detail;
      if (detail?.type !== "subagent" || (detail.action ?? "spawn") !== "spawn" || !detail.nativeSessionId) continue;
      found.push({ childId: detail.nativeSessionId, toolCallId: `${prefix}${update.toolCallId}`, detail });
    }
  }
  return found;
}

/**
 * How a sub-agent that is not running ended, from what its own transcript did last. Only an
 * explicit sign says it was stopped or failed; an agent that went quiet after its work finished.
 */
export function antigravityChildOutcome(
  state: TranscriptParseState | undefined,
  killed: boolean,
  failure?: { at: number },
  stoppedAt?: number,
): "completed" | "failed" | "stopped" | undefined {
  if (failure && failure.at >= (state?.lastStepAt ?? 0)) return "failed";
  if (!state || state.lastStepIndex === undefined) return undefined;
  if (state.lastActivity === "error") return "failed";
  if (state.lastActivity === "cancelled") return "stopped";
  // Killed, or stopped by the app's restart, in the middle of its work (a call returned or a
  // message came in, and no reply followed).
  const cutOff = killed || (stoppedAt !== undefined && stoppedAt >= (state.lastStepAt ?? 0));
  if (cutOff && (state.lastActivity === "call" || state.lastActivity === "input" || state.openCalls)) return "stopped";
  return "completed";
}

/** The latest status (and what came with it) each tool call has in `items`. */
function finalToolStates(items: HistoryItem[]): Map<string, { status: string; parentToolCallId?: string; rawOutput?: unknown; detail?: ToolDetail }> {
  const states = new Map<string, { status: string; parentToolCallId?: string; rawOutput?: unknown; detail?: ToolDetail }>();
  for (const item of items) {
    for (const update of item.updates) {
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") continue;
      const known = states.get(update.toolCallId);
      states.set(update.toolCallId, {
        status: update.status ?? known?.status ?? "in_progress",
        parentToolCallId: update.parentToolCallId ?? known?.parentToolCallId,
        rawOutput: update.rawOutput ?? known?.rawOutput,
        detail: update.detail ?? known?.detail,
      });
    }
  }
  return states;
}

interface CascadeTrajectoryStepPayload {
  type?: string;
  status?: string;
  metadata?: {
    sourceTrajectoryStepInfo?: {
      trajectoryId?: string;
      stepIndex?: number;
      cascadeId?: string;
    };
    toolCall?: {
      id?: string;
      name?: string;
      argumentsJson?: string;
    };
  };
  askQuestion?: {
    questions?: unknown[];
    userResponse?: unknown;
  };
  runCommand?: {
    commandLine?: string;
    proposedCommandLine?: string;
    cwd?: string;
  };
  requestedInteraction?: {
    askQuestion?: Record<string, unknown>;
    runCommand?: { proposedCommandLine?: string; commandLine?: string };
    filePermission?: { absolutePathUri?: string; blockReason?: string };
    permission?: Record<string, unknown>;
    mcp?: Record<string, unknown>;
    openBrowserUrl?: { url?: string };
    readUrlContent?: { url?: string };
    approvalInteraction?: Record<string, unknown>;
  };
  completedInteractions?: unknown[];
}

interface DesktopRow {
  id: string;
  title: string;
  lastModified: number;
  workspaceUris: string;
  status: string;
  parent: string;
  killed: boolean;
  agentName: string;
  nestingDepth: number;
  source: string;
  appDataDir: string;
}

interface TrajectoryMetaEntry {
  parent?: string;
  root?: string;
  nestingDepth?: number;
  agentType?: string;
  role?: string;
  scriptName?: string;
  hidden?: boolean;
  sideQuestion?: boolean;
  killed?: boolean;
  source?: string;
  archived?: boolean;
}

interface DesktopSlashCommand {
  name: string;
  description: string;
  type?: string;
  info: Record<string, unknown>;
}

/** What the desktop app last chose for a conversation, read back from the language server. */
interface GeneratorInfo {
  model?: string;
  autoExecutionPolicy?: string;
  useAiCredits?: boolean;
}

const RUNNING_STATUSES = new Set(["CASCADE_RUN_STATUS_RUNNING", "CASCADE_RUN_STATUS_BUSY", "CASCADE_RUN_STATUS_CANCELING"]);
const GOAL_STOP = /^\/goal\s+(?:clear|stop|off|reset|none|cancel)\s*$/i;
const SLASH = /^\/([A-Za-z0-9_.:-]+)(?:\s+([\s\S]*))?$/;

function firstUserTitle(transcriptPath: string): string | undefined {
  // Only the head: the first request is near the top and transcripts grow to tens of MB.
  for (const line of readHead(transcriptPath, 256 * 1024).split("\n")) {
    if (!line.includes("USER_INPUT")) continue;
    try {
      const step = JSON.parse(line) as TranscriptStep;
      if (step.type !== "USER_INPUT" || typeof step.content !== "string") continue;
      const title = cleanAntigravityUserInput(step.content).split("\n")[0]?.slice(0, 100).trim();
      if (title) return title;
    } catch {
      // a line cut off by the head limit
    }
  }
  return undefined;
}

interface AntigravityRawQuotaWindow {
  label?: string;
  name?: string;
  windowType?: string;
  type?: string;
  duration?: string;
  windowDurationSeconds?: number;
  windowSeconds?: number;
  remainingFraction?: number;
  usedFraction?: number;
  remainingPercent?: number;
  usedPercent?: number;
  resetTime?: string | number;
  resetAt?: string | number;
  resetsAt?: string | number;
}

interface AntigravityRawQuotaInfo {
  remainingFraction?: number;
  resetTime?: string | number;
  resetAt?: string | number;
  weeklyRemainingFraction?: number;
  weeklyResetTime?: string | number;
  shortTermRemainingFraction?: number;
  shortTermResetTime?: string | number;
  fiveHourRemainingFraction?: number;
  fiveHourResetTime?: string | number;
  windows?: AntigravityRawQuotaWindow[];
  quotaWindows?: AntigravityRawQuotaWindow[];
  limits?: AntigravityRawQuotaWindow[];
}

interface AntigravityClientModelConfig {
  label?: string;
  modelOrAlias?: { model?: string; alias?: string };
  tagTitle?: string;
  description?: string;
  tooltip?: string;
  infoText?: string;
  isRecommended?: boolean;
  maxInputTokens?: number;
  contextWindow?: number;
  maxContextLength?: number;
  maxContextTokens?: number;
  tokenLimit?: number;
  quotaInfo?: AntigravityRawQuotaInfo;
}

interface AntigravityModelConfigPayload {
  clientModelConfigs?: AntigravityClientModelConfig[];
  clientModelSorts?: {
    name?: string;
    groups?: { modelLabels?: string[] }[];
  }[];
  defaultOverrideModelConfig?: {
    modelOrAlias?: { model?: string; alias?: string };
  };
  quotaGroups?: unknown[];
  modelQuotaGroups?: unknown[];
  quotaBuckets?: unknown[];
}

function clampFraction(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(1, Math.max(0, value));
}

function normalizeResetAt(raw: unknown): string | number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function classifyAntigravityQuotaPool(label: string, modelId?: string): string {
  const haystack = `${label} ${modelId ?? ""}`.toLowerCase();
  if (/\bclaude\b|opus|sonnet|haiku|\bgpt\b|openai|\bo[134](?:\b|-)/.test(haystack)) {
    return "Claude and GPT models";
  }
  if (/gemini|neon|carbon|helium|hydrogen|gemma|orchestrator/.test(haystack)) {
    return "Gemini Models";
  }
  return "Other Models";
}

function inferWindowLabel(
  explicitLabel: string | undefined,
  resetAt: string | number | undefined,
  windowSeconds: number | undefined,
  nowMs: number,
): string {
  const raw = explicitLabel?.trim();
  if (raw) {
    const low = raw.toLowerCase();
    if (low.includes("week") || low.includes("7d") || low.includes("7 day")) return "Weekly limit";
    if (low.includes("5h") || low.includes("5 h") || low.includes("five") || low.includes("short")) return "5h limit";
    return raw;
  }
  if (typeof windowSeconds === "number" && Number.isFinite(windowSeconds) && windowSeconds > 0) {
    if (windowSeconds >= 6 * 24 * 3600) return "Weekly limit";
    if (windowSeconds >= 3600) return `${Math.round(windowSeconds / 3600)}h limit`;
    return `${Math.max(1, Math.round(windowSeconds / 60))}m limit`;
  }
  if (resetAt !== undefined) {
    const resetMs = typeof resetAt === "number" ? resetAt : Date.parse(resetAt);
    if (Number.isFinite(resetMs)) {
      const diffHours = (resetMs - nowMs) / 3_600_000;
      if (diffHours > 12) return "Weekly limit";
      if (diffHours > 0) return "5h limit";
    }
  }
  return "5h limit";
}

function parseRawQuotaWindow(raw: AntigravityRawQuotaWindow, nowMs: number): ModelQuotaWindow | undefined {
  const remaining =
    clampFraction(raw.remainingFraction) ??
    (typeof raw.usedFraction === "number" && Number.isFinite(raw.usedFraction)
      ? clampFraction(1 - raw.usedFraction)
      : undefined) ??
    (typeof raw.remainingPercent === "number" && Number.isFinite(raw.remainingPercent)
      ? clampFraction(raw.remainingPercent / 100)
      : undefined) ??
    (typeof raw.usedPercent === "number" && Number.isFinite(raw.usedPercent)
      ? clampFraction(1 - raw.usedPercent / 100)
      : undefined);
  if (remaining === undefined) return undefined;
  const resetAt = normalizeResetAt(raw.resetTime ?? raw.resetAt ?? raw.resetsAt);
  const label = inferWindowLabel(
    raw.label ?? raw.name ?? raw.windowType ?? raw.type ?? raw.duration,
    resetAt,
    raw.windowDurationSeconds ?? raw.windowSeconds,
    nowMs,
  );
  return {
    label,
    remainingFraction: remaining,
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

function quotaWindowRank(label: string): number {
  const low = label.toLowerCase();
  if (low.includes("week")) return 0;
  if (low.includes("day") || low.includes("24h")) return 1;
  if (low.includes("5h") || low.includes("hour")) return 2;
  return 3;
}

function quotaPoolRank(label: string): number {
  const low = label.toLowerCase();
  if (low.includes("gemini")) return 0;
  if (low.includes("claude") || low.includes("gpt")) return 1;
  return 2;
}

/**
 * Extracts grouped quota windows (e.g. `Gemini Models` / `Claude and GPT models` with
 * `Weekly limit` & `5h limit`) from Antigravity's `GetCascadeModelConfigData` and
 * `GetUserStatus` responses. Gracefully ignores unknown or missing fields.
 */
export function extractAntigravityQuotas(
  configData: AntigravityModelConfigPayload | undefined,
  userStatusData: Record<string, unknown> | undefined,
  nowMs = Date.now(),
): ModelQuotaGroup[] {
  const pools = new Map<string, Map<string, ModelQuotaWindow>>();

  const recordWindow = (poolLabel: string, win: ModelQuotaWindow) => {
    let byLabel = pools.get(poolLabel);
    if (!byLabel) {
      byLabel = new Map();
      pools.set(poolLabel, byLabel);
    }
    const existing = byLabel.get(win.label);
    if (!existing) {
      byLabel.set(win.label, win);
      return;
    }
    // Keep the most conservative remaining fraction and preserve a reset timestamp when present.
    byLabel.set(win.label, {
      label: win.label,
      remainingFraction: Math.min(existing.remainingFraction, win.remainingFraction),
      ...(win.resetAt !== undefined ? { resetAt: win.resetAt } : existing.resetAt !== undefined ? { resetAt: existing.resetAt } : {}),
    });
  };

  const ingestStructuredGroupList = (groups: unknown) => {
    if (!Array.isArray(groups)) return;
    for (const rawGroup of groups) {
      if (!rawGroup || typeof rawGroup !== "object") continue;
      const g = rawGroup as Record<string, unknown>;
      const label =
        (typeof g.label === "string" && g.label.trim()) ||
        (typeof g.name === "string" && g.name.trim()) ||
        (typeof g.displayName === "string" && g.displayName.trim()) ||
        (typeof g.poolName === "string" && g.poolName.trim()) ||
        undefined;
      if (!label) continue;
      const rawWindows = g.windows ?? g.quotaWindows ?? g.limits ?? g.buckets;
      if (Array.isArray(rawWindows)) {
        for (const w of rawWindows) {
          if (!w || typeof w !== "object") continue;
          const parsed = parseRawQuotaWindow(w as AntigravityRawQuotaWindow, nowMs);
          if (parsed) recordWindow(label, parsed);
        }
      } else {
        const single = parseRawQuotaWindow(g as AntigravityRawQuotaWindow, nowMs);
        if (single) recordWindow(label, single);
      }
    }
  };

  const ingestModelConfigs = (configs: unknown) => {
    if (!Array.isArray(configs)) return;
    for (const raw of configs) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as AntigravityClientModelConfig;
      const quota = entry.quotaInfo;
      if (!quota || typeof quota !== "object") continue;
      const label = entry.label?.trim() ?? "";
      const modelId = entry.modelOrAlias?.model ?? entry.modelOrAlias?.alias;
      if (!label && !modelId) continue;
      const pool = classifyAntigravityQuotaPool(label, modelId);

      const nested = quota.windows ?? quota.quotaWindows ?? quota.limits;
      if (Array.isArray(nested) && nested.length > 0) {
        for (const w of nested) {
          if (!w || typeof w !== "object") continue;
          const parsed = parseRawQuotaWindow(w, nowMs);
          if (parsed) recordWindow(pool, parsed);
        }
      }

      const weekly = clampFraction(quota.weeklyRemainingFraction);
      if (weekly !== undefined) {
        const resetAt = normalizeResetAt(quota.weeklyResetTime);
        recordWindow(pool, {
          label: "Weekly limit",
          remainingFraction: weekly,
          ...(resetAt !== undefined ? { resetAt } : {}),
        });
      }

      const shortTerm = clampFraction(
        quota.shortTermRemainingFraction ?? quota.fiveHourRemainingFraction,
      );
      if (shortTerm !== undefined) {
        const resetAt = normalizeResetAt(quota.shortTermResetTime ?? quota.fiveHourResetTime);
        recordWindow(pool, {
          label: "5h limit",
          remainingFraction: shortTerm,
          ...(resetAt !== undefined ? { resetAt } : {}),
        });
      }

      const remaining = clampFraction(quota.remainingFraction);
      if (remaining !== undefined) {
        const resetAt = normalizeResetAt(quota.resetTime ?? quota.resetAt);
        const winLabel = inferWindowLabel(undefined, resetAt, undefined, nowMs);
        recordWindow(pool, {
          label: winLabel,
          remainingFraction: remaining,
          ...(resetAt !== undefined ? { resetAt } : {}),
        });
      }
    }
  };

  ingestStructuredGroupList(configData?.quotaGroups ?? configData?.modelQuotaGroups ?? configData?.quotaBuckets);
  ingestModelConfigs(configData?.clientModelConfigs);

  const userStatus =
    userStatusData && typeof userStatusData.userStatus === "object" && userStatusData.userStatus
      ? (userStatusData.userStatus as Record<string, unknown>)
      : userStatusData;
  if (userStatus && typeof userStatus === "object") {
    ingestStructuredGroupList(
      userStatus.quotaGroups ??
        userStatus.modelQuotaGroups ??
        userStatus.quotaBuckets ??
        userStatus.modelQuotas ??
        userStatus.rateLimits,
    );
    const cascadeData = userStatus.cascadeModelConfigData;
    if (cascadeData && typeof cascadeData === "object") {
      const cd = cascadeData as AntigravityModelConfigPayload;
      ingestStructuredGroupList(cd.quotaGroups ?? cd.modelQuotaGroups ?? cd.quotaBuckets);
      ingestModelConfigs(cd.clientModelConfigs);
    }
  }

  return [...pools.entries()]
    .sort(([a], [b]) => quotaPoolRank(a) - quotaPoolRank(b))
    .map(([label, windowsMap]) => ({
      label,
      windows: [...windowsMap.values()].sort(
        (a, b) => quotaWindowRank(a.label) - quotaWindowRank(b.label),
      ),
    }))
    .filter((group) => group.windows.length > 0);
}

/**
 * Specialized driver for Google Antigravity:
 * - Drives `agy_acp_server.par` / `agy-acp` over ACP when installed.
 * - Also discovers and interacts with Antigravity Desktop (`/Applications/Antigravity.app`,
 *   `~/.gemini/antigravity/conversation_summaries.db`, `brain/<id>/.system_generated/logs/transcript_full.jsonl`,
 *   and its local `language_server` Connect-RPC service) so users with only the Desktop app
 *   get full session visibility, history, Goal Mode, slash commands and skills, image messaging,
 *   user questions/permissions, model selection, steering, fork, rename, archive and delete.
 */
export class AntigravityDriver extends AcpDriver {
  private desktopMode = false;
  private desktopDegraded = false;
  private desktopSummaryTimer?: ReturnType<typeof setInterval>;
  /** Changes to the desktop app's data since its last look (see desktopSummaryDue). */
  private readonly desktopChanges = new DiscoveryWatcher();
  private desktopSummaryAt = 0;
  private desktopDataDir?: string;
  /** The state last reported to the host for each desktop conversation. */
  private readonly desktopSessionStates = new Map<string, "running" | "waiting" | "idle">();
  private readonly desktopWatchers = new Map<string, DesktopWatcher>();
  /** Conversations a device has open: their watchers outlive the turn. */
  private readonly watchedSessions = new Set<string>();
  private desktopModelsCache?: {
    at: number;
    models: { value: string; name: string; description?: string; badge?: string }[];
  };
  private desktopQuotasCache?: { at: number; quotas: ModelQuotaGroup[] };
  /** True once this host process has hydrated persisted desktop models/quotas from `agent_state`. */
  private desktopModelsHydrated = false;
  /** True once this host process has fetched live desktop models/quotas from a running language server. */
  private desktopModelsLiveInSession = false;
  private lastPersistedDesktopModelsJson?: string;
  private desktopModelsInflight?: {
    launch: boolean;
    promise: Promise<{
      models: { value: string; name: string; description?: string; badge?: string }[];
      quotas: ModelQuotaGroup[];
      cached: boolean;
      cachedAt?: number;
      canLaunch: boolean;
    }>;
  };
  private readonly desktopModelContextWindows = new Map<string, number>();
  private desktopDefaultModel?: string;
  private desktopRowsCache?: { at: number; rows: Map<string, DesktopRow>; parentById: Map<string, string> };
  private readonly slashCache = new Map<string, { at: number; commands: DesktopSlashCommand[] }>();
  private readonly generatorCache = new Map<string, { at: number; info: Promise<GeneratorInfo> }>();
  private trajectoryMetaCache?: { at: number; archivedIds: string[]; entries: Map<string, TrajectoryMetaEntry> };
  private readonly untitledCache = new Map<string, { mtimeMs: number; title?: string }>();
  private readonly sideRunner: AgySideRunner;
  /** What the ACP server's own `session/list` named. */
  private readonly listedByAcp: ListedSessions;
  /** The ACP server lists sessions the desktop's data doesn't have: it keeps them somewhere this driver doesn't read. */
  private acpStoresElsewhere = false;
  private readonly unrecognisedMarks = new Set<string>();
  /** Conversations unarchived from LinkShell that the app's search index still shows archived. */
  private readonly unarchivedHere = new Set<string>();

  constructor(options: { env?: NodeJS.ProcessEnv; hostVersion: string }) {
    const listed = new ListedSessions();
    super({ ...antigravitySpec(), adapter: () => ({ listPass: (whole) => listed.pass(whole) }) }, options);
    this.listedByAcp = listed;
    this.sideRunner = new AgySideRunner(
      () => resolveAgyBinary(this.env),
      () => this.env,
      (message) => this.host?.log(message),
    );
  }

  protected override hasSide(): boolean {
    return this.sideRunner.available();
  }

  protected override fallbackContextWindow(model: string | undefined): number | undefined {
    return antigravityContextWindow(model, this.desktopModelContextWindows);
  }

  override async sideAsk(nativeId: string, request: SideRequest, out: SideOutput, signal: AbortSignal): Promise<void> {
    if (!this.hasSide()) throw RpcError.app("not_supported", "Antigravity 旁支对话需要安装 agy CLI");
    await this.sideRunner.ask(nativeId, request, out, signal);
  }

  async sideClose(nativeId: string, sideId: string): Promise<void> {
    await this.sideRunner.close(nativeId, sideId);
  }

  protected override get env(): NodeJS.ProcessEnv {
    const resolved = resolveAntigravityLaunch(this.options.env ?? process.env);
    return {
      ...(this.options.env ?? process.env),
      ...this.spec.env,
      ...resolved?.env,
    };
  }

  /**
   * The desktop app takes messages mid-turn (its message_delivery hook hands them
   * to the running turn), forks at any reply, and its transcript is the history.
   */
  override get behavior(): DriverBehavior {
    if (!this.desktopMode) return super.behavior;
    return {
      desktop: this.spec.tier,
      history: "native-snapshot",
      turnCompletion: "native-events",
      busyInput: "concurrent-prompt",
      fork: "native-turn",
      detach: "local-only",
    };
  }

  private desktop(): ResolvedAntigravityDesktop | undefined {
    return resolveAntigravityDesktop(this.options.env ?? process.env);
  }

  private async languageServer(force = false): Promise<LanguageServerConnection | undefined> {
    return findRunningLanguageServer(this.desktop(), force ? { force: true } : undefined);
  }

  private canAutoLaunchDesktop(): boolean {
    if (antigravityDesktopBreaker.isOpen()) return false;
    const env = this.options.env ?? process.env;
    if (env.LINKSHELL_NO_AUTO_LAUNCH_ANTIGRAVITY === "1") return false;
    return Boolean(this.desktop()?.appPath);
  }

  private async launchLanguageServer(): Promise<LanguageServerConnection | undefined> {
    if (antigravityDesktopBreaker.isOpen()) return undefined;
    const env = this.options.env ?? process.env;
    const { conn } = await ensureDesktopLanguageServer(
      this.desktop(),
      env,
      (message) => this.host?.log(message),
    );
    return conn;
  }

  private hydrateDesktopModelsCache(): void {
    if (this.desktopModelsHydrated) return;
    this.desktopModelsHydrated = true;
    try {
      const raw = this.host?.agentState?.(this.id).get(DESKTOP_MODELS_STATE_KEY);
      if (!raw) return;
      const parsed = persistedDesktopModelsSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      const data = parsed.data;
      if (!this.desktopModelsCache && data.models.length > 0) {
        this.desktopModelsCache = { at: data.at, models: data.models };
      }
      if (!this.desktopQuotasCache && data.quotas && data.quotas.length > 0) {
        this.desktopQuotasCache = { at: data.quotasAt ?? data.at, quotas: data.quotas };
      }
      if (!this.desktopDefaultModel && data.defaultModel) {
        this.desktopDefaultModel = data.defaultModel;
      }
      if (data.contextWindows) {
        for (const [key, tokens] of Object.entries(data.contextWindows)) {
          this.desktopModelContextWindows.set(key, tokens);
          this.desktopModelContextWindows.set(key.toLowerCase(), tokens);
        }
        for (const entry of data.models) {
          const tokens = data.contextWindows[entry.value];
          if (tokens) {
            this.desktopModelContextWindows.set(entry.name, tokens);
            this.desktopModelContextWindows.set(entry.name.toLowerCase(), tokens);
          }
        }
      }
      this.lastPersistedDesktopModelsJson = raw;
    } catch {
      // Corrupt or unreadable cache: ignore and overwrite on next live fetch.
    }
  }

  private persistDesktopModelsCache(): void {
    const modelsEntry = this.desktopModelsCache;
    if (!modelsEntry?.models.length) return;
    const contextWindows: Record<string, number> = {};
    for (const model of modelsEntry.models) {
      const tokens = this.desktopModelContextWindows.get(model.value);
      if (typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0) {
        contextWindows[model.value] = Math.trunc(tokens);
      }
    }
    const payload = {
      at: modelsEntry.at,
      models: modelsEntry.models,
      ...(this.desktopQuotasCache?.quotas.length
        ? { quotas: this.desktopQuotasCache.quotas, quotasAt: this.desktopQuotasCache.at }
        : {}),
      ...(this.desktopDefaultModel ? { defaultModel: this.desktopDefaultModel } : {}),
      ...(Object.keys(contextWindows).length > 0 ? { contextWindows } : {}),
    };
    try {
      const serialized = JSON.stringify(payload);
      if (serialized === this.lastPersistedDesktopModelsJson) return;
      this.host?.agentState?.(this.id).set(DESKTOP_MODELS_STATE_KEY, serialized);
      this.lastPersistedDesktopModelsJson = serialized;
    } catch {
      // Persistence failure never blocks model listing.
    }
  }

  private refreshWatchedDesktopConfigs(): void {
    for (const [nativeId, watcher] of this.desktopWatchers) {
      void this.emitDesktopConfig(nativeId, watcher.selectedModel, watcher.selectedMode).catch(() => {});
    }
  }

  private async requireConnection(action = "继续"): Promise<LanguageServerConnection> {
    if (antigravityDesktopBreaker.isOpen()) {
      this.degradeDesktopIntegration("desktop circuit breaker open");
      throw RpcError.app(
        "agent_unavailable",
        `Antigravity 桌面端内部接口异常已暂时降级，请稍后重试或改用 ACP 模式${action}`,
      );
    }
    const env = this.options.env ?? process.env;
    const { conn, autoLaunchAttempted } = await ensureDesktopLanguageServer(
      this.desktop(),
      env,
      (message) => this.host?.log(message),
    );
    if (!conn) {
      throw RpcError.app(
        "agent_unavailable",
        autoLaunchAttempted
          ? `自动启动 Antigravity 桌面端超时，请先在电脑上手动打开 Antigravity，再${action}`
          : `请先在电脑上打开 Antigravity 桌面端应用，再${action}`,
      );
    }
    return conn;
  }

  private isDesktopSession(nativeId: string): boolean {
    if (antigravityDesktopBreaker.isOpen() && !this.desktopWatchers.has(nativeId)) return false;
    if (this.desktopMode || this.desktopWatchers.has(nativeId)) return true;
    const transcriptPath = this.transcriptPathFor(nativeId);
    return Boolean(transcriptPath && existsSync(transcriptPath));
  }

  /** Degrades cleanly out of undocumented desktop integration into ACP-only mode when upstream schema drifts. */
  private degradeDesktopIntegration(reason: string): void {
    this.host?.log(`[antigravity] desktop integration degraded (${reason}); switching to ACP-only mode`);
    // Keep desktopSummaryTimer alive (it no-ops while the circuit breaker is open) so desktop mode
    // can probe and recover automatically once the cooldown elapses.
    this.desktopDegraded = true;
    this.desktopRowsCache = undefined;
    if (!this.desktopMode) return;
    this.desktopMode = false;
    const resolved = resolveAntigravityLaunch(this.options.env ?? process.env);
    if (resolved) {
      this.spec.command = resolved.command;
      this.spec.args = resolved.args;
      void super.boot().catch(() => {});
    }
  }

  /** Every conversation row, read at most every two seconds however many watchers ask. */
  private desktopRows(): Map<string, DesktopRow> | undefined {
    if (antigravityDesktopBreaker.isOpen()) return undefined;
    if (this.desktopRowsCache && Date.now() - this.desktopRowsCache.at < 2000) return this.desktopRowsCache.rows;
    const desktop = this.desktop();
    if (!desktop) return undefined;
    const dbPath = join(desktop.dataDir, "conversation_summaries.db");
    if (!existsSync(dbPath)) return undefined;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
      const schemaCheck = verifySqliteTableColumns(
        db,
        "conversation_summaries",
        CONVERSATION_SUMMARIES_COLUMNS,
        ANTIGRAVITY_DESKTOP_INTEGRATION,
      );
      if (!schemaCheck.ok) {
        if (/database is locked|SQLITE_BUSY/i.test(schemaCheck.reason)) {
          // Transient SQLite write lock from Antigravity Desktop is not a schema drift.
          return this.desktopRowsCache?.rows;
        }
        const drift = new PrivateBoundaryError(
          "schema_drift",
          ANTIGRAVITY_DESKTOP_INTEGRATION,
          `[${ANTIGRAVITY_DESKTOP_INTEGRATION}] conversation_summaries.db schema drift: ${schemaCheck.reason}`,
          schemaCheck.missing.join(","),
        );
        antigravityDesktopBreaker.recordFailure(drift, { tripImmediately: true });
        this.degradeDesktopIntegration(schemaCheck.reason);
        return undefined;
      }
      const tableColumns = new Set(
        (db.prepare(`PRAGMA table_info(conversation_summaries)`).all() as { name?: string }[])
          .map((col) => col.name)
          .filter((name): name is string => Boolean(name)),
      );
      const selectCols = [
        "conversation_id",
        "title",
        "last_modified_time",
        "workspace_uris",
        "status",
        "parent_conversation_id",
        "killed",
        ...(tableColumns.has("agent_name") ? ["agent_name"] : []),
        ...(tableColumns.has("nesting_depth") ? ["nesting_depth"] : []),
        ...(tableColumns.has("source") ? ["source"] : []),
        ...(tableColumns.has("app_data_dir") ? ["app_data_dir"] : []),
      ];
      const rawRows = db
        .prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries`)
        .all();
      const rows = parseWithBoundary(
        z.array(conversationSummaryRowSchema),
        rawRows,
        ANTIGRAVITY_DESKTOP_INTEGRATION,
        "conversation_summaries rows",
      );
      const parentById = new Map<string, string>();
      try {
        const hasParentsTable = Boolean(
          db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents'`).get(),
        );
        if (hasParentsTable) {
          const parentRows = db.prepare(`SELECT conversation_id, parent_id FROM conversation_parents`).all() as {
            conversation_id?: string;
            parent_id?: string;
          }[];
          for (const pr of parentRows) {
            if (typeof pr.conversation_id === "string" && pr.conversation_id && typeof pr.parent_id === "string" && pr.parent_id) {
              parentById.set(pr.conversation_id, pr.parent_id);
            }
          }
        }
      } catch {
        // Optional auxiliary table on newer Antigravity builds.
      }
      const map = new Map<string, DesktopRow>();
      for (const row of rows) {
        if (!row.conversation_id) continue;
        const lastModified = summaryTime(row.last_modified_time);
        const nestingRaw = row.nesting_depth;
        const nestingDepth =
          typeof nestingRaw === "number"
            ? nestingRaw
            : typeof nestingRaw === "string"
              ? Number(nestingRaw) || 0
              : 0;
        const parent = row.parent_conversation_id?.trim() || parentById.get(row.conversation_id) || "";
        if (parent && !parentById.has(row.conversation_id)) {
          parentById.set(row.conversation_id, parent);
        }
        map.set(row.conversation_id, {
          id: row.conversation_id,
          title: row.title?.trim() ?? "",
          lastModified,
          workspaceUris: row.workspace_uris ?? "",
          status: row.status ?? "",
          parent,
          killed: Boolean(row.killed),
          agentName: row.agent_name?.trim() ?? "",
          nestingDepth,
          source: row.source?.trim() ?? "",
          appDataDir: row.app_data_dir?.trim() ?? "",
        });
      }
      this.desktopRowsCache = { at: Date.now(), rows: map, parentById };
      antigravityDesktopBreaker.recordSuccess();
      if (this.desktopDegraded) {
        this.desktopDegraded = false;
        this.desktopMode = true;
      }
      return map;
    } catch (error) {
      if (isPrivateBoundaryError(error)) {
        antigravityDesktopBreaker.recordFailure(error, { tripImmediately: true });
        this.degradeDesktopIntegration(error.message);
        return undefined;
      }
      // locked or mid-migration: keep the last good read
      return this.desktopRowsCache?.rows;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
    }
  }

  /**
   * `excluded`: the app's records say the conversation is not a top-level
   * desktop session: a subagent (Boost/Teamwork/Swarm/research/browser), a
   * `run_workflow` hidden workflow agent, a side-question cascade
   * (`conversation_parents` / `sideQuestionCascadeIds`), a killed conversation,
   * or one of `agy`'s. `unrecognised`: its row names an app in values this
   * code has never seen, which is no ground for either answer.
   */
  private desktopConversationKind(nativeId: string, row?: DesktopRow): "top" | "excluded" | "unrecognised" {
    if (this.sideRunner.isHiddenSideSession(nativeId)) return "excluded";
    const resolved = row ?? this.desktopRowsCache?.rows.get(nativeId);
    let unrecognised = false;
    if (resolved) {
      if (resolved.killed || resolved.parent || resolved.nestingDepth > 0 || resolved.agentName) return "excluded";
      const dataDir = this.desktop()?.dataDir;
      const app = conversationApp(resolved.source, resolved.appDataDir, dataDir ? basename(dataDir) : undefined);
      if (app === "cli") return "excluded";
      if (app === "unrecognised") {
        unrecognised = true;
        const marks = `source=${resolved.source} app_data_dir=${resolved.appDataDir}`;
        if (!this.unrecognisedMarks.has(marks)) {
          this.unrecognisedMarks.add(marks);
          this.host?.log(`[antigravity] conversation_summaries.db marks conversations with ${marks}, which this version doesn't know: they are neither hidden nor restored`);
        }
      }
    }
    if (this.desktopRowsCache?.parentById.has(nativeId)) return "excluded";
    const meta = this.trajectoryMetaCache?.entries.get(nativeId);
    if (meta) {
      if (meta.killed || meta.hidden || meta.sideQuestion) return "excluded";
      if (meta.parent) return "excluded";
      if (meta.root && meta.root !== nativeId) return "excluded";
      if ((meta.nestingDepth ?? 0) > 0) return "excluded";
      if (meta.agentType || meta.role) return "excluded";
      if (meta.source === "CORTEX_TRAJECTORY_SOURCE_CLI") return "excluded";
    }
    return unrecognised ? "unrecognised" : "top";
  }

  /** Whether a conversation must NOT appear as a top-level session. One of an unrecognised kind is not kept out. */
  private isNonTopLevelDesktopConversation(nativeId: string, row?: DesktopRow): boolean {
    return this.desktopConversationKind(nativeId, row) === "excluded";
  }

  private parentOfDesktopConversation(nativeId: string): string | undefined {
    const rows = this.desktopRows();
    return (
      rows?.get(nativeId)?.parent ||
      this.desktopRowsCache?.parentById.get(nativeId) ||
      this.trajectoryMetaCache?.entries.get(nativeId)?.parent ||
      undefined
    );
  }

  /**
   * `missing` takes the app's records saying so: a row that marks the
   * conversation a child, killed or `agy`'s, or a readable database without
   * its row beside a `brain/` without its folder. Everything short of that
   * (no data folder, a database that is absent, locked, empty or of another
   * schema, no `brain/`, a row without its folder, values never seen) is a
   * layout this code doesn't know, and says `unknown`.
   */
  protected override sessionInStorage(nativeId: string, _cwd: string): NativeSessionAvailability {
    // A side conversation is one LinkShell made and hides.
    if (this.sideRunner.isHiddenSideSession(nativeId)) return "missing";
    const held = this.sessions.has(nativeId) || this.desktopWatchers.has(nativeId);
    const listed = this.listedByAcp.has(nativeId);
    const desktop = this.desktop();
    const rows = desktop ? this.desktopRows() : undefined;
    // Reading the rows opens the breaker on a schema it doesn't expect; while it is open nothing the desktop keeps is evidence.
    if (!desktop || antigravityDesktopBreaker.isOpen()) return held || listed ? "available" : "unknown";
    const row = rows?.get(nativeId);
    const kind = this.desktopConversationKind(nativeId, row);
    if (kind === "excluded") {
      if (this.desktopWatchers.has(nativeId)) {
        this.stopWatching(nativeId);
        this.desktopSessionStates.delete(nativeId);
      }
      return "missing";
    }
    if (held || listed) return "available";
    // Without the rows a folder in brain/ can't be told from a subagent's, which has one too.
    if (kind === "unrecognised" || !rows) return "unknown";
    const brain = join(desktop.dataDir, "brain");
    if (existsSync(join(brain, nativeId))) return "available";
    if (row || rows.size === 0 || !isDirectory(brain) || this.acpStoresElsewhere) return "unknown";
    return "missing";
  }

  protected override questionMapper(method: string, params: unknown): AcpQuestionMapper | undefined {
    return antigravityInteraction(method, params) ?? super.questionMapper(method, params);
  }

  override async authStatus(): Promise<AgentAuth> {
    const base = await super.authStatus();
    if (base.state !== "unknown") return base;
    const desktop = this.desktop();
    if (desktop && (existsSync(join(desktop.dataDir, "antigravity_state.pbtxt")) || existsSync(join(desktop.dataDir, "conversation_summaries.db")))) {
      return { state: "ok", method: "antigravity-desktop" };
    }
    return base;
  }

  protected override async detectVersion(): Promise<string | undefined> {
    const env = this.options.env ?? process.env;
    const resolved = resolveAntigravityLaunch(env);
    if (resolved) {
      this.desktopMode = false;
      this.spec.command = resolved.command;
      this.spec.args = resolved.args;
      return resolved.version;
    }
    const desktop = resolveAntigravityDesktop(env);
    if (desktop) {
      this.desktopMode = true;
      return desktop.version;
    }
    return undefined;
  }

  /**
   * Reports conversations that started or stopped on the desktop. A running one
   * is followed (attached), and from then on its watcher reports its turns.
   */
  private syncDesktopSummaries(): void {
    if (antigravityDesktopBreaker.isOpen()) return;
    // Keeps languageServerSeen() and live trajectory parent/hidden metadata current.
    void this.languageServer().then((conn) => {
      if (!conn) return;
      void this.refreshTrajectoryMeta(conn, 15_000);
      this.hydrateDesktopModelsCache();
      if (
        !this.desktopModelsInflight &&
        (!this.desktopModelsLiveInSession ||
          !this.desktopModelsCache?.models.length ||
          Date.now() - this.desktopModelsCache.at >= 10 * 60_000)
      ) {
        void this.loadDesktopModelsAndQuotas({ forceRefresh: false, launchIfNeeded: false }).catch(() => {});
      }
    });
    const rows = this.desktopRows();
    // Stop following a tracked session that turns out to be a child, hidden workflow agent, or CLI row.
    // The host is not told to remove it (that deletes it for good, on a reading that may change back):
    // it asks nativeSessionAvailability, hides it on "missing", and shows it again if the records change.
    if (rows || this.trajectoryMetaCache) {
      const tracked = new Set([...this.desktopWatchers.keys(), ...this.desktopSessionStates.keys()]);
      for (const id of tracked) {
        if (this.isNonTopLevelDesktopConversation(id, rows?.get(id))) {
          const followed = this.desktopWatchers.has(id);
          this.stopWatching(id);
          this.desktopSessionStates.delete(id);
          if (followed) this.host?.detached(this.id, id);
        }
      }
    }
    for (const s of this.listDesktopSessions(30)) {
      const watcher = this.desktopWatchers.get(s.nativeId);
      const next: "running" | "waiting" | "idle" = s.state === "running" || s.state === "waiting" ? s.state : "idle";
      const prev = this.desktopSessionStates.get(s.nativeId);
      if (prev === next) continue;
      this.desktopSessionStates.set(s.nativeId, next);
      // The first look only records where things stand; an idle conversation has nothing to say.
      if (prev === undefined && next === "idle") continue;
      this.host?.sessionSeen(this.id, { ...s, state: next });
      if (watcher) continue;
      if (next !== "idle") {
        void this.host?.follow(this.id, s.nativeId).catch(() => {});
      } else {
        this.host?.update(this.id, s.nativeId, { sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" });
        this.host?.update(this.id, s.nativeId, { sessionUpdate: "ls_status", state: "idle", turnActive: false });
      }
    }
  }

  protected override async boot(): Promise<void> {
    antigravityBoundaryLog = (message) => this.host?.log(message);
    const env = this.options.env ?? process.env;
    const resolved = resolveAntigravityLaunch(env);
    if (resolved) {
      this.desktopMode = false;
      this.spec.command = resolved.command;
      this.spec.args = resolved.args;
      await super.boot();
      return;
    }
    const desktop = antigravityDesktopBreaker.isOpen() ? undefined : resolveAntigravityDesktop(env);
    if (desktop) {
      this.desktopMode = true;
      this.desktopDataDir = desktop.dataDir;
      this.hydrateDesktopModelsCache();
      this.capabilityState = {
        ...this.capabilityState,
        permissions: true,
        images: true,
        audio: true,
        embeddedContext: true,
        models: true,
        modes: true,
      };
      this.current = { installed: true, version: desktop.version };
      if (!this.desktopSummaryTimer) {
        this.desktopSummaryTimer = setInterval(() => {
          if (this.desktopSummaryDue()) this.syncDesktopSummaries();
        }, 2500);
        this.desktopSummaryTimer.unref?.();
      }
      return;
    }
    await super.boot();
  }

  /**
   * The desktop app's data folder: its conversation index and each
   * conversation's folder. Reading the index writes its `-shm` (this host's
   * own reads among them), which says nothing.
   */
  override discoveryWatch(): DiscoveryWatch[] | undefined {
    // (The folder found at boot: resolving the desktop again reads the app's files, every 5 s at most.)
    const dir = this.desktopMode && !antigravityDesktopBreaker.isOpen() ? this.desktopDataDir : undefined;
    return dir ? [{ dir, relevant: (file) => !file.endsWith("-shm") }] : undefined;
  }

  /**
   * Whether the 2.5 s look at the desktop app is needed now: its data changed,
   * a conversation it shows is in a turn (a turn ends by time too: the app
   * quits, a transcript goes quiet) or one is followed, or ten minutes passed
   * (the model list and quotas are read again at that age).
   */
  private desktopSummaryDue(): boolean {
    this.desktopChanges.finished("desktop", this.desktopWatchers.size > 0 || [...this.desktopSessionStates.values()].some((state) => state !== "idle"));
    const now = Date.now();
    if (!this.desktopChanges.due("desktop", this.discoveryWatch()) && now - this.desktopSummaryAt < 10 * 60_000) return false;
    this.desktopChanges.started("desktop");
    this.desktopSummaryAt = now;
    return true;
  }

  override async stop(): Promise<void> {
    if (this.desktopSummaryTimer) {
      clearInterval(this.desktopSummaryTimer);
      this.desktopSummaryTimer = undefined;
    }
    this.desktopChanges.close();
    for (const watcher of this.desktopWatchers.values()) clearInterval(watcher.timer);
    this.desktopWatchers.clear();
    await super.stop();
  }

  watched(nativeId: string, open: boolean): void {
    if (open) {
      this.watchedSessions.add(nativeId);
      return;
    }
    this.watchedSessions.delete(nativeId);
    // The last device left an idle conversation: stop polling it until it runs or is opened again.
    const watcher = this.desktopWatchers.get(nativeId);
    if (watcher && !watcher.running && !watcher.pendingAction) {
      this.stopWatching(nativeId);
      this.host?.detached(this.id, nativeId);
    }
  }

  private transcriptPathFor(nativeId: string): string | undefined {
    const desktop = this.desktop();
    if (!desktop) return undefined;
    return resolveDesktopTranscriptPath(desktop.dataDir, nativeId);
  }

  private desktopAliasesFor(nativeId: string): Map<string, string> {
    try {
      const raw = this.host?.state(this.id, nativeId).get("agy-desktop-aliases");
      if (!raw) return new Map();
      return new Map(JSON.parse(raw) as [string, string][]);
    } catch {
      return new Map();
    }
  }

  private saveDesktopAliases(nativeId: string, aliases: Map<string, string>): void {
    try {
      this.host?.state(this.id, nativeId).set("agy-desktop-aliases", JSON.stringify([...aliases]));
    } catch {
      // ignore state write errors
    }
  }

  private isConversationRunningInDesktop(nativeId: string): boolean {
    const desktop = this.desktop();
    if (!desktop) return false;
    // With the app closed nothing runs, whatever status it saved last. (presence/<id>.lock only means a window
    // shows the conversation: sub-agents and conversations started from the phone never get one.)
    if (!languageServerSeen()) return false;
    const status = this.desktopRows()?.get(nativeId)?.status;
    if (status) return RUNNING_STATUSES.has(status);
    // No saved status yet (a brand-new conversation): a transcript still being written is a running one.
    const transcriptPath = resolveDesktopTranscriptPath(desktop.dataDir, nativeId);
    try {
      const ageMs = Date.now() - statSync(transcriptPath).mtimeMs;
      return ageMs >= 0 && ageMs < 15_000;
    } catch {
      return false;
    }
  }

  private untitledTitle(nativeId: string, transcriptPath: string): string | undefined {
    try {
      const mtimeMs = statSync(transcriptPath).mtimeMs;
      const cached = this.untitledCache.get(nativeId);
      if (cached && (cached.title || cached.mtimeMs === mtimeMs)) return cached.title;
      const title = firstUserTitle(transcriptPath);
      this.untitledCache.set(nativeId, { mtimeMs, title });
      return title;
    } catch {
      return undefined;
    }
  }

  private listDesktopSessions(limit: number): DiscoveredSession[] {
    const desktop = this.desktop();
    if (!desktop) return [];
    const home = (this.options.env ?? process.env).HOME || homedir();
    const results: DiscoveredSession[] = [];
    const rows = this.desktopRows();

    if (rows) {
      // Sub-agent, workflow-agent, side-question and CLI conversations must not list as top-level desktop sessions.
      const top = [...rows.values()]
        .filter((row) => !this.isNonTopLevelDesktopConversation(row.id, row))
        .sort((a, b) => b.lastModified - a.lastModified);
      for (const row of top) {
        if (results.length >= limit) break;
        const brainDir = join(desktop.dataDir, "brain", row.id);
        if (!existsSync(brainDir) && !this.desktopWatchers.has(row.id)) continue;
        const cwd = parseWorkspaceCwd(row.workspaceUris, home);
        const updatedAt = Number.isFinite(row.lastModified) && row.lastModified > 0 ? row.lastModified : 0;
        const title = row.title || this.untitledTitle(row.id, resolveDesktopTranscriptPath(desktop.dataDir, row.id));
        const watcher = this.desktopWatchers.get(row.id);
        // A followed conversation's watcher knows best (it also covers a turn the phone just started).
        const state: DiscoveredSession["state"] = watcher
          ? watcher.pendingAction ? "waiting" : watcher.running ? "running" : "idle"
          : this.isConversationRunningInDesktop(row.id)
            ? "running"
            : "idle";
        results.push({
          nativeId: row.id,
          cwd,
          ...(title ? { title } : {}),
          ...(watcher?.lastModelLabel ? { model: watcher.lastModelLabel } : {}),
          createdAt: updatedAt,
          updatedAt,
          state,
        });
      }
      return results;
    }

    // Never fall back to an unfiltered brain/ scan when conversation_summaries.db exists on disk
    // (e.g. during a transient SQLite busy lock while parallel subagents start), as brain/ mixes
    // top-level sessions with every subagent, workflow agent, and side-question conversation.
    if (existsSync(join(desktop.dataDir, "conversation_summaries.db"))) {
      return results;
    }

    if (existsSync(join(desktop.dataDir, "brain"))) {
      try {
        const entries: { id: string; path: string; mtimeMs: number }[] = [];
        for (const id of readdirSync(join(desktop.dataDir, "brain"))) {
          if (this.isNonTopLevelDesktopConversation(id)) continue;
          const transcriptPath = resolveDesktopTranscriptPath(desktop.dataDir, id);
          if (!existsSync(transcriptPath)) continue;
          entries.push({ id, path: transcriptPath, mtimeMs: statSync(transcriptPath).mtimeMs });
        }
        entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const entry of entries.slice(0, limit)) {
          const title = this.untitledTitle(entry.id, entry.path);
          results.push({
            nativeId: entry.id,
            cwd: home,
            ...(title ? { title } : {}),
            createdAt: entry.mtimeMs,
            updatedAt: entry.mtimeMs,
            state: this.isConversationRunningInDesktop(entry.id) ? "running" : "idle",
          });
        }
      } catch {
        // ignore unreadable brain dir
      }
    }

    return results;
  }

  override async listSessions(limit: number): Promise<DiscoveredSession[]> {
    const conn = antigravityDesktopBreaker.isOpen() ? undefined : await this.languageServer();
    if (conn) await this.refreshTrajectoryMeta(conn, 15_000);
    // Warm DB rows/parents before ACP super.listSessions calls sessionInStorage().
    if (!antigravityDesktopBreaker.isOpen()) this.desktopRows();
    const acpSessions = !this.desktopMode && this.connection?.alive ? await super.listSessions(limit).catch(() => []) : [];
    this.noteAcpStorage();
    if (antigravityDesktopBreaker.isOpen()) return acpSessions.slice(0, limit);
    const desktopSessions = this.listDesktopSessions(limit);
    const merged = new Map<string, DiscoveredSession>();
    for (const session of [...acpSessions, ...desktopSessions]) {
      if (this.isNonTopLevelDesktopConversation(session.nativeId)) continue;
      if (!merged.has(session.nativeId)) merged.set(session.nativeId, session);
    }
    const sorted = [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
    for (const session of sorted) {
      // Running on the desktop before anyone opened it: follow it so its turn shows live.
      if ((session.state === "running" || session.state === "waiting") && !this.desktopWatchers.has(session.nativeId)) {
        void this.host?.follow(this.id, session.nativeId).catch(() => {});
      }
    }
    return sorted;
  }

  private async refreshTrajectoryMeta(
    existingConn?: LanguageServerConnection,
    maxAgeMs = 30_000,
  ): Promise<{ archivedIds: string[]; entries: Map<string, TrajectoryMetaEntry> } | undefined> {
    if (this.trajectoryMetaCache && Date.now() - this.trajectoryMetaCache.at < maxAgeMs) {
      return this.trajectoryMetaCache;
    }
    const conn = existingConn ?? (await this.languageServer());
    if (!conn) return this.trajectoryMetaCache;
    try {
      const data = await callLanguageServer<{
        trajectorySummaries?: Record<
          string,
          {
            killed?: boolean;
            source?: string;
            annotations?: {
              archived?: boolean;
              hidden?: boolean;
              sideQuestionCascadeIds?: string[];
            };
            trajectoryMetadata?: {
              parentConversationId?: string;
              rootConversationId?: string;
              nestingDepth?: number;
              subagentSpec?: { typeName?: string; role?: string };
              agentScript?: { name?: string };
            };
          }
        >;
      }>(conn, "GetAllCascadeTrajectories", {});
      const archivedIds: string[] = [];
      const entries = new Map<string, TrajectoryMetaEntry>();
      const sideQuestionParents = new Map<string, string>();
      for (const [id, summary] of Object.entries(data.trajectorySummaries ?? {})) {
        if (summary.annotations?.archived === true) archivedIds.push(id);
        for (const sideId of summary.annotations?.sideQuestionCascadeIds ?? []) {
          if (typeof sideId === "string" && sideId) sideQuestionParents.set(sideId, id);
        }
        const meta = summary.trajectoryMetadata;
        entries.set(id, {
          ...(meta?.parentConversationId ? { parent: meta.parentConversationId } : {}),
          ...(meta?.rootConversationId ? { root: meta.rootConversationId } : {}),
          ...(typeof meta?.nestingDepth === "number" ? { nestingDepth: meta.nestingDepth } : {}),
          ...(meta?.subagentSpec?.typeName ? { agentType: meta.subagentSpec.typeName } : {}),
          ...(meta?.subagentSpec?.role ? { role: meta.subagentSpec.role } : {}),
          ...(meta?.agentScript?.name ? { scriptName: meta.agentScript.name } : {}),
          ...(summary.annotations?.hidden === true ? { hidden: true } : {}),
          ...(summary.killed === true ? { killed: true } : {}),
          ...(summary.source ? { source: summary.source } : {}),
          ...(summary.annotations?.archived === true ? { archived: true } : {}),
        });
      }
      for (const [sideId, parentId] of sideQuestionParents) {
        const prev = entries.get(sideId);
        entries.set(sideId, { ...prev, parent: prev?.parent ?? parentId, sideQuestion: true });
      }
      this.trajectoryMetaCache = { at: Date.now(), archivedIds, entries };
      return this.trajectoryMetaCache;
    } catch {
      return this.trajectoryMetaCache;
    }
  }

  /**
   * The ACP server may keep its sessions outside the desktop's data. Once it
   * lists one that has neither a row nor a folder there, a session's absence
   * from the desktop's data stops being proof that it is gone.
   */
  private noteAcpStorage(): void {
    const desktop = this.desktop();
    const rows = desktop && !antigravityDesktopBreaker.isOpen() ? this.desktopRows() : undefined;
    if (!desktop || !rows) return;
    const elsewhere = this.listedByAcp.ids().some((id) => !rows.has(id) && !existsSync(join(desktop.dataDir, "brain", id)));
    if (elsewhere && !this.acpStoresElsewhere) {
      this.host?.log("[antigravity] the ACP server lists sessions the desktop's data doesn't have: absence from it no longer hides a session");
    }
    this.acpStoresElsewhere = elsewhere;
  }

  /**
   * The app's search index records the archive flag of every conversation;
   * the running app's `GetAllCascadeTrajectories` only covers the few it has
   * loaded (15 of 325, none of the 139 archived, on Antigravity 2.43.0), so it
   * only adds to the index. An index that can't be read gives nothing, which
   * the host takes as "no news", not as "unarchived".
   */
  async archivedSessions(): Promise<string[]> {
    const archived = new Set<string>();
    const desktop = antigravityDesktopBreaker.isOpen() ? undefined : this.desktop();
    const indexed = desktop ? readArchivedConversations(join(desktop.dataDir, "conversation_summaries.db")) : undefined;
    if (indexed) {
      const stillArchived = new Set(indexed);
      // The index caught up with an unarchive made here: the app's record is the one to follow again.
      for (const id of this.unarchivedHere) if (!stillArchived.has(id)) this.unarchivedHere.delete(id);
      for (const id of indexed) if (!this.unarchivedHere.has(id)) archived.add(id);
    }
    if (this.desktopMode) {
      const meta = await this.refreshTrajectoryMeta(undefined, 30_000);
      for (const id of meta?.archivedIds ?? []) if (!this.unarchivedHere.has(id)) archived.add(id);
    }
    return [...archived];
  }

  /**
   * With the desktop app: its model list (one call to its running language
   * server, cached) and the model a new conversation gets, chosen as
   * createSession chooses it. Through ACP: what the latest session was told.
   */
  override async listModels(_cwd?: string, _model?: string, refresh?: boolean): Promise<MethodResult<"agents.models">> {
    if (!this.desktopMode) return super.listModels();
    const { models, quotas, cached, cachedAt, canLaunch } = await this.loadDesktopModelsAndQuotas({
      forceRefresh: Boolean(refresh),
      launchIfNeeded: Boolean(refresh),
    });
    const conn = cached ? undefined : await this.languageServer();
    const mode = await this.resolveSessionMode("", conn, undefined, cached);
    const config: SessionConfigOption[] = [this.desktopModeOption(mode)];
    const cacheMeta = cached
      ? {
          cached: true,
          ...(cachedAt ? { cachedAt } : {}),
          ...(canLaunch ? { canLaunch: true } : {}),
        }
      : {};
    if (models.length === 0) {
      return {
        models: [],
        config,
        ...(quotas.length > 0 ? { quotas } : {}),
        ...cacheMeta,
      };
    }
    return {
      models,
      current: (await this.resolveSessionModel("", models))?.value,
      config,
      ...(quotas.length > 0 ? { quotas } : {}),
      ...cacheMeta,
    };
  }

  private desktopModeOption(current: AntigravityDesktopMode): SessionConfigOption {
    return {
      id: "mode",
      name: "Mode",
      category: "mode",
      current,
      values: ANTIGRAVITY_DESKTOP_MODES.map((entry) => ({ ...entry })),
    };
  }

  private persistedDesktopMode(nativeId: string): AntigravityDesktopMode | undefined {
    const watcher = nativeId ? this.desktopWatchers.get(nativeId) : undefined;
    if (watcher?.selectedMode) return watcher.selectedMode;
    if (!nativeId) return undefined;
    return parseAntigravityDesktopMode(this.host?.state(this.id, nativeId).get("agy-selected-mode") ?? undefined);
  }

  private async resolveSessionMode(
    nativeId: string,
    conn?: LanguageServerConnection,
    explicitMode?: AntigravityDesktopMode,
    skipLookup = false,
  ): Promise<AntigravityDesktopMode> {
    if (explicitMode) return explicitMode;
    const saved = this.persistedDesktopMode(nativeId);
    if (saved) return saved;
    const activeConn = conn ?? (skipLookup ? undefined : await this.languageServer());
    if (activeConn) {
      const inherited = await this.inheritedSettings(activeConn, nativeId);
      if (inherited.autoExecutionPolicy) {
        return desktopModeFromPolicy(inherited.autoExecutionPolicy);
      }
    }
    return "request-review";
  }

  private async loadDesktopModels(
    forceRefresh = false,
  ): Promise<{ value: string; name: string; description?: string; badge?: string }[]> {
    return (await this.loadDesktopModelsAndQuotas({ forceRefresh, launchIfNeeded: false })).models;
  }

  private cachedDesktopModelsResult(): {
    models: { value: string; name: string; description?: string; badge?: string }[];
    quotas: ModelQuotaGroup[];
    cached: boolean;
    cachedAt?: number;
    canLaunch: boolean;
  } {
    const cachedAt = this.desktopQuotasCache?.at ?? this.desktopModelsCache?.at;
    return {
      models: this.desktopModelsCache?.models ?? [],
      quotas: this.desktopQuotasCache?.quotas ?? [],
      cached: true,
      ...(cachedAt ? { cachedAt } : {}),
      canLaunch: this.canAutoLaunchDesktop(),
    };
  }

  private async loadDesktopModelsAndQuotas(options?: {
    forceRefresh?: boolean;
    launchIfNeeded?: boolean;
  }): Promise<{
    models: { value: string; name: string; description?: string; badge?: string }[];
    quotas: ModelQuotaGroup[];
    cached: boolean;
    cachedAt?: number;
    canLaunch: boolean;
  }> {
    this.hydrateDesktopModelsCache();
    const forceRefresh = Boolean(options?.forceRefresh);
    const launchIfNeeded = Boolean(options?.launchIfNeeded);
    const now = Date.now();
    const modelsFresh =
      !forceRefresh &&
      this.desktopModelsLiveInSession &&
      Boolean(this.desktopModelsCache?.models.length) &&
      now - (this.desktopModelsCache?.at ?? 0) < 10 * 60_000;
    const quotasFresh =
      !forceRefresh &&
      this.desktopModelsLiveInSession &&
      Boolean(this.desktopQuotasCache) &&
      now - (this.desktopQuotasCache?.at ?? 0) < 30_000;
    if (modelsFresh && quotasFresh) {
      return {
        models: this.desktopModelsCache!.models,
        quotas: this.desktopQuotasCache!.quotas,
        cached: false,
        canLaunch: false,
      };
    }

    if (this.desktopModelsInflight && (!launchIfNeeded || this.desktopModelsInflight.launch)) {
      return this.desktopModelsInflight.promise;
    }

    const run = (async () => {
      const hadNoModels = !this.desktopModelsCache?.models.length;
      let conn = await this.languageServer(forceRefresh);
      if (!conn && launchIfNeeded) {
        conn = await this.launchLanguageServer();
      }
      if (!conn) {
        return this.cachedDesktopModelsResult();
      }
      try {
        const [configData, userStatusData] = await Promise.all([
          callLanguageServer<AntigravityModelConfigPayload>(conn, "GetCascadeModelConfigData", {}),
          callLanguageServer<Record<string, unknown>>(conn, "GetUserStatus", {}).catch(() => undefined),
        ]);

        const defaultOverride =
          configData.defaultOverrideModelConfig?.modelOrAlias?.model ??
          configData.defaultOverrideModelConfig?.modelOrAlias?.alias;
        if (defaultOverride) this.desktopDefaultModel = defaultOverride;

        const sortOrder = new Map<string, number>();
        const sortedLabels = configData.clientModelSorts?.[0]?.groups?.flatMap((g) => g.modelLabels ?? []) ?? [];
        sortedLabels.forEach((label, idx) => {
          if (!sortOrder.has(label)) sortOrder.set(label, idx);
        });

        const models = (configData.clientModelConfigs ?? [])
          .map((entry) => {
            const value = entry.modelOrAlias?.model ?? entry.modelOrAlias?.alias;
            const name = entry.label?.trim();
            if (!value || !name) return undefined;
            const reportedWindow =
              entry.contextWindow ??
              entry.maxInputTokens ??
              entry.maxContextTokens ??
              entry.maxContextLength ??
              entry.tokenLimit;
            if (typeof reportedWindow === "number" && Number.isFinite(reportedWindow) && reportedWindow > 0) {
              const tokens = Math.trunc(reportedWindow);
              this.desktopModelContextWindows.set(value, tokens);
              this.desktopModelContextWindows.set(value.toLowerCase(), tokens);
              this.desktopModelContextWindows.set(name, tokens);
              this.desktopModelContextWindows.set(name.toLowerCase(), tokens);
            }
            const badge = entry.tagTitle?.trim() || undefined;
            const description =
              entry.description?.trim() ||
              entry.tooltip?.trim() ||
              entry.infoText?.trim() ||
              undefined;
            return {
              value,
              name,
              ...(badge ? { badge } : {}),
              ...(description ? { description } : {}),
            };
          })
          .filter(
            (entry): entry is { value: string; name: string; description?: string; badge?: string } =>
              Boolean(entry),
          );

        if (sortOrder.size > 0) {
          models.sort((a, b) => {
            const rankA = sortOrder.get(a.name) ?? 9999;
            const rankB = sortOrder.get(b.name) ?? 9999;
            return rankA - rankB;
          });
        }

        const quotas = extractAntigravityQuotas(configData, userStatusData);
        const stamp = Date.now();
        if (models.length > 0) this.desktopModelsCache = { at: stamp, models };
        this.desktopQuotasCache = { at: stamp, quotas };
        this.desktopModelsLiveInSession = true;
        this.persistDesktopModelsCache();
        if (models.length > 0 && (hadNoModels || forceRefresh) && this.desktopWatchers.size > 0) {
          this.refreshWatchedDesktopConfigs();
        }
        return {
          models: models.length > 0 ? models : this.desktopModelsCache?.models ?? [],
          quotas,
          cached: false,
          canLaunch: false,
        };
      } catch {
        return this.cachedDesktopModelsResult();
      }
    })();

    const entry = { launch: launchIfNeeded, promise: run };
    this.desktopModelsInflight = entry;
    try {
      return await run;
    } finally {
      if (this.desktopModelsInflight === entry) this.desktopModelsInflight = undefined;
    }
  }

  /**
   * The model and command auto-run policy the desktop app last used for a
   * conversation (or, for a new one, for the latest conversation): sending from
   * the phone must not quietly change either.
   */
  private generatorInfo(conn: LanguageServerConnection, nativeId: string): Promise<GeneratorInfo> {
    const sourceId = nativeId || this.latestConversationId();
    if (!sourceId) return Promise.resolve({});
    const cached = this.generatorCache.get(sourceId);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.info;
    // The metadata holds every generation's full config (MBs for a long conversation): one request at a time per conversation.
    const info = this.fetchGeneratorInfo(conn, sourceId);
    this.generatorCache.set(sourceId, { at: Date.now(), info });
    return info;
  }

  private async fetchGeneratorInfo(conn: LanguageServerConnection, sourceId: string): Promise<GeneratorInfo> {
    try {
      const meta = await callLanguageServer<{
        generatorMetadata?: {
          plannerConfig?: {
            planModel?: string;
            requestedModel?: { model?: string; alias?: string };
            useAiCredits?: boolean;
            toolConfig?: { runCommand?: { autoCommandConfig?: { autoExecutionPolicy?: string } } };
          };
          chatModel?: { model?: string };
        }[];
      }>(conn, "GetCascadeTrajectoryGeneratorMetadata", { cascadeId: sourceId }, 20_000);
      const entries = meta.generatorMetadata ?? [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const planner = entries[i]!.plannerConfig;
        if (!planner) continue;
        return {
          model: planner.requestedModel?.model ?? planner.requestedModel?.alias ?? planner.planModel ?? entries[i]!.chatModel?.model,
          autoExecutionPolicy: planner.toolConfig?.runCommand?.autoCommandConfig?.autoExecutionPolicy,
          ...(typeof planner.useAiCredits === "boolean" ? { useAiCredits: planner.useAiCredits } : {}),
        };
      }
    } catch {
      // metadata unavailable: the language server's defaults apply
    }
    return {};
  }

  /** A conversation the desktop hasn't generated in yet takes the settings the user last used anywhere. */
  private async inheritedSettings(conn: LanguageServerConnection, nativeId: string): Promise<GeneratorInfo> {
    const own = await this.generatorInfo(conn, nativeId);
    if (own.autoExecutionPolicy) return own;
    const latest = this.latestConversationId(nativeId);
    const fallback = latest ? await this.generatorInfo(conn, latest) : {};
    return {
      model: own.model ?? fallback.model,
      autoExecutionPolicy: fallback.autoExecutionPolicy,
      useAiCredits: own.useAiCredits ?? fallback.useAiCredits,
    };
  }

  private latestConversationId(exclude?: string): string | undefined {
    const rows = this.desktopRows();
    if (!rows) return undefined;
    let latest: DesktopRow | undefined;
    for (const row of rows.values()) {
      if (row.id === exclude || this.isNonTopLevelDesktopConversation(row.id, row)) continue;
      if (!latest || row.lastModified > latest.lastModified) latest = row;
    }
    return latest?.id;
  }

  private async resolveSessionModel(
    nativeId: string,
    models: { value: string; name: string; description?: string }[],
    explicitModel?: string,
  ): Promise<{ value: string; name: string; description?: string } | undefined> {
    const matchByValueOrName = (candidate: string | undefined) => {
      if (!candidate) return undefined;
      return models.find((m) => m.value === candidate || m.name === candidate);
    };

    const watcher = this.desktopWatchers.get(nativeId);
    const persistedSelected = nativeId ? this.host?.state(this.id, nativeId).get("agy-selected-model") : undefined;
    const chosen =
      matchByValueOrName(explicitModel) ??
      matchByValueOrName(watcher?.selectedModel) ??
      matchByValueOrName(watcher?.lastModelLabel) ??
      matchByValueOrName(persistedSelected);
    if (chosen) return chosen;

    const conn = nativeId ? await this.languageServer() : undefined;
    if (conn) {
      const found = matchByValueOrName((await this.generatorInfo(conn, nativeId)).model);
      if (found) return found;
    }

    // The model the user last picked in the app comes before the server's default.
    const desktop = this.desktop();
    if (desktop && existsSync(join(desktop.dataDir, "antigravity_state.pbtxt"))) {
      try {
        const stateText = readFileSync(join(desktop.dataDir, "antigravity_state.pbtxt"), "utf8");
        const match = /last_selected_agent_model:\s*(\S+)/.exec(stateText);
        const found = matchByValueOrName(match?.[1]);
        if (found) return found;
      } catch {
        // ignore
      }
    }

    const fromDefault = matchByValueOrName(this.desktopDefaultModel);
    if (fromDefault) return fromDefault;

    return models[0];
  }

  private async resolvePlanModelEnum(
    conn: LanguageServerConnection,
    nativeId: string,
    explicitModel?: string,
  ): Promise<string> {
    const models = await this.loadDesktopModels();
    if (models.length > 0) {
      const matched = await this.resolveSessionModel(nativeId, models, explicitModel);
      if (matched?.value) return matched.value;
    }
    if (explicitModel?.startsWith("MODEL_")) return explicitModel;
    const fromMetadata = (await this.generatorInfo(conn, nativeId)).model;
    if (fromMetadata?.startsWith("MODEL_")) return fromMetadata;
    if (this.desktopDefaultModel?.startsWith("MODEL_")) return this.desktopDefaultModel;
    const desktop = this.desktop();
    try {
      const stateText = desktop ? readFileSync(join(desktop.dataDir, "antigravity_state.pbtxt"), "utf8") : "";
      const lastSelected = /last_selected_agent_model:\s*(MODEL_\S+)/.exec(stateText)?.[1];
      if (lastSelected) return lastSelected;
    } catch {
      // no saved selection
    }
    throw RpcError.app("agent_unavailable", "没能确定 Antigravity 要用的模型，请在电脑上的 Antigravity 里选一次模型后重试");
  }

  /** The system commands and skills the desktop offers for this conversation (its workspace adds skills). */
  private async slashCommands(conn: LanguageServerConnection, nativeId: string, planModel: string): Promise<DesktopSlashCommand[]> {
    const key = nativeId || "";
    const cached = this.slashCache.get(key);
    if (cached && Date.now() - cached.at < 60_000) return cached.commands;
    try {
      const data = await callLanguageServer<{
        commands?: { info?: Record<string, unknown>; title?: string; description?: string }[];
      }>(conn, "GetSlashCommands", {
        ...(nativeId ? { cascadeId: nativeId } : {}),
        cascadeConfig: { plannerConfig: { planModel } },
      });
      const commands = (data.commands ?? []).flatMap((entry): DesktopSlashCommand[] => {
        const info = entry.info;
        const name = typeof info?.name === "string" ? info.name : undefined;
        if (!info || !name) return [];
        return [{ name, description: entry.description ?? "", type: typeof info.type === "string" ? info.type : undefined, info }];
      });
      if (commands.length > 0) this.slashCache.set(key, { at: Date.now(), commands });
      return commands;
    } catch {
      return cached?.commands ?? [];
    }
  }

  private async emitDesktopConfig(
    nativeId: string,
    selectedModel?: string,
    selectedMode?: AntigravityDesktopMode,
  ): Promise<void> {
    const models = await this.loadDesktopModels();
    const conn = await this.languageServer();
    let commands: { name: string; description: string; hint?: string }[] = ANTIGRAVITY_DESKTOP_COMMANDS;
    let matched: { value: string; name: string } | undefined;
    if (models.length > 0) matched = await this.resolveSessionModel(nativeId, models, selectedModel);
    if (conn && matched) {
      const live = await this.slashCommands(conn, nativeId, matched.value);
      if (live.length > 0) {
        commands = live.map((command) => {
          const known = SYSTEM_COMMAND_TEXT.get(command.name);
          const description = known?.description ?? command.description.split("\n")[0]!.slice(0, 160);
          return { name: command.name, description: description || command.name, ...(known && "hint" in known && known.hint ? { hint: known.hint } : {}) };
        });
      }
    }
    this.host?.update(this.id, nativeId, { sessionUpdate: "available_commands_update", availableCommands: commands });
    const mode = await this.resolveSessionMode(nativeId, conn, selectedMode);
    const options: SessionConfigOption[] = [
      ...(matched
        ? [
            {
              id: "model",
              name: "Model",
              category: "model" as const,
              current: matched.value,
              values: models,
            },
          ]
        : []),
      this.desktopModeOption(mode),
    ];
    this.host?.update(this.id, nativeId, { sessionUpdate: "ls_config", options });
    if (matched) {
      this.host?.update(this.id, nativeId, { sessionUpdate: "session_info_update", model: matched.name });
    }
  }

  private emitDesktopPendingAction(nativeId: string, watcher: DesktopWatcher, action: DesktopPendingAction): void {
    watcher.pendingAction = action;
    this.desktopSessionStates.set(nativeId, "waiting");
    if (action.kind === "question") {
      const questions: Question[] = action.questions.map((q, idx) => ({
        id: `q_${idx}`,
        text: q.question,
        kind: q.options?.length ? (q.isMultiSelect ? "choices" : "choice") : "text",
        ...(q.options?.length
          ? {
              options: q.options.map((o) => ({ value: o.id, label: o.text })),
              other: true,
            }
          : {}),
      }));
      this.host?.update(this.id, nativeId, {
        sessionUpdate: "ls_permission",
        requestId: action.requestId,
        toolCallId: action.toolCallId,
        title: action.title,
        options: QUESTION_OPTIONS,
        questions,
      });
    } else {
      this.host?.update(this.id, nativeId, {
        sessionUpdate: "ls_permission",
        requestId: action.requestId,
        toolCallId: action.toolCallId,
        title: action.title,
        ...(action.proposedCommandLine ? { detail: action.proposedCommandLine } : {}),
        tool: {
          title: action.title,
          kind: action.interactionType === "runCommand" ? "execute" : action.interactionType === "filePermission" ? "edit" : "other",
          ...(action.proposedCommandLine ? { rawInput: { command: action.proposedCommandLine } } : {}),
          ...(action.absolutePathUri ? { locations: [{ path: action.absolutePathUri }] } : {}),
        },
        options: [
          { optionId: "allow", name: "允许", kind: "allow_once" },
          { optionId: "reject", name: "拒绝", kind: "reject_once" },
        ],
      });
    }
    this.host?.update(this.id, nativeId, {
      sessionUpdate: "ls_status",
      state: "waiting",
      turnActive: true,
    });
  }

  private clearDesktopPendingAction(
    nativeId: string,
    watcher: DesktopWatcher,
    resolution?: { optionId?: string; answers?: QuestionAnswer[] },
  ): void {
    const prev = watcher.pendingAction;
    if (!prev) return;
    watcher.pendingAction = undefined;
    watcher.resolvedStepIndices.add(prev.stepIndex);
    this.host?.update(this.id, nativeId, {
      sessionUpdate: "ls_permission_resolved",
      requestId: prev.requestId,
      ...(resolution?.optionId ? { optionId: resolution.optionId } : {}),
      ...(resolution?.answers ? { answers: resolution.answers } : {}),
    });
    const nowRunning = this.isConversationRunningInDesktop(nativeId);
    const nextState = nowRunning ? "running" : "idle";
    this.desktopSessionStates.set(nativeId, nextState);
    this.host?.update(this.id, nativeId, {
      sessionUpdate: "ls_status",
      state: nextState,
      turnActive: nowRunning,
    });
  }

  private async pollDesktopInteractions(nativeId: string, watcher: DesktopWatcher): Promise<void> {
    if (watcher.pollingInteractions) return;
    watcher.pollingInteractions = true;
    try {
      const conn = await this.languageServer();
      let foundAction: DesktopPendingAction | undefined;
      const observedStepIndices = new Set<number>();
      let minObservedStep: number | undefined;

      if (conn) {
        // Steps carry their full content (~20 KB each): ask only for the newest few, where a waiting one would be.
        const stepOffset = Math.max(0, watcher.lastStepIndex - 4);
        try {
          const resp = await callLanguageServer<{ steps?: CascadeTrajectoryStepPayload[] }>(
            conn,
            "GetCascadeTrajectorySteps",
            { cascadeId: nativeId, stepOffset },
          );
          const steps = resp.steps ?? [];
          for (let idx = 0; idx < steps.length; idx++) {
            const step = steps[idx]!;
            const info = step.metadata?.sourceTrajectoryStepInfo;
            if (info?.trajectoryId) watcher.trajectoryId = info.trajectoryId;
            const stepIndex = info?.stepIndex ?? stepOffset + idx;
            observedStepIndices.add(stepIndex);
            if (minObservedStep === undefined || stepIndex < minObservedStep) minObservedStep = stepIndex;
            if (watcher.resolvedStepIndices.has(stepIndex)) continue;

            const isWaiting =
              step.status === "CORTEX_STEP_STATUS_WAITING" ||
              step.status === "CORTEX_STEP_STATUS_PENDING" ||
              (step.type === "CORTEX_STEP_TYPE_ASK_QUESTION" &&
                step.status !== "CORTEX_STEP_STATUS_DONE" &&
                step.status !== "CORTEX_STEP_STATUS_CANCELED" &&
                step.status !== "CORTEX_STEP_STATUS_ERROR" &&
                !step.askQuestion?.userResponse &&
                !(Array.isArray(step.completedInteractions) && step.completedInteractions.length > 0));

            if (!isWaiting) continue;

            if (step.type === "CORTEX_STEP_TYPE_ASK_QUESTION" || step.requestedInteraction?.askQuestion) {
              const rawQuestions =
                step.askQuestion?.questions ??
                (step.requestedInteraction?.askQuestion as { questions?: unknown[] } | undefined)?.questions;
              const askEntries = parseAskQuestionEntries({ questions: rawQuestions });
              const questions = askEntries.length > 0 ? askEntries : watcher.transcriptPending?.questions ?? [];
              if (questions.length > 0) {
                foundAction = {
                  kind: "question",
                  requestId: `agy-ask:${nativeId}:${stepIndex}`,
                  toolCallId:
                    step.metadata?.toolCall?.id ||
                    watcher.transcriptPending?.toolCallId ||
                    `agy:tc:${Math.max(0, stepIndex - 1)}:0`,
                  stepIndex,
                  trajectoryId: info?.trajectoryId ?? watcher.trajectoryId,
                  title: watcher.transcriptPending?.title || questions[0]!.question.slice(0, 80) || "Antigravity 有问题需要你回答",
                  questions,
                };
              }
            } else if (step.requestedInteraction && (info?.trajectoryId || watcher.trajectoryId)) {
              const req = step.requestedInteraction;
              const trajectoryId = (info?.trajectoryId ?? watcher.trajectoryId)!;
              const toolCallId = step.metadata?.toolCall?.id || `agy:perm:${stepIndex}`;
              const base = { kind: "permission" as const, requestId: `agy-perm:${nativeId}:${stepIndex}`, toolCallId, stepIndex, trajectoryId };
              if (req.runCommand) {
                const cmd = req.runCommand.proposedCommandLine || req.runCommand.commandLine || step.runCommand?.commandLine || "";
                foundAction = { ...base, title: cmd ? `确认执行命令：${cmd}` : "确认执行命令", interactionType: "runCommand", proposedCommandLine: cmd };
              } else if (req.filePermission) {
                const pathUri = req.filePermission.absolutePathUri || "";
                foundAction = { ...base, title: pathUri ? `允许访问文件：${pathUri}` : "允许访问文件", interactionType: "filePermission", absolutePathUri: pathUri };
              } else if (req.mcp) {
                foundAction = { ...base, title: "允许执行 MCP 工具调用", interactionType: "mcp" };
              } else if (req.openBrowserUrl) {
                foundAction = { ...base, title: req.openBrowserUrl.url ? `允许打开链接：${req.openBrowserUrl.url}` : "允许打开浏览器链接", interactionType: "openBrowserUrl" };
              } else if (req.readUrlContent) {
                foundAction = { ...base, title: req.readUrlContent.url ? `允许读取网页：${req.readUrlContent.url}` : "允许读取网页内容", interactionType: "readUrlContent" };
              } else if (req.approvalInteraction) {
                foundAction = { ...base, title: "需要你的确认以继续执行", interactionType: "approvalInteraction" };
              } else if (req.permission) {
                foundAction = { ...base, title: "需要你的权限确认", interactionType: "permission" };
              }
            }
          }
          // If the live language server confirmed the question step is no longer waiting (or the
          // trajectory has moved past it), drop the stale transcript fallback so a later transient
          // RPC glitch cannot resurrect an already-answered question.
          if (
            !foundAction &&
            watcher.transcriptPending &&
            (observedStepIndices.has(watcher.transcriptPending.stepIndex) ||
              (minObservedStep !== undefined && watcher.transcriptPending.stepIndex < minObservedStep))
          ) {
            watcher.transcriptPending = undefined;
          }
        } catch {
          // ignore GetCascadeTrajectorySteps failure and fall back to transcript question detection below
        }
      }

      // A transcript can end with ask_question after the native step was canceled.
      // Only use that fallback when the live response did not contain its step.
      const transcriptPendingQuestion = watcher.transcriptPending;
      if (!foundAction && transcriptPendingQuestion && !observedStepIndices.has(transcriptPendingQuestion.stepIndex) && !watcher.resolvedStepIndices.has(transcriptPendingQuestion.stepIndex)) {
        foundAction = {
          kind: "question",
          requestId: `agy-ask:${nativeId}:${transcriptPendingQuestion.stepIndex}`,
          toolCallId: transcriptPendingQuestion.toolCallId,
          stepIndex: transcriptPendingQuestion.stepIndex,
          trajectoryId: watcher.trajectoryId,
          title: transcriptPendingQuestion.title,
          questions: transcriptPendingQuestion.questions,
        };
      }

      if (foundAction) {
        if (foundAction.kind === "permission" && this.persistedDesktopMode(nativeId) === "turbo" && conn) {
          try {
            await this.submitDesktopPermissionInteraction(conn, nativeId, foundAction, true);
            watcher.resolvedStepIndices.add(foundAction.stepIndex);
            if (watcher.pendingAction?.requestId === foundAction.requestId) {
              this.clearDesktopPendingAction(nativeId, watcher, { optionId: "allow" });
            }
            return;
          } catch {
            // Fall back to surfacing the permission prompt if automatic approval fails.
          }
        }
        if (watcher.pendingAction?.requestId !== foundAction.requestId) {
          if (watcher.pendingAction) {
            this.clearDesktopPendingAction(nativeId, watcher);
          }
          this.emitDesktopPendingAction(nativeId, watcher, foundAction);
        } else if (foundAction.trajectoryId && !watcher.pendingAction.trajectoryId) {
          watcher.pendingAction.trajectoryId = foundAction.trajectoryId;
        }
      } else if (watcher.pendingAction) {
        // Answered on the desktop, or the turn was stopped there.
        this.clearDesktopPendingAction(nativeId, watcher);
      }
    } finally {
      watcher.pollingInteractions = false;
    }
  }

  private emitTranscriptItems(nativeId: string, watcher: DesktopWatcher, items: HistoryItem[]): void {
    for (const item of items) {
      const userText = item.itemId.startsWith("agy:user:") ? item.updates.flatMap((update) =>
        update.sessionUpdate === "user_message_chunk" && update.content.type === "text" ? [update.content.text] : []).join("\n").trim() : undefined;
      const match = userText === undefined ? -1 : watcher.pendingClientMessages.findIndex((p) => p.texts.includes(userText));
      if (match >= 0) {
        const pending = watcher.pendingClientMessages.splice(match, 1)[0]!;
        pending.confirm?.();
        const aliases = this.desktopAliasesFor(nativeId);
        aliases.set(item.itemId, `local-${pending.clientMessageId}`);
        this.saveDesktopAliases(nativeId, aliases);
        // The phone already shows this message (echoed as local-<clientMessageId>); only what came with it (ls_goal) is new.
        for (const update of item.updates.filter((u) => u.sessionUpdate !== "user_message_chunk")) {
          this.host?.update(this.id, nativeId, update);
        }
        continue;
      }
      item.updates.forEach((update, idx) => {
        this.host?.update(this.id, nativeId, update, idx === item.updates.length - 1 ? item.itemId : undefined);
      });
    }
  }

  /** A sub-agent's items as the parent session carries them: nested under the spawning call, with ids of their own. */
  private nestChildItems(items: HistoryItem[], follow: ChildFollow): HistoryItem[] {
    return items.flatMap((item) => {
      const updates = item.updates.flatMap((update) => nestUnder(namespaced(update, follow.prefix), follow.parentToolCallId) ?? []);
      return updates.length > 0 ? [{ itemId: `sub:${follow.parentToolCallId}:${item.itemId}`, updates }] : [];
    });
  }

  /** The latest failure notice about a sub-agent in any conversation of this tree (its parent is the one told). */
  private childFailure(watcher: DesktopWatcher, id: string): { at: number; reason: string } | undefined {
    let found = watcher.tail.state.failedChildren?.[id];
    for (const follow of watcher.children.values()) {
      const failure = follow.tail?.state.failedChildren?.[id];
      if (failure && (!found || failure.at > found.at)) found = failure;
    }
    return found;
  }

  /**
   * The spawning call's card, told that its agent runs or how it ended. Clients keep a spawn
   * without an outcome in view as if it might still be working, and the sub-agent list reads
   * `state` before anything else.
   */
  private childOutcome(watcher: DesktopWatcher, follow: ChildFollow): HistoryItem | undefined {
    if (!follow.detail) return undefined;
    const killed = Boolean(this.desktopRows()?.get(follow.id)?.killed);
    const stoppedAt = Math.max(...[watcher.tail.state, ...[...watcher.children.values()].map((other) => other.tail?.state)].map((state) => state?.subagentsStoppedAt ?? -1));
    const state = follow.running ? "running" : antigravityChildOutcome(follow.tail?.state, killed, this.childFailure(watcher, follow.id), stoppedAt >= 0 ? stoppedAt : undefined);
    if (!state) return undefined;
    const detail: SubagentDetail = { ...follow.detail, state, ...(follow.detail.canCancel !== undefined ? { canCancel: state === "running" } : {}) };
    return {
      itemId: `sub:${follow.parentToolCallId}:state:${state}:${follow.tail?.state.lastStepIndex ?? -1}`,
      updates: [{
        sessionUpdate: "tool_call_update",
        toolCallId: follow.parentToolCallId,
        ...(follow.callParent ? { parentToolCallId: follow.callParent } : {}),
        ...(follow.synthetic && state !== "running" ? { status: "completed" as const } : {}),
        detail,
      }],
    };
  }

  /**
   * Calls the session's log still has open that the transcripts show finished. They are the ones
   * whose step was recorded while they ran, then read again whole (after a restart, or once the
   * watcher had let go): that step is already logged, so its finished form is skipped. Closed
   * only on evidence: an output, a conversation that moved on past them, or a killed sub-agent.
   */
  private settleOpenCalls(nativeId: string, watcher: DesktopWatcher, items: HistoryItem[]): HistoryItem[] {
    const open = this.host?.openToolCalls?.(this.id, nativeId);
    if (!open || open.length === 0) return [];
    const finals = finalToolStates(items);
    const byPrefix = new Map([...watcher.children.values()].map((follow) => [follow.prefix, follow]));
    const settled: HistoryItem[] = [];
    for (const toolCallId of open) {
      const final = finals.get(toolCallId);
      if (!final) continue;
      let status = final.status;
      if (status !== "completed" && status !== "failed") {
        const slash = toolCallId.indexOf("/");
        const follow = slash > 0 ? byPrefix.get(toolCallId.slice(0, slash + 1)) : undefined;
        if (!follow || follow.running || !this.desktopRows()?.get(follow.id)?.killed) continue;
        status = "failed";
      }
      settled.push({
        itemId: `agy:settle:${toolCallId}:${status}`,
        updates: [{
          sessionUpdate: "tool_call_update",
          toolCallId,
          ...(final.parentToolCallId ? { parentToolCallId: final.parentToolCallId } : {}),
          status: status as "completed" | "failed",
          ...(final.rawOutput !== undefined && status === final.status ? { rawOutput: final.rawOutput } : {}),
          ...(final.detail && status === final.status ? { detail: final.detail } : {}),
        }],
      });
    }
    return settled;
  }

  private childTurn(follow: ChildFollow, running: boolean): HistoryItem {
    return {
      // Keyed by where the sub-agent's transcript stood, so attaching again doesn't record the same start or end twice.
      itemId: `sub:${follow.parentToolCallId}:turn:${running ? "started" : "ended"}:${follow.tail?.state.lastStepIndex ?? -1}`,
      updates: [{ sessionUpdate: "ls_turn", state: running ? "started" : "ended", ...(running ? {} : { stopReason: "end_turn" as const }), parentToolCallId: follow.parentToolCallId }],
    };
  }

  /**
   * Starts following the sub-agents `items` spawned. With `collect`, what each
   * has done so far is added there (history, or a sub-agent just seen live);
   * without, only what it does from now on is shown.
   */
  private followChildren(watcher: DesktopWatcher, items: HistoryItem[], prefix: string, depth: number, collect?: HistoryItem[], owner?: string): void {
    if (depth >= MAX_SUBAGENT_DEPTH) return;
    for (const spawn of spawnsIn(items, prefix)) {
      if (watcher.children.has(spawn.childId)) continue;
      const follow: ChildFollow = {
        id: spawn.childId,
        parentToolCallId: spawn.toolCallId,
        prefix: `${spawn.childId.slice(0, 8)}/`,
        depth: depth + 1,
        running: false,
        detail: spawn.detail,
        ...(owner ? { callParent: owner } : {}),
      };
      watcher.children.set(spawn.childId, follow);
      const path = this.transcriptPathFor(spawn.childId);
      if (!path || !existsSync(path)) continue;
      const parsed = parseAntigravityTranscript(path, 0);
      follow.tail = new TranscriptTail(path, parsed.state, parsed.endOffset);
      follow.running = this.isConversationRunningInDesktop(spawn.childId);
      if (collect) {
        const outcome = this.childOutcome(watcher, follow);
        collect.push(...this.nestChildItems(parsed.items, follow), this.childTurn(follow, follow.running), ...(outcome ? [outcome] : []));
      }
      this.followChildren(watcher, parsed.items, follow.prefix, follow.depth, collect, follow.parentToolCallId);
      this.followDbChildren(watcher, spawn.childId, spawn.toolCallId, follow.prefix, follow.depth, collect);
    }
  }

  /**
   * Discovers swarm workers, Boost/Teamwork sub-agents, and `run_workflow`
   * agents linked via `parent_conversation_id` / `conversation_parents` /
   * live trajectory metadata even when their spawning tool output didn't echo
   * a JSON `conversationId`.
   */
  private followDbChildren(
    watcher: DesktopWatcher,
    parentId: string,
    parentToolCallId: string | undefined,
    prefix: string,
    depth: number,
    collect?: HistoryItem[],
    parentTail?: TranscriptTail,
  ): void {
    if (depth >= MAX_SUBAGENT_DEPTH) return;
    const rows = this.desktopRows();
    const metaEntries = this.trajectoryMetaCache?.entries;
    if (!rows && !metaEntries) return;

    // If the parent currently has an in-flight `invoke_subagent` or `swarm(action="add")`
    // waiting for its GENERIC output, defer DB-synthesizing brand-new children briefly so
    // `followChildren` attaches them to the real spawning tool call instead of duplicating cards.
    const open = parentTail?.state.openCalls;
    let hasPendingDirectSpawn = false;
    let openWorkflowToolCallId: string | undefined;
    if (open) {
      for (let idx = open.consumed; idx < open.calls.length; idx++) {
        const call = open.calls[idx]!;
        if (call.name === "invoke_subagent") {
          hasPendingDirectSpawn = true;
        } else if (call.name === "swarm") {
          const action = str(parseToolArgs(call.args).action);
          if (!action || action === "add") hasPendingDirectSpawn = true;
        } else if (call.name === "run_workflow") {
          openWorkflowToolCallId = `${prefix}${call.id || `agy:tc:${open.stepIndex}:${idx}`}`;
        }
      }
    }

    const candidates = new Map<string, { id: string; lastModified: number; row?: DesktopRow; meta?: TrajectoryMetaEntry }>();
    if (rows) {
      for (const row of rows.values()) {
        if (row.parent !== parentId || watcher.children.has(row.id)) continue;
        const meta = metaEntries?.get(row.id);
        if (meta?.sideQuestion) continue;
        const path = this.transcriptPathFor(row.id);
        if (row.killed && (!path || !existsSync(path))) continue;
        candidates.set(row.id, { id: row.id, lastModified: row.lastModified, row, meta });
      }
    }
    if (metaEntries) {
      for (const [id, meta] of metaEntries) {
        if (meta.parent !== parentId || meta.sideQuestion || watcher.children.has(id) || candidates.has(id)) continue;
        const path = this.transcriptPathFor(id);
        if (meta.killed && (!path || !existsSync(path))) continue;
        candidates.set(id, { id, lastModified: rows?.get(id)?.lastModified ?? 0, row: rows?.get(id), meta });
      }
    }

    const now = Date.now();
    const sorted = [...candidates.values()].sort((a, b) => a.lastModified - b.lastModified);
    for (const candidate of sorted) {
      const { id, row, meta } = candidate;
      if (hasPendingDirectSpawn && candidate.lastModified > 0 && now - candidate.lastModified < 10_000) {
        continue;
      }
      const inWorkflow = Boolean(openWorkflowToolCallId && (!row?.agentName || row.agentName === "self" || meta?.hidden));
      const effectiveParentToolCallId = inWorkflow ? openWorkflowToolCallId : parentToolCallId;
      const toolCallId = `${prefix}agy:child:${id}`;
      const path = this.transcriptPathFor(id);
      const inferredSwarm =
        Boolean(meta?.role?.startsWith("Swarm Worker")) ||
        row?.agentName === "monitor" ||
        Boolean(meta?.scriptName && !row?.agentName?.startsWith("teamwork") && !row?.agentName?.startsWith("Deep"));
      const inferredAgentType = inferredSwarm
        ? "swarm"
        : row?.agentName || meta?.agentType || (inWorkflow ? "workflow" : "swarm");
      const childTitle =
        meta?.role ||
        row?.title ||
        row?.agentName ||
        this.untitledTitle(id, path ?? "") ||
        (inWorkflow ? "Workflow Agent" : "Swarm Worker");
      const toolName = inferredAgentType === "workflow" ? "run_workflow" : inferredSwarm ? "swarm" : "invoke_subagent";
      const running = this.isConversationRunningInDesktop(id);
      const spawnUpdate: SessionUpdate = {
        sessionUpdate: "tool_call",
        toolCallId,
        ...(effectiveParentToolCallId ? { parentToolCallId: effectiveParentToolCallId } : {}),
        title: childTitle,
        name: toolName,
        kind: "other",
        status: running ? "in_progress" : "completed",
        detail: {
          type: "subagent",
          action: "spawn",
          name: childTitle,
          agentType: inferredAgentType,
          nativeSessionId: id,
          canCancel: true,
        },
      };
      const follow: ChildFollow = {
        id,
        parentToolCallId: toolCallId,
        prefix: `${id.slice(0, 8)}/`,
        depth: depth + 1,
        running,
        detail: spawnUpdate.detail as SubagentDetail,
        ...(effectiveParentToolCallId ? { callParent: effectiveParentToolCallId } : {}),
        synthetic: true,
      };
      watcher.children.set(id, follow);
      if (collect) {
        collect.push({ itemId: `agy:child-spawn:${id}`, updates: [spawnUpdate] });
      }
      if (path && existsSync(path)) {
        const parsed = parseAntigravityTranscript(path, 0);
        follow.tail = new TranscriptTail(path, parsed.state, parsed.endOffset);
        if (collect) {
          const outcome = this.childOutcome(watcher, follow);
          collect.push(...this.nestChildItems(parsed.items, follow), this.childTurn(follow, follow.running), ...(outcome ? [outcome] : []));
        }
        this.followChildren(watcher, parsed.items, follow.prefix, follow.depth, collect, toolCallId);
      } else if (collect) {
        const outcome = this.childOutcome(watcher, follow);
        collect.push(this.childTurn(follow, follow.running), ...(outcome ? [outcome] : []));
      }
      this.followDbChildren(watcher, id, toolCallId, follow.prefix, follow.depth, collect, follow.tail);
    }
  }

  /** New work from every followed sub-agent, and when each starts or stops. */
  private tickChildren(nativeId: string, watcher: DesktopWatcher): void {
    const discovered: HistoryItem[] = [];
    this.followDbChildren(watcher, nativeId, undefined, "", 0, discovered, watcher.tail);
    if (discovered.length > 0) this.emitTranscriptItems(nativeId, watcher, discovered);
    for (const follow of [...watcher.children.values()]) {
      const path = this.transcriptPathFor(follow.id);
      const out: HistoryItem[] = [];
      if (path && existsSync(path)) {
        // A sub-agent whose transcript appeared after its spawn was seen: everything in it is new.
        follow.tail ??= new TranscriptTail(path, newTranscriptParseState(), 0);
        try {
          const read = follow.tail.read(path);
          if (read.items.length > 0) {
            out.push(...this.nestChildItems(read.items, follow));
            this.followChildren(watcher, read.items, follow.prefix, follow.depth, out, follow.parentToolCallId);
          }
        } catch {
          // ignore unreadable sub-agent transcript
        }
      }
      this.followDbChildren(watcher, follow.id, follow.parentToolCallId, follow.prefix, follow.depth, out, follow.tail);
      const running = this.isConversationRunningInDesktop(follow.id);
      if (running !== follow.running) {
        follow.running = running;
        const open = follow.tail?.state.openCalls;
        if (!running && open && this.desktopRows()?.get(follow.id)?.killed) {
          // Killed with calls under way: they will never return (the app writes nothing more for them).
          follow.tail!.state.openCalls = undefined;
          const lost = lostCalls(open);
          if (lost) out.push(...this.nestChildItems([lost], follow));
        }
        const outcome = this.childOutcome(watcher, follow);
        out.push(this.childTurn(follow, running), ...(outcome ? [outcome] : []));
      }
      for (const item of out) {
        item.updates.forEach((update, idx) => {
          this.host?.update(this.id, nativeId, update, idx === item.updates.length - 1 ? item.itemId : undefined);
        });
      }
    }
  }

  private stopWatching(nativeId: string): void {
    const watcher = this.desktopWatchers.get(nativeId);
    if (!watcher) return;
    clearInterval(watcher.timer);
    this.desktopWatchers.delete(nativeId);
  }

  private startWatchingDesktopTranscript(
    nativeId: string,
    initial?: {
      path: string;
      state: TranscriptParseState;
      offset: number;
      pendingAskQuestion?: PendingDesktopAskQuestion;
    },
  ): DesktopWatcher {
    const existing = this.desktopWatchers.get(nativeId);
    if (existing) clearInterval(existing.timer);

    const path = initial?.path ?? this.transcriptPathFor(nativeId) ?? "";
    const state = initial?.state ?? newTranscriptParseState();
    const initialRunning = this.isConversationRunningInDesktop(nativeId);

    const watcher: DesktopWatcher = {
      tail: new TranscriptTail(path, state, initial?.offset ?? 0, this.desktopModelContextWindows),
      lastStepIndex: state.lastStepIndex ?? existing?.lastStepIndex ?? 0,
      running: initialRunning,
      detached: false,
      pollingInteractions: false,
      trajectoryId: existing?.trajectoryId,
      pendingAction: existing?.pendingAction,
      transcriptPending: initial?.pendingAskQuestion,
      resolvedStepIndices: existing?.resolvedStepIndices ?? new Set<number>(),
      selectedModel: existing?.selectedModel ?? this.host?.state(this.id, nativeId).get("agy-selected-model") ?? undefined,
      selectedMode:
        existing?.selectedMode ??
        parseAntigravityDesktopMode(this.host?.state(this.id, nativeId).get("agy-selected-mode") ?? undefined),
      lastModelLabel: state.lastModelLabel ?? existing?.lastModelLabel,
      goal: initial ? state.goal : existing?.goal,
      pendingClientMessages: existing?.pendingClientMessages ?? [],
      children: new Map(),
      timer: setInterval(() => this.tickWatcher(nativeId, watcher), 1500),
    };
    watcher.timer.unref?.();
    this.desktopWatchers.set(nativeId, watcher);
    this.desktopSessionStates.set(nativeId, watcher.pendingAction ? "waiting" : initialRunning ? "running" : "idle");
    if (initialRunning || watcher.transcriptPending) void this.pollDesktopInteractions(nativeId, watcher);
    return watcher;
  }

  private tickWatcher(nativeId: string, watcher: DesktopWatcher): void {
    void this.languageServer();
    let transcriptChanged = false;
    const currentPath = this.transcriptPathFor(nativeId);
    if (currentPath && existsSync(currentPath)) {
      try {
        const read = watcher.tail.read(currentPath);
        transcriptChanged = read.changed;
        const state = watcher.tail.state;
        if (state.lastStepIndex !== undefined) watcher.lastStepIndex = state.lastStepIndex;
        if (read.items.length > 0) {
          watcher.transcriptPending = read.pendingAskQuestion;
          watcher.goal = state.goal;
          if (state.lastModelLabel && state.lastModelLabel !== watcher.lastModelLabel) {
            watcher.lastModelLabel = state.lastModelLabel;
            watcher.selectedModel = state.lastModelLabel;
            this.host?.state(this.id, nativeId).set("agy-selected-model", state.lastModelLabel);
            void this.emitDesktopConfig(nativeId, state.lastModelLabel).catch(() => {});
          }
          this.emitTranscriptItems(nativeId, watcher, read.items);
          // A message that changes the running turn's mode (steering it with `/boost`, or the run
          // was seen starting before its message was written) says so with the turn's start again.
          const mode = antigravityTurnMode(state);
          if (watcher.running && mode !== watcher.turnMode && read.items.some((item) => item.itemId.startsWith("agy:user:"))) {
            watcher.turnMode = mode;
            this.host?.update(this.id, nativeId, { sessionUpdate: "ls_turn", state: "started", ...(mode ? { mode } : {}) });
          }
          const spawned: HistoryItem[] = [];
          this.followChildren(watcher, read.items, "", 0, spawned);
          this.emitTranscriptItems(nativeId, watcher, spawned);
        }
      } catch {
        // ignore stat/read errors
      }
    }
    this.tickChildren(nativeId, watcher);
    let nowRunning = this.isConversationRunningInDesktop(nativeId);
    if (nowRunning) {
      watcher.sentAt = undefined;
    } else if (watcher.sentAt && Date.now() - watcher.sentAt < 15_000) {
      // Sent from the phone a moment ago: the desktop records the run a little later, so this isn't the end of it.
      nowRunning = true;
    }
    if (nowRunning || watcher.pendingAction || transcriptChanged || watcher.transcriptPending) {
      void this.pollDesktopInteractions(nativeId, watcher);
    }
    if (nowRunning === watcher.running) return;
    watcher.running = nowRunning;
    const nextState = watcher.pendingAction ? "waiting" : nowRunning ? "running" : "idle";
    this.desktopSessionStates.set(nativeId, nextState);
    if (nowRunning) {
      watcher.turnMode = antigravityTurnMode(watcher.tail.state);
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_turn", state: "started", ...(watcher.turnMode ? { mode: watcher.turnMode } : {}) });
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_status", state: nextState, turnActive: true });
      return;
    }
    if (watcher.pendingAction) return;
    if (watcher.goal?.status === "active") {
      watcher.goal = null;
      watcher.tail.state.goal = null;
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_goal", goal: null });
    }
    this.host?.update(this.id, nativeId, { sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" });
    this.host?.update(this.id, nativeId, { sessionUpdate: "ls_status", state: "idle", turnActive: false });
    // Followed only for its turn and nobody is looking: let go, and attach again on next use.
    if (watcher.detached || !this.watchedSessions.has(nativeId)) {
      this.stopWatching(nativeId);
      this.host?.detached(this.id, nativeId);
    }
  }

  override async attach(nativeId: string, context: AttachContext): Promise<HistoryItem[]> {
    const transcriptPath = this.transcriptPathFor(nativeId);
    if (this.desktopMode || (transcriptPath && existsSync(transcriptPath))) {
      await this.ensureStarted();
      const parsed = transcriptPath
        ? parseAntigravityTranscript(transcriptPath, 0, this.desktopModelContextWindows)
        : undefined;
      const aliases = this.desktopAliasesFor(nativeId);
      const items = (parsed?.items ?? []).map((item) => {
        const aliasedId = aliases.get(item.itemId);
        return aliasedId ? { ...item, itemId: aliasedId } : item;
      });
      const watcher = this.startWatchingDesktopTranscript(
        nativeId,
        parsed && transcriptPath
          ? { path: transcriptPath, state: parsed.state, offset: parsed.endOffset, pendingAskQuestion: parsed.pendingAskQuestion }
          : undefined,
      );
      // Sub-agents' work so far, after the parent's (whose spawning calls it nests under).
      const childItems: HistoryItem[] = [];
      this.followChildren(watcher, parsed?.items ?? [], "", 0, childItems);
      this.followDbChildren(watcher, nativeId, undefined, "", 0, childItems);
      // Before the sub-agents' items: their outcome (in there) is newer than what a settled spawn carries.
      items.push(...this.settleOpenCalls(nativeId, watcher, [...items, ...childItems]), ...childItems);
      const running = watcher.running;
      const state = watcher.pendingAction ? "waiting" : running ? "running" : "idle";
      this.desktopSessionStates.set(nativeId, state);
      if (state === "idle" && watcher.goal?.status === "active") {
        // Antigravity's stop hook blocks termination while a goal is active; once the
        // conversation is idle without a pending interaction, the goal is no longer running.
        watcher.goal = null;
        watcher.tail.state.goal = null;
      }
      // Report state via ls_status (non-activity) instead of synthesizing ls_turn: ended;
      // opening an idle conversation to read it must not bump updatedAt or append turn-end rows.
      this.host?.update(this.id, nativeId, {
        sessionUpdate: "ls_status",
        state,
        turnActive: state === "running" || state === "waiting",
      });
      if (parsed?.goal !== undefined) {
        // Said once per change: every open used to log another "no goal" for sessions that never had one.
        const goal = watcher.goal ?? null;
        const said = JSON.stringify(goal);
        const memory = this.host?.state(this.id, nativeId);
        const before = memory?.get("agy-goal");
        if (before !== said && (goal !== null || before !== undefined || lastGoalStatusInItems(items) !== undefined)) {
          this.host?.update(this.id, nativeId, { sessionUpdate: "ls_goal", goal });
          memory?.set("agy-goal", said);
        }
      }
      if (state === "idle" && lastGoalStatusInItems(items) === "active") {
        items.push({
          itemId: `agy:goal-idle:${parsed?.lastStepIndex ?? items.length}`,
          updates: [{ sessionUpdate: "ls_goal", goal: null }],
        });
      }
      // Backfill context occupancy for already-imported sessions whose stored `usage_update` predated `contextWindow`.
      const latestContextUsage = (() => {
        for (let i = items.length - 1; i >= 0; i--) {
          const ups = items[i]!.updates;
          for (let j = ups.length - 1; j >= 0; j--) {
            const u = ups[j]!;
            if (
              u.sessionUpdate === "usage_update" &&
              typeof u.usedTokens === "number" &&
              u.usedTokens > 0 &&
              typeof u.contextWindow === "number" &&
              u.contextWindow > 0
            ) {
              return { usedTokens: u.usedTokens, contextWindow: u.contextWindow };
            }
          }
        }
        return undefined;
      })();
      if (latestContextUsage) {
        const snapshotKey = `${latestContextUsage.usedTokens}/${latestContextUsage.contextWindow}`;
        const memory = this.host?.state(this.id, nativeId);
        if (memory?.get("agy-context-usage") !== snapshotKey) {
          this.host?.update(this.id, nativeId, {
            sessionUpdate: "usage_update",
            usedTokens: latestContextUsage.usedTokens,
            contextWindow: latestContextUsage.contextWindow,
          });
          memory?.set("agy-context-usage", snapshotKey);
        }
      }
      void this.emitDesktopConfig(nativeId, watcher.selectedModel).catch(() => {});
      return items;
    }
    return super.attach(nativeId, context);
  }

  override async detach(nativeId: string): Promise<void> {
    const watcher = this.desktopWatchers.get(nativeId);
    if (watcher) {
      if (watcher.running || watcher.pendingAction) {
        // Keep watching until the active turn completes so turn end, pending questions, and final messages are recorded.
        watcher.detached = true;
      } else {
        this.stopWatching(nativeId);
      }
    }
    await super.detach(nativeId);
  }

  private async resolveDesktopTrajectory(
    conn: LanguageServerConnection,
    nativeId: string,
    watcher: DesktopWatcher,
    fallbackStepIndex: number,
  ): Promise<{ trajectoryId: string; stepIndex: number }> {
    let trajectoryId = watcher.pendingAction?.trajectoryId ?? watcher.trajectoryId;
    let stepIndex = fallbackStepIndex;
    if (!trajectoryId) {
      const resp = await callLanguageServer<{ steps?: CascadeTrajectoryStepPayload[] }>(
        conn,
        "GetCascadeTrajectorySteps",
        { cascadeId: nativeId, stepOffset: Math.max(0, watcher.lastStepIndex - 10) },
      );
      for (let idx = 0; idx < (resp.steps ?? []).length; idx++) {
        const s = resp.steps![idx]!;
        const info = s.metadata?.sourceTrajectoryStepInfo;
        if (info?.trajectoryId) trajectoryId = info.trajectoryId;
        if (s.type === "CORTEX_STEP_TYPE_ASK_QUESTION" && info?.stepIndex !== undefined) {
          stepIndex = info.stepIndex;
        }
      }
    }
    if (!trajectoryId) {
      throw RpcError.app("agent_unavailable", "未能定位当前 Antigravity 交互轨迹，请在桌面端确认");
    }
    return { trajectoryId, stepIndex };
  }

  override async answerQuestion(
    nativeId: string,
    requestId: string,
    answers: QuestionAnswer[],
  ): Promise<void> {
    const watcher = this.desktopWatchers.get(nativeId);
    if (watcher?.pendingAction?.kind === "question" && watcher.pendingAction.requestId === requestId) {
      const pending = watcher.pendingAction;
      const conn = await this.requireConnection("回答");
      const { trajectoryId, stepIndex } = await this.resolveDesktopTrajectory(conn, nativeId, watcher, pending.stepIndex);
      const responses = pending.questions.map((q, idx) => {
        const qId = `q_${idx}`;
        const ans = answers.find((a) => a.id === qId) ?? answers[idx];
        const opts = q.options ?? [];
        const chosenValues = (ans?.values ?? []).map((v) => v.trim()).filter(Boolean);
        const selectedOptionIds: string[] = [];
        const writeInParts: string[] = [];
        for (const val of chosenValues) {
          const matchedOpt = opts.find((o) => o.id === val || o.text === val);
          if (matchedOpt) {
            selectedOptionIds.push(matchedOpt.id);
          } else {
            writeInParts.push(val);
          }
        }
        if (ans?.other?.trim()) {
          writeInParts.push(ans.other.trim());
        }
        const writeInResponse = writeInParts.join("\n");
        const skipped = selectedOptionIds.length === 0 && !writeInResponse;
        return {
          question: q.question,
          isMultiSelect: Boolean(q.isMultiSelect),
          options: opts.map((o) => ({ id: o.id, text: o.text })),
          selectedOptionIds,
          ...(writeInResponse ? { writeInResponse } : {}),
          skipped,
        };
      });

      await callLanguageServer(conn, "HandleCascadeUserInteraction", {
        cascadeId: nativeId,
        interaction: {
          trajectoryId,
          stepIndex,
          askQuestion: {
            cancelled: false,
            responses,
          },
        },
      });
      this.clearDesktopPendingAction(nativeId, watcher, { answers });
      return;
    }
    await super.answerQuestion(nativeId, requestId, answers);
  }

  private async submitDesktopPermissionInteraction(
    conn: LanguageServerConnection,
    nativeId: string,
    pending: DesktopPendingPermissionAction,
    allow: boolean,
  ): Promise<void> {
    const interactionPayload: Record<string, unknown> = {
      trajectoryId: pending.trajectoryId,
      stepIndex: pending.stepIndex,
    };
    if (pending.interactionType === "runCommand") {
      interactionPayload.runCommand = {
        confirm: allow,
        proposedCommandLine: pending.proposedCommandLine ?? "",
        submittedCommandLine: pending.proposedCommandLine ?? "",
      };
    } else if (pending.interactionType === "filePermission") {
      interactionPayload.filePermission = {
        allow,
        ...(pending.absolutePathUri ? { absolutePathUri: pending.absolutePathUri } : {}),
      };
    } else if (pending.interactionType === "permission") {
      interactionPayload.permission = { allow };
    } else {
      interactionPayload[pending.interactionType] = { confirm: allow };
    }

    await callLanguageServer(conn, "HandleCascadeUserInteraction", {
      cascadeId: nativeId,
      interaction: interactionPayload,
    });
  }

  override async respondPermission(
    nativeId: string,
    requestId: string,
    optionId: string,
  ): Promise<void> {
    const watcher = this.desktopWatchers.get(nativeId);
    if (watcher?.pendingAction && watcher.pendingAction.requestId === requestId) {
      const pending = watcher.pendingAction;
      const conn = await this.requireConnection("确认");
      if (pending.kind === "question") {
        const { trajectoryId, stepIndex } = await this.resolveDesktopTrajectory(conn, nativeId, watcher, pending.stepIndex);
        const cancelled = optionId === "cancel";
        const responses = pending.questions.map((q) => ({
          question: q.question,
          isMultiSelect: Boolean(q.isMultiSelect),
          options: (q.options ?? []).map((o) => ({ id: o.id, text: o.text })),
          selectedOptionIds: [],
          skipped: true,
        }));
        await callLanguageServer(conn, "HandleCascadeUserInteraction", {
          cascadeId: nativeId,
          interaction: {
            trajectoryId,
            stepIndex,
            askQuestion: {
              cancelled,
              responses,
            },
          },
        });
        this.clearDesktopPendingAction(nativeId, watcher, { optionId });
        return;
      }

      const allow = optionId !== "reject" && optionId !== "cancel";
      await this.submitDesktopPermissionInteraction(conn, nativeId, pending, allow);
      this.clearDesktopPendingAction(nativeId, watcher, { optionId });
      return;
    }
    await super.respondPermission(nativeId, requestId, optionId);
  }

  override async createSession(options: { cwd: string; model?: string }): Promise<DiscoveredSession> {
    if (!this.desktopMode) return super.createSession(options);
    await this.ensureStarted();
    const conn = await this.requireConnection("新建会话");
    const requestedModel = await this.resolvePlanModelEnum(conn, "", options.model);
    const response = await callLanguageServer<{ cascadeId?: string }>(conn, "StartCascade", {
      source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
      workspaceUris: [pathToFileURL(options.cwd).href],
      requestedModel,
    });
    const nativeId = response.cascadeId;
    if (!nativeId) throw RpcError.app("agent_unavailable", "Antigravity 未返回新会话 ID");
    const watcher = this.startWatchingDesktopTranscript(nativeId);
    const selectedModel = options.model ?? requestedModel;
    watcher.selectedModel = selectedModel;
    this.host?.state(this.id, nativeId).set("agy-selected-model", selectedModel);
    void this.emitDesktopConfig(nativeId, selectedModel).catch(() => {});
    const now = Date.now();
    return { nativeId, cwd: options.cwd, createdAt: now, updatedAt: now, state: "idle" };
  }

  /** The transcript step an item of ours came from (the phone's own messages are aliased to theirs). */
  private stepOfItem(nativeId: string, itemId: string): number {
    let id = itemId;
    if (id.startsWith("local-")) id = [...this.desktopAliasesFor(nativeId)].find(([, alias]) => alias === itemId)?.[0] ?? id;
    const match = /^agy:[a-z-]+:(\d+)/.exec(id);
    if (!match) throw RpcError.app("not_supported", "Antigravity 只能从它自己记录的消息处分叉");
    return Number(match[1]);
  }

  /**
   * The step a fork ends at: the end of the turn holding `upTo` (or of the
   * whole conversation). Antigravity forks only at a turn's last step, right
   * before the next user message; the trajectory (not the transcript, which
   * skips some steps) says which that is.
   */
  private async forkStepFor(conn: LanguageServerConnection, nativeId: string, upTo?: { itemId: string }): Promise<number> {
    const from = upTo ? this.stepOfItem(nativeId, upTo.itemId) : undefined;
    const transcriptPath = this.transcriptPathFor(nativeId);
    const lastKnown = this.desktopWatchers.get(nativeId)?.lastStepIndex
      ?? (transcriptPath && existsSync(transcriptPath) ? parseAntigravityTranscript(transcriptPath, 0).lastStepIndex : undefined)
      ?? 0;
    const resp = await callLanguageServer<{ steps?: CascadeTrajectoryStepPayload[] }>(
      conn,
      "GetCascadeTrajectorySteps",
      { cascadeId: nativeId, stepOffset: from ?? Math.max(0, lastKnown - 4) },
      30_000,
    );
    const base = from ?? Math.max(0, lastKnown - 4);
    const steps = (resp.steps ?? []).map((step, idx) => ({
      index: step.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? base + idx,
      user: step.type === "CORTEX_STEP_TYPE_USER_INPUT",
    }));
    const nextUser = from === undefined ? undefined : steps.find((step) => step.user && step.index > from);
    const end = nextUser ? steps.filter((step) => step.index < nextUser.index).at(-1) : steps.at(-1);
    if (!end || end.user) throw RpcError.app("not_supported", "这条消息之后还没有回复，无法从这里分叉");
    return end.index;
  }

  override async fork(nativeId: string, options: ForkOptions): Promise<DiscoveredSession> {
    if (!this.isDesktopSession(nativeId)) return super.fork(nativeId, options);
    // A fork into a worktree is made by replaying the conversation into a new session there.
    if (options.cwd !== options.sourceCwd) throw RpcError.app("not_supported", "Antigravity 的原生分叉只能留在同一目录");
    const conn = await this.requireConnection("分叉");
    if (!options.upTo && (this.desktopWatchers.get(nativeId)?.running || this.isConversationRunningInDesktop(nativeId))) {
      throw RpcError.app("busy", "这个会话正在运行：等这一轮结束再分叉");
    }
    const forkAtStepIndex = await this.forkStepFor(conn, nativeId, options.upTo);
    let response: { newCascadeId?: string };
    try {
      response = await callLanguageServer<{ newCascadeId?: string }>(conn, "ForkConversation", { sourceCascadeId: nativeId, forkAtStepIndex });
    } catch (error) {
      throw RpcError.app("not_supported", error instanceof Error ? error.message : String(error));
    }
    if (!response.newCascadeId) throw RpcError.app("not_supported", "Antigravity 未返回分叉后的会话 ID");
    const now = Date.now();
    return { nativeId: response.newCascadeId, cwd: options.cwd, createdAt: now, updatedAt: now, state: "idle" };
  }

  async rename(nativeId: string, title: string): Promise<void> {
    if (!this.isDesktopSession(nativeId)) return;
    const conn = await this.requireConnection("改名");
    await callLanguageServer(conn, "UpdateConversationAnnotations", { cascadeId: nativeId, annotations: { title }, mergeAnnotations: true });
    this.desktopRowsCache = undefined;
  }

  async archive(nativeId: string, archived: boolean): Promise<void> {
    if (!this.isDesktopSession(nativeId)) return;
    // The index lags the app (and never hears of this with the app closed): it must not undo the user's unarchive.
    if (archived) this.unarchivedHere.delete(nativeId);
    else this.unarchivedHere.add(nativeId);
    const conn = await this.languageServer();
    // Archiving still holds in LinkShell when the app is closed; the desktop catches up next time.
    if (!conn) return;
    await callLanguageServer(conn, "UpdateConversationAnnotations", { cascadeId: nativeId, annotations: { archived }, mergeAnnotations: true }).catch(() => {});
    this.trajectoryMetaCache = undefined;
  }

  override async delete(nativeId: string): Promise<void> {
    if (!this.isDesktopSession(nativeId)) return super.delete(nativeId);
    const conn = await this.requireConnection("删除");
    await callLanguageServer(conn, "DeleteCascadeTrajectory", { cascadeId: nativeId });
    this.stopWatching(nativeId);
    this.desktopSessionStates.delete(nativeId);
    this.desktopRowsCache = undefined;
  }

  async goal(nativeId: string, change: GoalChange): Promise<SessionGoal | null> {
    if (!this.isDesktopSession(nativeId)) {
      throw RpcError.app("not_supported", "这个 Agent 通过 /goal 命令管理目标");
    }
    const watcher = this.desktopWatchers.get(nativeId);
    if (change.action === "get") {
      return watcher?.goal ?? null;
    }
    if (change.action === "clear") {
      await this.prompt(nativeId, [{ type: "text", text: "/goal clear" }], `goal-${Date.now()}`);
      return null;
    }
    if (change.action === "set") {
      const nextGoal: SessionGoal = { objective: change.objective, status: "active" };
      await this.prompt(nativeId, [{ type: "text", text: `/goal ${change.objective}` }], `goal-${Date.now()}`);
      return nextGoal;
    }
    return watcher?.goal ?? null;
  }

  readSwarm(
    nativeId: string,
    opts: {
      afterSeq?: number;
      postSeq?: number;
      screenshotPath?: string;
      subagents?: readonly SubagentInfo[];
      activeToolByNativeId?: ReadonlyMap<string, string>;
    },
  ): MethodResult<"sessions.swarm"> {
    const activeToolByNativeId = new Map<string, string>(opts.activeToolByNativeId);
    const watcher = this.desktopWatchers.get(nativeId);
    if (watcher) {
      if (watcher.running) {
        const title = activeToolTitle(watcher.tail.state.openCalls);
        if (title) activeToolByNativeId.set(nativeId, title);
      }
      for (const follow of watcher.children.values()) {
        if (!follow.running) continue;
        const title = activeToolTitle(follow.tail?.state.openCalls);
        if (title) activeToolByNativeId.set(follow.id, title);
      }
    }

    const readOpts = { ...opts, activeToolByNativeId };
    const desktopDataDir = this.desktop()?.dataDir;
    if (desktopDataDir) {
      const result = readAntigravitySwarm(desktopDataDir, nativeId, readOpts);
      if (result.swarm) return result;
    }

    const env = this.options.env ?? process.env;
    const home = env.HOME || env.USERPROFILE || homedir();
    const agyDataDir = join(home, ".gemini", "antigravity-cli");
    if (agyDataDir !== desktopDataDir) {
      return readAntigravitySwarm(agyDataDir, nativeId, readOpts);
    }
    return { swarm: null };
  }

  private echoDesktopMessage(nativeId: string, clientMessageId: string, blocks: ContentBlock[]): void {
    for (const block of blocks) {
      this.host?.update(this.id, nativeId, { sessionUpdate: "user_message_chunk", messageId: `local-${clientMessageId}`, content: block });
    }
    this.host?.update(
      this.id,
      nativeId,
      { sessionUpdate: "ls_message_done", messageId: `local-${clientMessageId}`, role: "user" },
      `local-${clientMessageId}`,
    );
  }

  override async prompt(
    nativeId: string,
    content: ContentBlock[],
    clientMessageId: string,
    context?: string,
  ): Promise<"started" | "steered" | "queued"> {
    if (!this.isDesktopSession(nativeId)) {
      return super.prompt(nativeId, content, clientMessageId, context);
    }
    const desktop = this.desktop();
    const conn = await this.requireConnection("发送消息");
    let text = content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n")
      .trim();
    const imageBlocks = content.filter((block): block is Extract<ContentBlock, { type: "image" }> => block.type === "image");
    const attachmentBlocks = content.filter(
      (block): block is Extract<ContentBlock, { type: "resource_link" | "resource" | "audio" }> =>
        block.type === "resource_link" || block.type === "resource" || block.type === "audio",
    );
    if (!text && imageBlocks.length === 0 && attachmentBlocks.length === 0) {
      throw RpcError.app("invalid_params", "没有可发送的内容");
    }

    let watcher = this.desktopWatchers.get(nativeId);
    if (!watcher) {
      const transcriptPath = this.transcriptPathFor(nativeId);
      const parsed = transcriptPath && existsSync(transcriptPath) ? parseAntigravityTranscript(transcriptPath, 0) : undefined;
      watcher = this.startWatchingDesktopTranscript(
        nativeId,
        parsed && transcriptPath ? { path: transcriptPath, state: parsed.state, offset: parsed.endOffset, pendingAskQuestion: parsed.pendingAskQuestion } : undefined,
      );
      this.followChildren(watcher, parsed?.items ?? [], "", 0);
    }

    let displayBlocks: ContentBlock[] = content;
    if (GOAL_STOP.test(text) && imageBlocks.length === 0 && attachmentBlocks.length === 0) {
      const hadGoal = watcher.goal?.status === "active";
      watcher.goal = null;
      if (!hadGoal) {
        // Nothing for the agent to stop: only the phone's record changes.
        this.echoDesktopMessage(nativeId, clientMessageId, content);
        this.host?.update(this.id, nativeId, { sessionUpdate: "ls_goal", goal: null });
        return "started";
      }
      // The goal is enforced by the agent's stop hook: only the agent can end it (with <!-- GOAL_CANCELLED -->).
      text = "请停止并取消当前的 /goal 目标。";
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_goal", goal: null });
    } else if (/^\/goal(?:\s+|$)/i.test(text)) {
      const objective = text.replace(/^\/goal(?:\s+|$)/i, "").trim() || "持续目标";
      watcher.goal = { objective, status: "active" };
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_goal", goal: watcher.goal });
      displayBlocks = content.map((block) =>
        block.type === "text" && /^\/goal(?:\s+|$)/i.test(block.text.trim()) ? { type: "text", text: objective } : block,
      );
    } else if (watcher.goal?.status === "complete") {
      watcher.goal = null;
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_goal", goal: null });
    }

    const unwrapDesktopFileUri = (raw: string): string | undefined => {
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      if (trimmed.startsWith("file://")) {
        const clean = trimmed.replace(/[?#].*$/, "");
        const after = clean.slice("file://".length);
        if (/^\/+[A-Za-z]:[\\/]/.test(after)) return after.replace(/^\/+/, "");
        try {
          return fileURLToPath(clean);
        } catch {
          return after;
        }
      }
      if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) return trimmed;
      return undefined;
    };
    const toDesktopFileUri = (localPath: string): string => {
      if (/^[A-Za-z]:[\\/]/.test(localPath)) {
        const normalized = localPath.replace(/\\/g, "/");
        return `file:///${normalized
          .split("/")
          .map((seg, idx) => (idx === 0 ? seg : encodeURIComponent(seg)))
          .join("/")}`;
      }
      try {
        return pathToFileURL(localPath).href;
      } catch {
        return `file://${localPath}`;
      }
    };
    const decodeAttachmentUriName = (uri: string): string => {
      const stripped = uri.startsWith("attachment:") ? uri.slice("attachment:".length) : uri;
      try {
        return decodeURIComponent(stripped);
      } catch {
        return stripped;
      }
    };
    const ensureUploadDir = (): string | undefined => {
      if (!desktop) return undefined;
      const uploadDir = join(desktop.dataDir, "brain", nativeId, ".user_uploaded");
      try {
        mkdirSync(uploadDir, { recursive: true });
      } catch {
        // ignore mkdir error
      }
      return uploadDir;
    };
    const saveUploadedBytes = (prefix: string, ext: string, base64: string): string | undefined => {
      const uploadDir = ensureUploadDir();
      if (!uploadDir) return undefined;
      const safeExt = ext.replace(/[^a-z0-9._-]/gi, "") || "bin";
      const filePath = join(uploadDir, `${prefix}_${Date.now()}_${randomBytes(4).toString("hex")}.${safeExt}`);
      try {
        writeFileSync(filePath, Buffer.from(base64, "base64"));
        return filePath;
      } catch {
        return undefined;
      }
    };

    const media: { mimeType: string; inlineData: string; thumbnail: string; uri?: string }[] = [];
    const attachmentLines: string[] = [];
    const embeddedContexts: string[] = [];

    for (const img of imageBlocks) {
      if (!img.data) continue;
      const savedUri = saveUploadedBytes("media", extForMimeType(img.mimeType), img.data);
      media.push({
        mimeType: img.mimeType,
        inlineData: img.data,
        thumbnail: img.data,
        ...(savedUri ? { uri: savedUri } : {}),
      });
    }

    const isNativeVisionImageMime = (mime?: string) =>
      Boolean(mime && /^image\/(png|jpe?g|webp|gif)$/i.test(mime.split(";")[0]?.trim() ?? ""));

    for (const block of attachmentBlocks) {
      if (block.type === "resource_link") {
        const localPath = unwrapDesktopFileUri(block.uri);
        const isImg =
          isNativeVisionImageMime(block.mimeType) ||
          (!block.mimeType && /\.(png|jpe?g|gif|webp)$/i.test(localPath ?? block.name ?? block.uri));
        if (localPath && isImg && existsSync(localPath)) {
          try {
            const info = statSync(localPath);
            if (info.isFile() && info.size > 0 && info.size * 1.37 <= MAX_INLINE_IMAGE) {
              const data = readFileSync(localPath).toString("base64");
              const mimeType = isNativeVisionImageMime(block.mimeType)
                ? block.mimeType!.split(";")[0]!.trim()
                : /\.png$/i.test(localPath)
                  ? "image/png"
                  : /\.webp$/i.test(localPath)
                    ? "image/webp"
                    : /\.gif$/i.test(localPath)
                      ? "image/gif"
                      : "image/jpeg";
              media.push({ mimeType, inlineData: data, thumbnail: data, uri: localPath });
              continue;
            }
          } catch {
            // Fall through to link reference if image read fails.
          }
        }
        if (localPath) {
          const label = block.name || basename(localPath) || localPath;
          attachmentLines.push(`[@${label}](${toDesktopFileUri(localPath)})`);
        } else {
          const label = block.name || block.uri;
          attachmentLines.push(`[${label}](${block.uri})`);
        }
        continue;
      }

      if (block.type === "resource") {
        const res = block.resource;
        const label = decodeAttachmentUriName(res.uri);
        if (typeof res.text === "string") {
          const localPath = unwrapDesktopFileUri(res.uri);
          if (localPath) {
            attachmentLines.push(`[@${basename(localPath) || label}](${toDesktopFileUri(localPath)})`);
          }
          embeddedContexts.push(`<context ref="${label}">\n${res.text}\n</context>`);
        } else if (typeof res.blob === "string" && res.blob.length > 0) {
          const mimeType = res.mimeType || "application/octet-stream";
          if (isNativeVisionImageMime(mimeType)) {
            const savedUri = saveUploadedBytes("media", extForMimeType(mimeType), res.blob);
            media.push({
              mimeType,
              inlineData: res.blob,
              thumbnail: res.blob,
              ...(savedUri ? { uri: savedUri } : {}),
            });
          } else {
            const extMatch = /\.([a-z0-9]{1,8})$/i.exec(label);
            const savedPath = saveUploadedBytes("file", extMatch?.[1] ?? "bin", res.blob);
            if (savedPath) {
              attachmentLines.push(`[@${label || basename(savedPath)}](${toDesktopFileUri(savedPath)})`);
            }
          }
        }
        continue;
      }

      if (block.type === "audio" && block.data) {
        const savedPath = saveUploadedBytes("audio", extForMimeType(block.mimeType), block.data);
        if (savedPath) {
          attachmentLines.push(`[@${basename(savedPath)}](${toDesktopFileUri(savedPath)})`);
        }
      }
    }

    const attachmentSuffix = [...attachmentLines, ...embeddedContexts].join("\n\n").trim();

    const planModel = await this.resolvePlanModelEnum(conn, nativeId, watcher.selectedModel);
    const inherited = await this.inheritedSettings(conn, nativeId);
    const explicitMode = this.persistedDesktopMode(nativeId);
    if (explicitMode) watcher.selectedMode = explicitMode;
    const autoExecutionPolicy = explicitMode
      ? policyFromDesktopMode(explicitMode)
      : inherited.autoExecutionPolicy;

    // A known command goes as the desktop sends it (a slash-command item), so the agent gets its instructions.
    const items: Record<string, unknown>[] = [];
    if (context) items.push({ text: `${context}\n\n` });
    const slash = SLASH.exec(text);
    const command = slash ? (await this.slashCommands(conn, nativeId, planModel)).find((entry) => entry.name === slash[1]) : undefined;
    if (command) {
      items.push({ item: { slashCommand: { info: command.info } } });
      const rest = slash?.[2]?.trim();
      const tail = [rest, attachmentSuffix].filter(Boolean).join("\n\n");
      if (tail) items.push({ text: rest ? ` ${tail}` : `\n\n${tail}` });
    } else if (text && attachmentSuffix) {
      items.push({ text: `${text}\n\n${attachmentSuffix}` });
    } else if (text) {
      items.push({ text });
    } else if (attachmentSuffix) {
      items.push({ text: attachmentSuffix });
    } else {
      items.push({ text: "请查看附图" });
    }

    // Only an acknowledgment or the matching native transcript can confirm this outbox entry.
    // Echoing before the request succeeds removes the phone's ability to retry a rejected send.
    const displayText = displayBlocks.flatMap((b) => b.type === "text" ? [b.text] : []).join("\n").trim();
    const sentText = items.flatMap((i) => typeof i.text === "string" ? [i.text] : []).join("").trim();
    const pending: DesktopWatcher["pendingClientMessages"][number] = { clientMessageId, texts: [text, displayText, sentText] };
    pending.confirm = () => {
      pending.confirm = undefined;
      this.echoDesktopMessage(nativeId, clientMessageId, displayBlocks);
    };
    watcher.pendingClientMessages.push(pending);

    const steering = watcher.running || this.isConversationRunningInDesktop(nativeId);
    if (!steering) {
      watcher.sentAt = Date.now();
      this.desktopRowsCache = undefined;
      watcher.running = true;
      this.desktopSessionStates.set(nativeId, "running");
      // The message isn't in the transcript yet: its own slash command, or the plan mode or goal it continues.
      const state = watcher.tail.state;
      watcher.turnMode = antigravitySlashMode(text) ?? (state.planMode ? "plan" : undefined) ?? (state.goal?.status === "active" ? "goal" : undefined);
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_turn", state: "started", ...(watcher.turnMode ? { mode: watcher.turnMode } : {}) });
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_status", state: "running", turnActive: true });
    }

    const sendBody = {
      cascadeId: nativeId,
      items,
      ...(media.length > 0 ? { media } : {}),
      cascadeConfig: {
        plannerConfig: {
          supportsLatexRendering: true,
          ...(autoExecutionPolicy
            ? { toolConfig: { runCommand: { autoCommandConfig: { autoExecutionPolicy } } } }
            : {}),
          planModel,
          useAiCredits: inherited.useAiCredits ?? false,
        },
        executorConfig: {
          useCoreDirect: true,
        },
        conversationHistoryConfig: {},
      },
      customAgentSpec: {
        builtinAgent: {
          defaultAgent: {
            isGoogle: false,
            isInteractive: true,
            surface: "AGENT_SURFACE_HUB",
          },
        },
      },
    };

    try {
      await callLanguageServer(conn, "SendUserCascadeMessage", sendBody);
    } catch (error) {
      // A native echo may arrive before the HTTP response (or instead of a lost response).
      if (!pending.confirm) return steering ? "steered" : "started";
      const pendingIdx = watcher.pendingClientMessages.findIndex((p) => p.clientMessageId === clientMessageId);
      if (pendingIdx >= 0) watcher.pendingClientMessages.splice(pendingIdx, 1);
      this.host?.update(this.id, nativeId, {
        sessionUpdate: "ls_error",
        code: "send_failed",
        message: error instanceof Error ? error.message : String(error),
      });
      if (!steering) {
        watcher.sentAt = undefined;
        watcher.running = false;
        this.desktopSessionStates.set(nativeId, "idle");
        this.host?.update(this.id, nativeId, { sessionUpdate: "ls_turn", state: "ended", stopReason: "error" });
        this.host?.update(this.id, nativeId, { sessionUpdate: "ls_status", state: "idle", turnActive: false });
      }
      throw error;
    }

    pending.confirm?.();
    return steering ? "steered" : "started";
  }

  override async cancelSubagent(nativeId: string, childId: string): Promise<void> {
    if (!this.isDesktopSession(nativeId)) return super.cancelSubagent(nativeId, childId);
    // Only a conversation this one spawned (directly or through its sub-agents) may be stopped from here.
    let parent = this.parentOfDesktopConversation(childId);
    for (let depth = 0; parent && parent !== nativeId && depth < 10; depth++) {
      parent = this.parentOfDesktopConversation(parent);
    }
    if (parent !== nativeId) throw RpcError.app("not_supported", "这个子代理不属于当前会话");
    const conn = await this.requireConnection("停止子代理");
    await callLanguageServer(conn, "CancelCascadeInvocation", { cascadeId: childId, killBackgroundTasks: false });
  }

  override async sendQueuedNow(nativeId: string): Promise<void> {
    if (this.isDesktopSession(nativeId)) {
      await this.cancel(nativeId);
      return;
    }
    await super.sendQueuedNow(nativeId);
  }

  override async cancel(nativeId: string): Promise<void> {
    if (this.isDesktopSession(nativeId)) {
      const watcher = this.desktopWatchers.get(nativeId);
      const active = Boolean(watcher?.running || watcher?.pendingAction || this.isConversationRunningInDesktop(nativeId));
      if (active) {
        const conn = await this.requireConnection("停止回合");
        try {
          await callLanguageServer(conn, "CancelCascadeInvocation", {
            cascadeId: nativeId,
            killBackgroundTasks: false,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // Treat an already-finished cascade as settled; propagate real transport/server failures honestly
          // instead of falsely marking an active desktop turn as cancelled.
          if (!/not running|already (?:idle|finished|completed|stopped|cancelled)|no active/i.test(message)) {
            throw error instanceof RpcError ? error : RpcError.app("busy", `没能停止 Antigravity 当前回合：${message}`);
          }
        }
      } else {
        const conn = await this.languageServer();
        if (conn) {
          await callLanguageServer(conn, "CancelCascadeInvocation", {
            cascadeId: nativeId,
            killBackgroundTasks: false,
          }).catch(() => {});
        }
      }
      if (watcher) {
        if (watcher.pendingAction) {
          this.clearDesktopPendingAction(nativeId, watcher, { optionId: "cancel" });
        }
        watcher.sentAt = undefined;
        watcher.running = false;
      }
      this.desktopSessionStates.set(nativeId, "idle");
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_turn", state: "ended", stopReason: "cancelled" });
      this.host?.update(this.id, nativeId, { sessionUpdate: "ls_status", state: "idle", turnActive: false });
      return;
    }
    await super.cancel(nativeId);
  }

  override async setConfig(nativeId: string, optionId: string, value: string): Promise<void> {
    if (this.isDesktopSession(nativeId)) {
      if (optionId === "model") {
        const watcher = this.desktopWatchers.get(nativeId);
        if (watcher) watcher.selectedModel = value;
        this.host?.state(this.id, nativeId).set("agy-selected-model", value);
        await this.emitDesktopConfig(nativeId, value);
        return;
      }
      if (optionId === "mode") {
        const mode = parseAntigravityDesktopMode(value);
        if (!mode) throw RpcError.app("invalid_params", `未知的权限模式：${value}`);
        const watcher = this.desktopWatchers.get(nativeId);
        if (watcher) watcher.selectedMode = mode;
        this.host?.state(this.id, nativeId).set("agy-selected-mode", mode);
        await this.emitDesktopConfig(nativeId, undefined, mode);
        if (mode === "turbo" && watcher?.pendingAction?.kind === "permission") {
          const conn = await this.languageServer();
          if (conn) {
            await this.submitDesktopPermissionInteraction(conn, nativeId, watcher.pendingAction, true)
              .then(() => {
                if (watcher.pendingAction?.kind === "permission") {
                  this.clearDesktopPendingAction(nativeId, watcher, { optionId: "allow" });
                }
              })
              .catch(() => {});
          }
        }
        return;
      }
      throw RpcError.app("not_supported", `Antigravity 暂不支持设置 ${optionId}`);
    }
    await super.setConfig(nativeId, optionId, value);
  }
}
