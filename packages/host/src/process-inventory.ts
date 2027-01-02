import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type LinkShellProcessKind =
  | "host"
  | "sidecar"
  | "menubar"
  | "mac-helper"
  | "mac-fusion"
  | "windows-media"
  | "windows-viewer"
  | "windows-screen"
  | "windows-app"
  | "legacy-bridge"
  | "node-helper";

export interface RawProcessEntry {
  pid: number;
  ppid: number;
  pgid?: number;
  elapsed?: string;
  executablePath?: string;
  commandLine: string;
  envHome?: string;
}

export interface ClassifiedProcess {
  pid: number;
  ppid: number;
  pgid?: number;
  kind: LinkShellProcessKind;
  commandLine: string;
  executablePath?: string;
  /** Resolved LINKSHELL_HOME matched by marker/argv/pid-file or default-home heuristic. */
  home: string;
  /** True when the process explicitly matched this home via `--home`, `LINKSHELL_HOME`, PID file, or bundle path. */
  explicitHome: boolean;
  /** Enclosing macOS `.app` bundle or Windows standalone directory when detectable. */
  bundlePath?: string;
  /** True if spawned from `<home>/LinkShell.app` (unpacked CLI helper bundle). */
  isUnpackedBundle: boolean;
  /** True if this process is the current PID, an ancestor, or explicitly excluded. */
  protectedSelfOrAncestor: boolean;
}

export interface ProcessInventory {
  home: string;
  platform: NodeJS.Platform;
  currentPid: number;
  ancestorPids: number[];
  processes: ClassifiedProcess[];
  /** Stale/orphan artifact files present under `home` or `tmpdir()` (e.g. `bridge.pid`, stale sockets/locks). */
  legacyArtifacts: string[];
  /** Path to `<home>/LinkShell.app` if present on macOS (dual-bundle indicator). */
  unpackedBundlePath?: string;
}

export interface ClassifyOptions {
  home: string;
  platform?: NodeJS.Platform;
  defaultHome?: string;
  currentPid?: number;
  excludePids?: Iterable<number>;
  knownHomePids?: ReadonlySet<number>;
  bridgePid?: number | null;
  programFiles?: string;
}

export interface InventoryOptions {
  home?: string;
  platform?: NodeJS.Platform;
  defaultHome?: string;
  currentPid?: number;
  excludePids?: Iterable<number>;
  programFiles?: string;
  enumerate?: () => Promise<RawProcessEntry[]>;
  readProcessEnvHome?: (pids: number[]) => Promise<Map<number, string>>;
}

function pathApi(platform: NodeJS.Platform) {
  return platform === "win32" ? win32 : posix;
}

/** The filesystem questions behind physical path identity; injectable so other platforms' aliases can be tested. */
export interface PhysicalPathFs {
  realpath(path: string): string;
  stat(path: string): { dev: bigint; ino: bigint };
}

const nodePhysicalPathFs: PhysicalPathFs = {
  realpath: (path) => realpathSync.native(path),
  stat: (path) => {
    const stats = statSync(path, { bigint: true });
    return { dev: stats.dev, ino: stats.ino };
  },
};

export function normalizeHomePath(value: string, platform: NodeJS.Platform = process.platform): string {
  const api = pathApi(platform);
  // Windows names one directory both `C:\Users\RUNNER~1` and `C:\Users\runneradmin`: .NET-launched processes
  // see the long name while Node keeps whichever it was given. Only this machine's own filesystem can say which
  // spellings are one directory, and only for paths that exist; everything else stays lexical.
  let physical: string | undefined;
  if (platform === "win32" && process.platform === "win32") {
    try { physical = nodePhysicalPathFs.realpath(value); } catch { /* Missing path: lexical spelling. */ }
  }
  const resolved = api.resolve(physical ?? value);
  const root = api.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/**
 * Whether two paths name the same directory: the same normalized spelling, or (on this machine's own filesystem)
 * the same physical directory behind a symlink, a junction, a case variant or a Windows 8.3 alias.
 */
export function samePhysicalPath(
  first: string,
  second: string,
  platform: NodeJS.Platform = process.platform,
  fs?: PhysicalPathFs,
): boolean {
  if (normalizeHomePath(first, platform) === normalizeHomePath(second, platform)) return true;
  if (!fs && platform !== process.platform) return false;
  const io = fs ?? nodePhysicalPathFs;
  try {
    const left = io.realpath(first);
    const right = io.realpath(second);
    const a = io.stat(left);
    const b = io.stat(right);
    // Some Windows filesystems report no file id; their resolved spellings are then the only evidence.
    if (a.ino === 0n || b.ino === 0n) {
      return platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
    }
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function resolveDefaultHome(platform: NodeJS.Platform, override?: string): string {
  if (override) return override;
  const base = platform === "win32"
    ? process.env.USERPROFILE || process.env.HOME || homedir()
    : process.env.HOME || homedir();
  return pathApi(platform).join(base, ".linkshell");
}

/**
 * Explicit safety guard for Windows elevated `LocalSystem` `LinkShellScreenService`.
 * Normal takeover and upgrades MUST NEVER terminate `%ProgramFiles%\LinkShell\ScreenService\LinkShell.Screen.exe`.
 */
export function isProtectedWindowsScreenService(
  entry: Pick<RawProcessEntry, "executablePath" | "commandLine">,
  programFiles = process.env.ProgramFiles || process.env.PROGRAMFILES || "C:\\Program Files",
): boolean {
  const exe = (entry.executablePath ?? "").replace(/\//g, "\\").toLowerCase();
  const cmd = entry.commandLine.replace(/\//g, "\\").toLowerCase();
  const normalizedProgramFiles = programFiles.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const protectedPath = `${normalizedProgramFiles}\\linkshell\\screenservice\\linkshell.screen.exe`;

  if (exe === protectedPath || cmd.includes(protectedPath)) return true;
  if (/\\program files(?: \(x86\))?\\linkshell\\screenservice\\linkshell\.screen\.exe\b/i.test(exe)) return true;
  if (/\\program files(?: \(x86\))?\\linkshell\\screenservice\\linkshell\.screen\.exe\b/i.test(cmd)) return true;
  if (cmd.includes("linkshellscreenservice")) return true;
  if ((exe.endsWith("\\linkshell.screen.exe") || cmd.includes("linkshell.screen.exe")) && /(?:^|\s)--service(?:\s|$)/i.test(cmd)) {
    return true;
  }
  return false;
}

/** Extracts `--home <dir>` or `--home=<dir>` from a command line (supporting quoted paths with spaces). */
export function extractHomeArg(commandLine: string): string | undefined {
  const quoted = /(?:^|\s)--home(?:=|\s+)(?:"([^"]+)"|'([^']+)')/.exec(commandLine);
  if (quoted) return (quoted[1] ?? quoted[2])?.trim() || undefined;
  const unquoted = /(?:^|\s)--home(?:=|\s+)([^\s"']+)/.exec(commandLine);
  return unquoted?.[1]?.trim() || undefined;
}

/**
 * Extracts `--parent-pid <pid>` or `--parent-pid=<pid>` from a helper command line
 * (used by Windows `LinkShell.Viewer.exe` spawned by the Electron main process).
 */
export function extractParentPidArg(commandLine: string): number | undefined {
  const match = /(?:^|\s)--parent-pid(?:=|\s+)["']?(\d+)["']?(?=$|\s)/.exec(commandLine);
  if (!match?.[1]) return undefined;
  const parentPid = Number(match[1]);
  return Number.isSafeInteger(parentPid) && parentPid > 0 ? parentPid : undefined;
}

/**
 * Extracts the owning desktop app PID embedded in a macOS menubar helper socket path:
 * `.../linkshell-menubar-<ownerPid>-<hex>.sock`.
 * Because macOS launches the menubar helper via `/usr/bin/open -n`, its `ppid` becomes `1` (launchd)
 * instead of the current Electron app, so ancestor traversal alone cannot identify ownership.
 */
export function extractMenubarOwnerPid(commandLine: string): number | undefined {
  const match = /(?:^|[\s"'\\/])linkshell-menubar-(\d+)-[0-9a-f]+\.sock(?=$|[\s"'])/i.exec(commandLine);
  if (!match?.[1]) return undefined;
  const ownerPid = Number(match[1]);
  return Number.isSafeInteger(ownerPid) && ownerPid > 0 ? ownerPid : undefined;
}

/**
 * Extracts the owning Host PID embedded in a detached macOS helper socket path:
 * `.../linkshell-input-<hostPid>-<hex>.sock` (`--connect`) or
 * `.../linkshell-fusion-<hostPid>-<hex>.sock` (`--fusion-remote`).
 * Because macOS launches these helpers via `/usr/bin/open -n -g`, their `ppid` becomes `1` (launchd).
 */
export function extractHostHelperOwnerPid(commandLine: string): number | undefined {
  const match = /(?:^|[\s"'\\/])linkshell-(?:input|fusion)-(\d+)-[0-9a-f]+\.sock(?=$|[\s"'])/i.exec(commandLine);
  if (!match?.[1]) return undefined;
  const ownerPid = Number(match[1]);
  return Number.isSafeInteger(ownerPid) && ownerPid > 0 ? ownerPid : undefined;
}

/** Extracts `LINKSHELL_HOME=<value>` from macOS `ps -Eww` output or NUL-delimited Linux `/proc/<pid>/environ`. */
export function extractEnvHomeFromText(text: string): string | undefined {
  if (text.includes("\0")) {
    for (const part of text.split("\0")) {
      if (part.startsWith("LINKSHELL_HOME=")) {
        const value = part.slice("LINKSHELL_HOME=".length).trim();
        return value || undefined;
      }
    }
    return undefined;
  }
  // `ps -Eww` appends space-separated `KEY=VALUE` pairs after argv.
  const match = /(?:^|\s)LINKSHELL_HOME=(.+?)(?=\s+[A-Za-z_][A-Za-z0-9_]*=|$)/.exec(text);
  return match?.[1]?.trim() || undefined;
}

/** Extracts enclosing macOS `.app` bundle path or Windows standalone app root from argv / executablePath. */
export function extractBundlePath(commandLine: string, executablePath?: string): string | undefined {
  for (const source of [executablePath, commandLine]) {
    if (!source) continue;
    const macQuoted = /"([^"]+\.app)(?:\/Contents\/|")/.exec(source);
    if (macQuoted?.[1]) return macQuoted[1];
    const macAnchored = /^(\/(?:[^\r\n"'\s]| (?!\/|-))+?\.app)(?:\/Contents\/|$|\s)/.exec(source.trimStart());
    if (macAnchored?.[1]) return macAnchored[1];
    const macMatch = /(?:^|[\s"'])((?:\/[^/\s"']+)+\/[^/\s"']+\.app)(?:\/Contents\/|$|\s|"|')/.exec(source);
    if (macMatch?.[1]) return macMatch[1];
    const winExe = /([A-Za-z]:\\[^"\r\n]+?)\\(?:LinkShell(?:\.(?:Media|Screen|Viewer))?\.exe|runtime\\node\.exe)\b/i.exec(source);
    if (winExe?.[1]) return winExe[1];
  }
  return undefined;
}

/** Computes the set containing `currentPid` and all of its living ancestor PIDs in `entries`. */
export function buildAncestorSet(entries: readonly Pick<RawProcessEntry, "pid" | "ppid">[], currentPid: number): Set<number> {
  const parents = new Map<number, number>();
  for (const entry of entries) {
    if (Number.isSafeInteger(entry.pid) && entry.pid > 0) {
      parents.set(entry.pid, entry.ppid);
    }
  }
  const ancestors = new Set<number>([currentPid]);
  let cursor = currentPid;
  for (let depth = 0; depth < 64; depth++) {
    const parent = parents.get(cursor);
    if (!parent || parent <= 1 || ancestors.has(parent)) break;
    ancestors.add(parent);
    cursor = parent;
  }
  return ancestors;
}

/** Parses `ps -A -ww -o pid=,ppid=,pgid=,etime=,command=` output (macOS & Linux). */
export function parseUnixPsOutput(stdout: string): RawProcessEntry[] {
  const entries: RawProcessEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pgid = Number(match[3]);
    const elapsed = match[4]!;
    const commandLine = match[5]!.trim();
    if (!Number.isSafeInteger(pid) || pid <= 0 || !commandLine) continue;
    entries.push({ pid, ppid, pgid, elapsed, commandLine });
  }
  return entries;
}

/** Parses PowerShell `Get-CimInstance Win32_Process | Select-Object ... | ConvertTo-Json -Compress`. */
export function parseWindowsCimOutput(stdout: string): RawProcessEntry[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const entries: RawProcessEntry[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const pid = Number(rec.ProcessId);
    const ppid = Number(rec.ParentProcessId ?? 0);
    const executablePath = typeof rec.ExecutablePath === "string" && rec.ExecutablePath ? rec.ExecutablePath : undefined;
    const commandLine = typeof rec.CommandLine === "string" ? rec.CommandLine.trim() : (executablePath ?? "");
    if (!Number.isSafeInteger(pid) || pid <= 0 || !commandLine) continue;
    entries.push({ pid, ppid: Number.isSafeInteger(ppid) ? ppid : 0, executablePath, commandLine });
  }
  return entries;
}

function classifyKind(
  entry: RawProcessEntry,
  platform: NodeJS.Platform,
  bridgePid: number | null | undefined,
  programFiles?: string,
): LinkShellProcessKind | undefined {
  const cmd = entry.commandLine;
  const lower = cmd.toLowerCase();
  const exeLower = (entry.executablePath ?? "").replace(/\//g, "\\").toLowerCase();

  if (platform === "win32" && isProtectedWindowsScreenService(entry, programFiles)) {
    return undefined;
  }

  // 1. Legacy 1.x bridge process.
  if (bridgePid && entry.pid === bridgePid) return "legacy-bridge";
  if (lower.includes("linkshell") && (cmd.includes("--_foreground-bridge") || /\blinkshell-bridge\b/i.test(cmd))) {
    return "legacy-bridge";
  }

  // 2. Host daemons (even if PID file is missing or from a foreign install channel).
  if (cmd.includes("--_foreground-host")) return "host";

  // 3. Workspace sidecar processes.
  if (/\bdesktop-workspace\b/.test(cmd) && cmd.includes("--assets")) return "sidecar";

  // 4. macOS Swift helper processes (standalone, renamed e.g. `LinkShell 2.app`, and unpacked `~/.linkshell/LinkShell.app`).
  if (cmd.includes("LinkShellFusionStub")) return "mac-fusion";
  const isMacLinkShellSwift =
    /LinkShell[^/\r\n"']*\.app\/Contents\/MacOS\/LinkShell(?=$|[\s"'])/i.test(cmd) &&
    !/LinkShell[^/\r\n"']*\.app\/Contents\/MacOS\/LinkShell Desktop(?=$|[\s"'])/i.test(cmd);
  if (isMacLinkShellSwift) {
    if (/(?:^|\s)--menubar(?:\s|=|$)/.test(cmd)) return "menubar";
    if (/(?:^|\s)--fusion-(?:local|remote)(?:\s|=|$)/.test(cmd)) return "mac-fusion";
    if (
      /(?:^|\s)--(?:connect|desktop-media|setup|guide-permission|dashboard|dashboard-preview|fusion-connect|status|mic-status|mic-install|mic-uninstall|dry-run|watch-update)(?:\s|=|$)/.test(
        cmd,
      ) ||
      /LinkShell[^/\r\n"']*\.app\/Contents\/MacOS\/LinkShell["']?\s+\d+(?:\s|$)/i.test(cmd)
    ) {
      return "mac-helper";
    }
  }

  // 5. Windows helpers & app binaries.
  if (platform === "win32" || exeLower.endsWith(".exe") || lower.includes(".exe")) {
    const cmdSlash = lower.replace(/\//g, "\\");
    if (exeLower.endsWith("\\linkshell.media.exe") || /\blinkshell\.media\.exe\b/i.test(cmd)) {
      return "windows-media";
    }
    if (exeLower.endsWith("\\linkshell.viewer.exe") || /\blinkshell\.viewer\.exe\b/i.test(cmd)) {
      return "windows-viewer";
    }
    if (exeLower.endsWith("\\linkshell.screen.exe") || /\blinkshell\.screen\.exe\b/i.test(cmd)) {
      if (isProtectedWindowsScreenService(entry, programFiles)) return undefined;
      return "windows-screen";
    }
    if (
      (exeLower.endsWith("\\linkshell.exe") || /(?:^|[\s"\\/])linkshell\.exe(?=$|[\s"])/i.test(cmd)) &&
      !/linkshell-setup/i.test(exeLower) &&
      !/linkshell-setup/i.test(lower)
    ) {
      return "windows-app";
    }
    // Stray bundled runtime\node.exe running LinkShell CLI scripts (never unrelated user node).
    if (
      (exeLower.includes("\\runtime\\node.exe") || cmdSlash.includes("\\runtime\\node.exe")) &&
      cmdSlash.includes("runtime\\cli\\dist\\cli\\src\\index.js")
    ) {
      return "node-helper";
    }
  }

  return undefined;
}

function readHomePidFile(filePath: string): number | null {
  try {
    const pid = Number(readFileSync(filePath, "utf8").trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function readKnownHomePids(home: string): { pids: Set<number>; bridgePid: number | null } {
  const pids = new Set<number>();
  const hostPid = readHomePidFile(join(home, "host.pid"));
  if (hostPid) pids.add(hostPid);
  const bridgePid = readHomePidFile(join(home, "bridge.pid"));
  if (bridgePid) pids.add(bridgePid);
  for (const launchFile of [join(home, "host-launch.json"), join(home, "run", "host-launch.json"), join(home, "run", "host.lock")]) {
    try {
      const raw = readFileSync(launchFile, "utf8").trim();
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { pid?: unknown };
        if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
          pids.add(parsed.pid);
        }
      } catch {
        const num = Number(raw);
        if (Number.isSafeInteger(num) && num > 0) pids.add(num);
      }
    } catch {}
  }
  return { pids, bridgePid };
}

/**
 * Pure classification of raw OS process rows, scoped strictly to `options.home`.
 * Unrelated user processes are ignored; current PID, ancestor chain, and `excludePids` are marked protected;
 * Windows elevated `LinkShellScreenService` is unconditionally excluded.
 */
function commandLineContainsHomePath(commandLine: string, home: string): boolean {
  const trimmed = home.replace(/[\\/]+$/, "");
  if (trimmed.length <= 1) return false;
  let from = 0;
  while (from <= commandLine.length - trimmed.length) {
    const idx = commandLine.indexOf(trimmed, from);
    if (idx === -1) return false;
    const before = idx === 0 ? undefined : commandLine[idx - 1];
    const after = idx + trimmed.length >= commandLine.length ? undefined : commandLine[idx + trimmed.length];
    const validBefore = before === undefined || /[\s"'=:;]/.test(before);
    const validAfter = after === undefined || /[\\/\s"']/.test(after);
    if (validBefore && validAfter) return true;
    from = idx + 1;
  }
  return false;
}

export function classifyProcesses(entries: readonly RawProcessEntry[], options: ClassifyOptions): ClassifiedProcess[] {
  const platform = options.platform ?? process.platform;
  const currentPid = options.currentPid ?? process.pid;
  const targetHome = normalizeHomePath(options.home, platform);
  const defaultHome = normalizeHomePath(resolveDefaultHome(platform, options.defaultHome), platform);
  const isTargetDefaultHome = targetHome === defaultHome;

  const ancestors = buildAncestorSet(entries, currentPid);
  const excluded = new Set<number>(options.excludePids ?? []);
  const unpackedPrefix = normalizeHomePath(pathApi(platform).join(options.home, "LinkShell.app"), platform);

  const classified: ClassifiedProcess[] = [];

  for (const entry of entries) {
    const kind = classifyKind(entry, platform, options.bridgePid, options.programFiles);
    if (!kind) continue;

    const bundlePath = extractBundlePath(entry.commandLine, entry.executablePath);
    const normalizedBundle = bundlePath ? normalizeHomePath(bundlePath, platform) : undefined;
    const isUnpackedBundle = Boolean(normalizedBundle && normalizedBundle === unpackedPrefix);

    const argHome = extractHomeArg(entry.commandLine);
    const envHome = entry.envHome?.trim() || undefined;
    const rawExplicitHome = argHome ?? envHome;

    let resolvedHome: string | undefined;
    let explicitHome = false;

    if (rawExplicitHome) {
      resolvedHome = normalizeHomePath(rawExplicitHome, platform);
      explicitHome = true;
    } else if (options.knownHomePids?.has(entry.pid)) {
      resolvedHome = targetHome;
      explicitHome = true;
    } else if (isUnpackedBundle) {
      resolvedHome = targetHome;
      explicitHome = true;
    } else if (commandLineContainsHomePath(entry.commandLine, options.home)) {
      resolvedHome = targetHome;
      explicitHome = true;
    }

    if (explicitHome) {
      if (resolvedHome !== targetHome) continue;
    } else {
      // Untracked legacy processes without `--home` / `LINKSHELL_HOME` only match the default `~/.linkshell` home.
      if (!isTargetDefaultHome) continue;
      resolvedHome = targetHome;
    }

    const menubarOwnerPid = kind === "menubar" ? extractMenubarOwnerPid(entry.commandLine) : undefined;
    const isSameInstanceSidecar =
      kind === "sidecar" && entry.ppid > 1 && (ancestors.has(entry.ppid) || excluded.has(entry.ppid));
    const viewerOwnerPid = kind === "windows-viewer" ? extractParentPidArg(entry.commandLine) : undefined;
    const isSameInstanceWindowsViewer =
      kind === "windows-viewer" &&
      ((entry.ppid > 1 && (ancestors.has(entry.ppid) || excluded.has(entry.ppid))) ||
        (viewerOwnerPid !== undefined && (ancestors.has(viewerOwnerPid) || excluded.has(viewerOwnerPid))));
    const protectedSelfOrAncestor =
      ancestors.has(entry.pid) ||
      excluded.has(entry.pid) ||
      isSameInstanceSidecar ||
      isSameInstanceWindowsViewer ||
      (menubarOwnerPid !== undefined && (ancestors.has(menubarOwnerPid) || excluded.has(menubarOwnerPid)));

    classified.push({
      pid: entry.pid,
      ppid: entry.ppid,
      ...(entry.pgid !== undefined ? { pgid: entry.pgid } : {}),
      kind,
      commandLine: entry.commandLine,
      ...(entry.executablePath ? { executablePath: entry.executablePath } : {}),
      home: options.home,
      explicitHome,
      ...(bundlePath ? { bundlePath } : {}),
      isUnpackedBundle,
      protectedSelfOrAncestor,
    });
  }

  return classified;
}

/** Finds legacy/stale PID, lock, and socket files associated with `home` (and dead menubar sockets in tmpdir). */
export function findStaleArtifacts(home: string, platform: NodeJS.Platform = process.platform): string[] {
  const artifacts: string[] = [];
  const candidates = [
    join(home, "bridge.pid"),
    join(home, "bridge.json"),
    join(home, "host.pid"),
    join(home, "host-launch.json"),
    join(home, "run", "host-launch.json"),
    join(home, "run", "host.lock"),
    ...(platform !== "win32" ? [join(home, "run", "host.sock")] : []),
  ];
  for (const file of candidates) {
    if (existsSync(file)) artifacts.push(file);
  }
  if (platform === "darwin") {
    try {
      const tmp = tmpdir();
      for (const name of readdirSync(tmp)) {
        const match = /^linkshell-(?:menubar|input|fusion)-(\d+)-[0-9a-f]+\.sock$/.exec(name);
        if (!match) continue;
        const ownerPid = Number(match[1]);
        let alive = false;
        try {
          process.kill(ownerPid, 0);
          alive = true;
        } catch (error) {
          alive = (error as NodeJS.ErrnoException).code === "EPERM";
        }
        if (!alive) artifacts.push(join(tmp, name));
      }
    } catch {}
  }
  return artifacts;
}

async function enumerateRawProcesses(platform: NodeJS.Platform): Promise<RawProcessEntry[]> {
  if (platform === "win32") {
    const script =
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 8_000, windowsHide: true },
    );
    return parseWindowsCimOutput(stdout);
  }
  const { stdout } = await execFileAsync("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,etime=,command="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 5_000,
  });
  return parseUnixPsOutput(stdout);
}

async function defaultReadProcessEnvHome(pids: number[], platform: NodeJS.Platform): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  if (pids.length === 0 || platform === "win32") return result;

  if (platform === "linux") {
    for (const pid of pids) {
      try {
        const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
        const value = extractEnvHomeFromText(raw);
        if (value) result.set(pid, value);
      } catch {}
    }
    return result;
  }

  if (platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("ps", ["-p", pids.join(","), "-Eww", "-o", "pid=,command="], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        maxBuffer: 16 * 1024 * 1024,
        timeout: 4_000,
      });
      for (const line of stdout.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line);
        if (!match) continue;
        const pid = Number(match[1]);
        const value = extractEnvHomeFromText(match[2]!);
        if (value) result.set(pid, value);
      }
    } catch {}
  }

  return result;
}

/**
 * Authoritative process inventory for LinkShell, scoped strictly to `options.home` (default `LINKSHELL_HOME` / `~/.linkshell`).
 */
export async function inspectProcessInventory(options: InventoryOptions = {}): Promise<ProcessInventory> {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? process.env.LINKSHELL_HOME ?? resolveDefaultHome(platform, options.defaultHome);
  const currentPid = options.currentPid ?? process.pid;

  let entries: RawProcessEntry[];
  try {
    entries = options.enumerate ? await options.enumerate() : await enumerateRawProcesses(platform);
  } catch {
    entries = [];
  }

  const { pids: knownHomePids, bridgePid } = readKnownHomePids(home);

  // Enrich candidate LinkShell processes that lack `--home` in argv with their `LINKSHELL_HOME` env var.
  const envCandidates = entries
    .filter((entry) => {
      if (entry.envHome || extractHomeArg(entry.commandLine)) return false;
      return classifyKind(entry, platform, bridgePid, options.programFiles) !== undefined;
    })
    .map((entry) => entry.pid);

  if (envCandidates.length > 0) {
    const envHomes = options.readProcessEnvHome
      ? await options.readProcessEnvHome(envCandidates)
      : await defaultReadProcessEnvHome(envCandidates, platform);
    if (envHomes.size > 0) {
      entries = entries.map((entry) => {
        const envHome = envHomes.get(entry.pid);
        return envHome ? { ...entry, envHome } : entry;
      });
    }
  }

  const ancestors = buildAncestorSet(entries, currentPid);
  const processes = classifyProcesses(entries, {
    home,
    platform,
    defaultHome: options.defaultHome,
    currentPid,
    excludePids: options.excludePids,
    knownHomePids,
    bridgePid,
    programFiles: options.programFiles,
  });

  const unpackedCandidate = join(home, "LinkShell.app");
  const unpackedBundlePath = platform === "darwin" && existsSync(unpackedCandidate) ? unpackedCandidate : undefined;

  return {
    home,
    platform,
    currentPid,
    ancestorPids: [...ancestors],
    processes,
    legacyArtifacts: findStaleArtifacts(home, platform),
    ...(unpackedBundlePath ? { unpackedBundlePath } : {}),
  };
}
