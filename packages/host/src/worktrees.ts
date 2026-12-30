import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { RpcError, type GitInfo, type WorktreeState } from "@linkshell/wire";

// Git worktrees for sessions: a session that shouldn't touch the project's
// working directory gets its own checkout on its own branch, made from the
// project's last commit and kept under the host's home, outside the project.

const run = promisify(execFile);

async function git(cwd: string, args: string[], timeout = 60_000): Promise<string> {
  // windowsHide: the host has no console, so each git would otherwise flash one open on Windows.
  const { stdout } = await run("git", ["-C", cwd, ...args], { timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return stdout.trim();
}

/** What git says about a directory; undefined when it isn't in a repository (or git is missing). */
export async function gitInfo(path: string): Promise<GitInfo | undefined> {
  try {
    const root = normalize(await git(path, ["rev-parse", "--show-toplevel"]));
    const [branch, head, status] = await Promise.all([
      git(path, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => ""),
      git(path, ["rev-parse", "--short", "HEAD"]).catch(() => ""),
      git(path, ["status", "--porcelain"]),
    ]);
    return { root, branch: branch || undefined, head: head || undefined, dirty: status.length > 0 };
  } catch {
    return undefined;
  }
}

/**
 * The branch checked out in a directory (the abbreviated commit on a detached
 * HEAD); undefined outside a repository. Doesn't look at the working tree, so
 * it stays quick in a large repository.
 */
export async function gitBranch(path: string): Promise<string | undefined> {
  try {
    const branch = await git(path, ["symbolic-ref", "--short", "-q", "HEAD"], 3000).catch(() => "");
    return branch || (await git(path, ["rev-parse", "--short", "HEAD"], 3000)) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Lightweight git repository identity for `projects.list`: returns the canonical repository root
 * (`--show-toplevel`) and current branch/detached commit without scanning the working tree.
 */
export async function gitProjectMeta(path: string): Promise<{ root?: string; branch?: string }> {
  try {
    const rawRoot = await git(path, ["rev-parse", "--show-toplevel"], 3000);
    if (!rawRoot) return {};
    const root = normalize(rawRoot);
    const branch = await gitBranch(path);
    return { root, ...(branch ? { branch } : {}) };
  } catch {
    return {};
  }
}

export interface CreatedWorktree {
  /** The worktree's top directory. */
  path: string;
  /** Where a session started from `cwd` works: the same place inside the worktree. */
  cwd: string;
  branch: string;
  /** The repository it was made from. */
  source: string;
  /** The commit it started at. */
  base: string;
}

/** Letters, digits and dashes from a title, for a directory and branch name. */
export function slug(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "session";
  const cleaned = trimmed
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "");
  const hasNonAscii = [...trimmed].some((ch) => ch.charCodeAt(0) > 0x7f);
  if (cleaned.length >= 8 || (!hasNonAscii && cleaned.length > 0)) {
    return cleaned;
  }
  if (!hasNonAscii) return "session";
  // Non-ASCII / CJK titles strip down to little or no ASCII; append a stable
  // content hash so distinct CJK sessions get distinct readable branch slugs.
  const digest = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
  return cleaned ? `${cleaned}-${digest}` : `s-${digest}`;
}

export interface WorktreeSetupConfig {
  symlinks?: string[];
  copy?: string[];
}

const MAX_WORKTREE_CONFIG_BYTES = 256 * 1024;
const MAX_WORKTREE_CONFIG_ENTRIES = 200;

function isStrictChildPath(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveSafeWorktreeEntryPath(realRoot: string, rawPath: string): { fullPath: string; relPath: string } {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    throw RpcError.app("invalid_params", `.linkshell/worktree.json 包含无效路径：${String(rawPath)}`);
  }
  const normalizedInput = rawPath.trim().replace(/\\/g, "/");
  if (normalizedInput.startsWith("/") || /^[a-zA-Z]:/.test(normalizedInput)) {
    throw RpcError.app("invalid_params", `.linkshell/worktree.json 不允许使用绝对路径：${rawPath}`);
  }
  const stripped = normalizedInput.replace(/\/+$/, "");
  const segments = stripped.split("/");
  if (
    !stripped ||
    segments.length === 0 ||
    segments.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
  ) {
    throw RpcError.app("invalid_params", `.linkshell/worktree.json 路径超出仓库范围：${rawPath}`);
  }
  const fullPath = resolve(realRoot, ...segments);
  if (!isStrictChildPath(realRoot, fullPath)) {
    throw RpcError.app("invalid_params", `.linkshell/worktree.json 路径超出仓库范围：${rawPath}`);
  }
  let ancestor = dirname(fullPath);
  while (!existsSync(ancestor) && ancestor !== realRoot) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (existsSync(ancestor)) {
    const realAncestor = realpathSync(ancestor);
    if (realAncestor !== realRoot && !realAncestor.startsWith(`${realRoot}${sep}`)) {
      throw RpcError.app("invalid_params", `.linkshell/worktree.json 路径通过软链接越界：${rawPath}`);
    }
  }
  return { fullPath, relPath: segments.join("/") };
}

function copySafeWorktreeEntry(realSourceRoot: string, realWorktreeRoot: string, srcPath: string, dstPath: string): void {
  let srcLstat;
  try {
    srcLstat = lstatSync(srcPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const realSrc = realpathSync(srcPath);
  if (!isStrictChildPath(realSourceRoot, realSrc)) {
    throw RpcError.app("invalid_params", `.linkshell/worktree.json 复制源超出源仓库范围：${relative(realSourceRoot, srcPath)}`);
  }
  const targetStat = srcLstat.isSymbolicLink() ? statSync(realSrc) : srcLstat;
  if (targetStat.isDirectory()) {
    if (existsSync(dstPath)) {
      const dstLstat = lstatSync(dstPath);
      if (dstLstat.isSymbolicLink() || !dstLstat.isDirectory()) return;
      const realDst = realpathSync(dstPath);
      if (!isStrictChildPath(realWorktreeRoot, realDst)) {
        throw RpcError.app("invalid_params", `.linkshell/worktree.json 复制目标超出 worktree 范围`);
      }
    } else {
      mkdirSync(dstPath, { recursive: true });
    }
    for (const child of readdirSync(realSrc)) {
      if (child.toLowerCase() === ".git") continue;
      copySafeWorktreeEntry(realSourceRoot, realWorktreeRoot, join(realSrc, child), join(dstPath, child));
    }
    return;
  }
  if (!targetStat.isFile()) return;
  try {
    lstatSync(dstPath);
    // Never clobber files git already checked out in the worktree.
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(dirname(dstPath), { recursive: true });
  const realDstParent = realpathSync(dirname(dstPath));
  if (realDstParent !== realWorktreeRoot && !realDstParent.startsWith(`${realWorktreeRoot}${sep}`)) {
    throw RpcError.app("invalid_params", `.linkshell/worktree.json 复制目标超出 worktree 范围`);
  }
  copyFileSync(realSrc, dstPath);
}

/**
 * Applies optional declarative `.linkshell/worktree.json` (`{ symlinks, copy }`)
 * from `sourceRoot` into `worktreeRoot`, validating that every relative path and
 * resolved symlink stays strictly inside `sourceRoot` and `worktreeRoot`.
 */
export function applyWorktreeSetupConfig(sourceRoot: string, worktreeRoot: string): void {
  const realSourceRoot = realpathSync(sourceRoot);
  const realWorktreeRoot = realpathSync(worktreeRoot);
  const configDir = join(realSourceRoot, ".linkshell");
  let configDirStat;
  try {
    configDirStat = lstatSync(configDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const realConfigDir = realpathSync(configDir);
  if (!isStrictChildPath(realSourceRoot, realConfigDir) || !statSync(realConfigDir).isDirectory()) {
    if (configDirStat.isSymbolicLink()) {
      throw RpcError.app("invalid_params", ".linkshell 目录不能指向仓库外部");
    }
    return;
  }
  const configPath = join(realConfigDir, "worktree.json");
  let configFileStat;
  try {
    configFileStat = lstatSync(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const realConfigPath = realpathSync(configPath);
  if (!isStrictChildPath(realSourceRoot, realConfigPath) || !statSync(realConfigPath).isFile()) {
    throw RpcError.app("invalid_params", ".linkshell/worktree.json 文件路径无效");
  }
  if (configFileStat.size > MAX_WORKTREE_CONFIG_BYTES) {
    throw RpcError.app("too_large", ".linkshell/worktree.json 文件过大");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(realConfigPath, "utf8"));
  } catch (error) {
    throw RpcError.app(
      "invalid_params",
      `.linkshell/worktree.json JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw RpcError.app("invalid_params", ".linkshell/worktree.json 必须是 JSON 对象");
  }
  const record = parsed as Record<string, unknown>;
  const parseList = (field: "symlinks" | "copy"): string[] => {
    const raw = record[field];
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.length > MAX_WORKTREE_CONFIG_ENTRIES || raw.some((item) => typeof item !== "string")) {
      throw RpcError.app("invalid_params", `.linkshell/worktree.json 的 ${field} 必须是字符串数组`);
    }
    return raw as string[];
  };

  const rawSymlinks = parseList("symlinks");
  const rawCopies = parseList("copy");

  // Pre-validate every configured path before performing any filesystem writes.
  const preparedSymlinks = rawSymlinks.map((entry) => {
    const src = resolveSafeWorktreeEntryPath(realSourceRoot, entry);
    const dst = resolveSafeWorktreeEntryPath(realWorktreeRoot, entry);
    if (existsSync(src.fullPath) || (() => { try { lstatSync(src.fullPath); return true; } catch { return false; } })()) {
      let realSrc: string;
      try {
        realSrc = realpathSync(src.fullPath);
      } catch {
        throw RpcError.app("invalid_params", `.linkshell/worktree.json 软链接目标不存在或已损坏：${entry}`);
      }
      if (!isStrictChildPath(realSourceRoot, realSrc)) {
        throw RpcError.app("invalid_params", `.linkshell/worktree.json 软链接源超出仓库范围：${entry}`);
      }
    }
    return { entry, src, dst };
  });

  const preparedCopies = rawCopies.map((entry) => {
    const src = resolveSafeWorktreeEntryPath(realSourceRoot, entry);
    const dst = resolveSafeWorktreeEntryPath(realWorktreeRoot, entry);
    if (existsSync(src.fullPath) || (() => { try { lstatSync(src.fullPath); return true; } catch { return false; } })()) {
      let realSrc: string;
      try {
        realSrc = realpathSync(src.fullPath);
      } catch {
        throw RpcError.app("invalid_params", `.linkshell/worktree.json 复制源软链接已损坏：${entry}`);
      }
      if (!isStrictChildPath(realSourceRoot, realSrc)) {
        throw RpcError.app("invalid_params", `.linkshell/worktree.json 复制源超出仓库范围：${entry}`);
      }
    }
    return { entry, src, dst };
  });

  for (const { src, dst } of preparedSymlinks) {
    let realSrc: string;
    try {
      lstatSync(src.fullPath);
      realSrc = realpathSync(src.fullPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!isStrictChildPath(realSourceRoot, realSrc)) {
      throw RpcError.app("invalid_params", `.linkshell/worktree.json 软链接源超出仓库范围：${src.relPath}`);
    }
    try {
      lstatSync(dst.fullPath);
      // Skip paths already present in the worktree checkout.
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    mkdirSync(dirname(dst.fullPath), { recursive: true });
    const realDstParent = realpathSync(dirname(dst.fullPath));
    if (realDstParent !== realWorktreeRoot && !realDstParent.startsWith(`${realWorktreeRoot}${sep}`)) {
      throw RpcError.app("invalid_params", `.linkshell/worktree.json 软链接目标超出 worktree 范围：${dst.relPath}`);
    }
    const isDir = statSync(realSrc).isDirectory();
    symlinkSync(realSrc, dst.fullPath, process.platform === "win32" ? (isDir ? "junction" : "file") : undefined);
  }

  for (const { src, dst } of preparedCopies) {
    copySafeWorktreeEntry(realSourceRoot, realWorktreeRoot, src.fullPath, dst.fullPath);
  }
}

/**
 * Copies local `.env*` files from `sourceDir` into `targetDir` when git didn't
 * check them out, so agents in a new worktree don't fail on missing env vars.
 */
function copyEnvFiles(sourceDir: string, targetDir: string): void {
  try {
    for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^\.env(?:\..+)?$/.test(entry.name)) continue;
      const src = join(sourceDir, entry.name);
      const dst = join(targetDir, entry.name);
      if (existsSync(dst)) continue;
      if (statSync(src).size <= 1024 * 1024) {
        copyFileSync(src, dst);
      }
    }
  } catch {
    // Best-effort env bootstrap.
  }
}

/**
 * Makes a worktree of the repository `cwd` is in, on a new branch at its
 * current commit. Uncommitted changes stay where they are.
 */
export async function createWorktree(cwd: string, home: string, label: string): Promise<CreatedWorktree> {
  const info = await gitInfo(cwd);
  if (!info) throw RpcError.app("not_a_repo", "这个目录不在 git 仓库里，不能创建 worktree");
  const base = await git(info.root, ["rev-parse", "HEAD"]).catch(() => {
    throw RpcError.app("not_a_repo", "这个仓库还没有提交，不能创建 worktree");
  });
  const name = `${slug(label)}-${randomBytes(3).toString("hex")}`;
  const parent = join(home, "worktrees", basename(info.root));
  mkdirSync(parent, { recursive: true });
  const path = join(parent, name);
  const branch = `linkshell/${name}`;
  try {
    await git(info.root, ["worktree", "add", "-b", branch, path, base]);
  } catch (error) {
    throw RpcError.app("git_failed", `创建 worktree 失败：${error instanceof Error ? error.message.split("\n").slice(-2).join(" ").trim() : String(error)}`);
  }
  // Git resolves symlinks in its root (e.g. /var -> /private/var on macOS).
  // Compare physical paths so an alias cannot turn the suffix into ../ segments.
  const subCwd = join(path, relative(realpathSync(info.root), realpathSync(cwd)));
  copyEnvFiles(info.root, path);
  if (subCwd !== path) copyEnvFiles(cwd, subCwd);
  try {
    applyWorktreeSetupConfig(info.root, path);
  } catch (error) {
    await removeWorktree({ path, branch, source: info.root, base }, { force: true, home }).catch(() => {});
    throw error;
  }
  return { path, cwd: subCwd, branch, source: info.root, base };
}

export interface WorktreeProbeResult {
  status: WorktreeState;
  /** True for dirty worktrees AND when `status === "unknown"` so older clients fail closed. */
  dirty: boolean;
  ahead: number;
  missing?: boolean;
  reason?: string;
}

export interface RemoveWorktreeOptions {
  force?: boolean;
  /** Host home directory; required before force `rmSync` fallback on verified non-working-tree leftovers. */
  home?: string;
}

function errorText(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const record = error as { message?: unknown; stderr?: unknown };
  const parts = [
    typeof record.message === "string" ? record.message : "",
    typeof record.stderr === "string"
      ? record.stderr
      : Buffer.isBuffer(record.stderr)
        ? record.stderr.toString("utf8")
        : "",
  ].filter(Boolean);
  return parts.join("\n");
}

function formatGitError(error: unknown): string {
  const lines = errorText(error)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return (lines.slice(-2).join(" ") || String(error)).slice(0, 240);
}

function isNotAWorkingTreeError(error: unknown): boolean {
  return /is not a working tree/i.test(errorText(error));
}

function isBranchNotFoundError(error: unknown): boolean {
  return /branch .+ not found/i.test(errorText(error));
}

function isWorktreeDirtyError(error: unknown): boolean {
  return /contains modified or untracked files|submodules cannot be removed/i.test(errorText(error));
}

/** Verifies `targetPath` resolves strictly inside `<home>/worktrees/` before allowing destructive `rmSync`. */
function isInsideManagedWorktreesDir(targetPath: string, home?: string): boolean {
  if (!home) return false;
  const worktreesRoot = resolve(home, "worktrees");
  const resolvedTarget = resolve(targetPath);
  let realRoot: string;
  try {
    realRoot = realpathSync(worktreesRoot);
  } catch {
    return false;
  }
  let realTarget: string;
  try {
    realTarget = realpathSync(resolvedTarget);
  } catch {
    try {
      realTarget = join(realpathSync(dirname(resolvedTarget)), basename(resolvedTarget));
    } catch {
      return false;
    }
  }
  const rel = relative(realRoot, realTarget);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Tri-state git verification for a worktree:
 * - `clean`: verified no uncommitted changes and 0 commits ahead (or directory already `ENOENT`).
 * - `dirty`: verified uncommitted changes or commits ahead of `base`.
 * - `unknown`: git probe or filesystem check failed; sets legacy `dirty: true` so older clients fail closed.
 */
export async function probeWorktreeState(path: string, base: string): Promise<WorktreeProbeResult> {
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "clean", dirty: false, ahead: 0, missing: true };
    }
    return { status: "unknown", dirty: true, ahead: 0, reason: formatGitError(error) };
  }
  try {
    const [status, rawCount] = await Promise.all([
      git(path, ["status", "--porcelain"]),
      git(path, ["rev-list", "--count", `${base}..HEAD`]),
    ]);
    const trimmedCount = rawCount.trim();
    const ahead = /^\d+$/.test(trimmedCount) ? Number(trimmedCount) : NaN;
    if (!Number.isSafeInteger(ahead) || ahead < 0) {
      return {
        status: "unknown",
        dirty: true,
        ahead: 0,
        reason: `invalid rev-list count: ${trimmedCount || "<empty>"}`,
      };
    }
    const dirty = status.length > 0;
    return {
      status: dirty || ahead > 0 ? "dirty" : "clean",
      dirty,
      ahead,
    };
  } catch (error) {
    return { status: "unknown", dirty: true, ahead: 0, reason: formatGitError(error) };
  }
}

/**
 * Removes a worktree and the branch made for it.
 * - Without `force`: runs `git worktree remove <path>` (no `--force`, no `rmSync` fallback) and `git branch -d`.
 * - With `force`: runs `git worktree remove --force <path>` (allowing `rmSync` ONLY on a verified
 *   `"is not a working tree"` error inside `<home>/worktrees/`) and `git branch -D`.
 */
export async function removeWorktree(
  worktree: { path: string; branch: string; source: string; base?: string },
  options: RemoveWorktreeOptions = {},
): Promise<void> {
  const force = options.force === true;
  let pathExists = true;
  try {
    lstatSync(worktree.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      pathExists = false;
    } else {
      throw RpcError.app("git_failed", `无法访问 worktree 目录：${formatGitError(error)}`);
    }
  }
  if (pathExists) {
    if (!force) {
      try {
        await git(worktree.source, ["worktree", "remove", worktree.path]);
      } catch (error) {
        if (isWorktreeDirtyError(error)) {
          throw RpcError.app("dirty", `这个 worktree 里有未提交的改动，删除会丢失：${formatGitError(error)}`);
        }
        throw RpcError.app("git_failed", `删除 worktree 失败：${formatGitError(error)}`);
      }
    } else {
      try {
        await git(worktree.source, ["worktree", "remove", "--force", worktree.path]);
      } catch (error) {
        if (isNotAWorkingTreeError(error) && isInsideManagedWorktreesDir(worktree.path, options.home)) {
          rmSync(worktree.path, { recursive: true, force: true });
        } else {
          throw RpcError.app("git_failed", `强制删除 worktree 失败：${formatGitError(error)}`);
        }
      }
    }
  }
  await git(worktree.source, ["worktree", "prune"]).catch(() => {});
  let deleteForce = force;
  if (!deleteForce && worktree.base) {
    try {
      // A clean worktree created from another branch has 0 commits ahead of its base, even if the
      // main checkout switched to a different branch where `git branch -d` would fail.
      await git(worktree.source, ["merge-base", "--is-ancestor", worktree.branch, worktree.base]);
      deleteForce = true;
    } catch {
      // Branch has commits not in `base` (or base ref unavailable): keep safe `-d`.
    }
  }
  try {
    await git(worktree.source, ["branch", deleteForce ? "-D" : "-d", worktree.branch]);
  } catch (error) {
    if (!isBranchNotFoundError(error)) {
      throw RpcError.app("git_failed", `删除 worktree 分支失败：${formatGitError(error)}`);
    }
  }
}
