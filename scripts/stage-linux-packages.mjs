#!/usr/bin/env node
/**
 * Stages verified Linux `linkshell-screen` binaries into `apps/linux/{x64,arm64}/bin/linkshell-screen`
 * before publishing `@linkshell/linux-x64` and `@linkshell/linux-arm64` to npm.
 *
 * Usage:
 *   node scripts/stage-linux-packages.mjs                   # pull latest green `linux.yml` run for HEAD
 *   node scripts/stage-linux-packages.mjs --run-id <id>     # pull from a specific GitHub Actions run ID
 *   node scripts/stage-linux-packages.mjs --from-dir <dir>  # stage from a local directory of downloaded artifacts
 *   node scripts/stage-linux-packages.mjs --local           # on Linux, stage locally compiled release binary
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyLinuxBinary } from "./verify-linux-package.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptsDir, "..");
const ARCHES = ["x64", "arm64"];

function argValue(args, flag) {
  const inline = args.find((a) => a.startsWith(`${flag}=`));
  if (inline) return inline.slice(flag.length + 1);
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function execText(cmd, args, cwd = repoRoot) {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function findLatestGreenRunId() {
  const headSha = execText("git", ["rev-parse", "HEAD"]);
  const raw = execText("gh", [
    "run",
    "list",
    "--workflow",
    "linux.yml",
    "--branch",
    "main",
    "--status",
    "success",
    "--limit",
    "20",
    "--json",
    "databaseId,headSha,createdAt,url",
  ]);
  const runs = JSON.parse(raw);
  if (!Array.isArray(runs) || runs.length === 0) {
    throw new Error("No successful `linux.yml` GitHub Actions run found on main. Push or run `gh workflow run linux.yml` first.");
  }
  const exact = runs.find((run) => run.headSha === headSha);
  if (exact) {
    process.stdout.write(`Using exact HEAD linux.yml run ${exact.databaseId} (${headSha.slice(0, 8)}).\n`);
    return String(exact.databaseId);
  }
  // Check whether any Linux native engine files changed since the latest green run.
  const latest = runs[0];
  let changed;
  try {
    changed = execText("git", [
      "diff",
      "--name-only",
      `${latest.headSha}..HEAD`,
      "--",
      "apps/linux/screen",
      "packages/transport-rs",
      ".github/workflows/linux.yml",
    ]);
  } catch {
    changed = "(unable to compute diff)";
  }
  if (changed) {
    throw new Error(
      `Latest green linux.yml run (${latest.databaseId} @ ${String(latest.headSha).slice(0, 8)}) predates changes in:\n${changed}\n` +
        `Wait for linux.yml on HEAD (${headSha.slice(0, 8)}) to finish, or pass --run-id explicitly.`,
    );
  }
  process.stdout.write(
    `No linux.yml changes since green run ${latest.databaseId} (${String(latest.headSha).slice(0, 8)}); reusing its binaries.\n`,
  );
  return String(latest.databaseId);
}

function downloadArtifactWithRetry(runId, artifactName, destDir, attempts = 4) {
  let lastError;
  for (let i = 1; i <= attempts; i += 1) {
    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    try {
      execFileSync("gh", ["run", "download", String(runId), "-n", artifactName, "-D", destDir], {
        cwd: repoRoot,
        stdio: "inherit",
        timeout: 120_000,
      });
      return;
    } catch (error) {
      lastError = error;
      if (i < attempts) {
        process.stderr.write(`Download attempt ${i}/${attempts} for ${artifactName} failed; retrying...\n`);
      }
    }
  }
  throw lastError;
}

function locateBinaryInDir(baseDir, arch) {
  const candidates = [
    join(baseDir, `linkshell-screen-linux-${arch}`, "linkshell-screen"),
    join(baseDir, arch, "linkshell-screen"),
    join(baseDir, `linkshell-screen-linux-${arch}`),
    join(baseDir, "linkshell-screen"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const sha =
        [
          join(dirname(candidate), `linkshell-screen-linux-${arch}.sha256`),
          `${candidate}.sha256`,
        ].find((p) => existsSync(p)) ?? undefined;
      return { binary: candidate, sha256: sha };
    }
  }
  return undefined;
}

function stageArch(arch, srcBinary, sha256Path) {
  const destDir = join(repoRoot, "apps", "linux", arch, "bin");
  mkdirSync(destDir, { recursive: true });
  const destBinary = join(destDir, "linkshell-screen");
  copyFileSync(srcBinary, destBinary);
  if (process.platform !== "win32") chmodSync(destBinary, 0o755);
  const verified = verifyLinuxBinary({ arch, binaryPath: destBinary, sha256Path });
  process.stdout.write(
    `  ✓ staged apps/linux/${arch}/bin/linkshell-screen (${(verified.size / (1024 * 1024)).toFixed(2)} MB, sha256=${verified.sha256.slice(0, 12)}...)\n`,
  );
}

function main() {
  const args = process.argv.slice(2);
  const fromDir = argValue(args, "--from-dir");
  const explicitRunId = argValue(args, "--run-id");
  const localOnly = args.includes("--local");

  if (localOnly) {
    if (process.platform !== "linux" || !ARCHES.includes(process.arch)) {
      throw new Error(`--local requires Linux x64 or arm64 (current: ${process.platform}/${process.arch}).`);
    }
    const built = join(repoRoot, "apps", "linux", "screen", "target", "release", "linkshell-screen");
    stageArch(process.arch, built, undefined);
    return;
  }

  if (fromDir) {
    const resolvedDir = resolve(fromDir);
    for (const arch of ARCHES) {
      const found = locateBinaryInDir(resolvedDir, arch);
      if (!found) {
        throw new Error(`Could not locate ${arch} linkshell-screen binary under ${resolvedDir}.`);
      }
      stageArch(arch, found.binary, found.sha256);
    }
    return;
  }

  const runId = explicitRunId || findLatestGreenRunId();
  const scratch = mkdtempSync(join(tmpdir(), "linkshell-linux-stage-"));
  try {
    for (const arch of ARCHES) {
      const artifact = `linkshell-screen-linux-${arch}`;
      const archDir = join(scratch, artifact);
      process.stdout.write(`Downloading ${artifact} from run ${runId}...\n`);
      downloadArtifactWithRetry(runId, artifact, archDir);
      const found = locateBinaryInDir(scratch, arch);
      if (!found) {
        throw new Error(`Artifact ${artifact} did not contain linkshell-screen.`);
      }
      stageArch(arch, found.binary, found.sha256);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  process.stdout.write(
    "\nBoth Linux native packages are staged and verified. Publish in dependency order:\n" +
      "  (cd apps/linux/x64   && pnpm publish --access public)\n" +
      "  (cd apps/linux/arm64 && pnpm publish --access public)\n" +
      "  (cd packages/host    && pnpm publish --access public)\n" +
      "  (cd packages/cli     && pnpm publish --access public)\n",
  );
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
