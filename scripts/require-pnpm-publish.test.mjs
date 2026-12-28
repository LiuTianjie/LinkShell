import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertPnpmPublish, isPnpmExecPath } from "./require-pnpm-publish.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptsDir, "..");
const guardScript = join(scriptsDir, "require-pnpm-publish.mjs");

function runGuard(npmExecPath) {
  const env = { ...process.env };
  if (npmExecPath === undefined) {
    delete env.npm_execpath;
  } else {
    env.npm_execpath = npmExecPath;
  }
  return spawnSync(process.execPath, [guardScript], { env, encoding: "utf8" });
}

test("isPnpmExecPath accepts pnpm binaries across POSIX and Windows paths", () => {
  assert.equal(isPnpmExecPath("/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs"), true);
  assert.equal(isPnpmExecPath("/opt/homebrew/bin/pnpm"), true);
  assert.equal(isPnpmExecPath("C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\pnpm\\bin\\pnpm.cjs"), true);
  assert.equal(isPnpmExecPath("C:\\Program Files\\nodejs\\pnpm.exe"), true);
  assert.equal(isPnpmExecPath("pnpm.mjs"), true);

  assert.equal(isPnpmExecPath("/usr/local/lib/node_modules/npm/bin/npm-cli.js"), false);
  assert.equal(isPnpmExecPath("/opt/homebrew/bin/npm"), false);
  assert.equal(isPnpmExecPath("/usr/local/bin/yarn.js"), false);
  assert.equal(isPnpmExecPath(""), false);
  assert.equal(isPnpmExecPath(undefined), false);
});

test("CLI guard fails fast for npm, yarn, and missing npm_execpath, and succeeds for pnpm", () => {
  const npmResult = runGuard("/usr/local/lib/node_modules/npm/bin/npm-cli.js");
  assert.equal(npmResult.status, 1);
  assert.match(npmResult.stderr, /pnpm publish/i);

  const yarnResult = runGuard("/usr/local/lib/node_modules/yarn/bin/yarn.js");
  assert.equal(yarnResult.status, 1);
  assert.match(yarnResult.stderr, /pnpm publish/i);

  const missingResult = runGuard(undefined);
  assert.equal(missingResult.status, 1);
  assert.match(missingResult.stderr, /pnpm publish/i);

  const pnpmResult = runGuard("/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs");
  assert.equal(pnpmResult.status, 0);
  assert.equal(pnpmResult.stderr, "");

  assert.doesNotThrow(() => assertPnpmPublish({ npm_execpath: "/opt/homebrew/bin/pnpm.cjs" }));
  assert.throws(() => assertPnpmPublish({ npm_execpath: "/usr/bin/npm-cli.js" }), /pnpm publish/i);
});

test("every published package configures prepublishOnly to run scripts/require-pnpm-publish.mjs", () => {
  const cases = [
    ["packages/wire/package.json", "node ../../scripts/require-pnpm-publish.mjs"],
    ["packages/host/package.json", "node ../../scripts/require-pnpm-publish.mjs"],
    ["packages/gateway/package.json", "node ../../scripts/require-pnpm-publish.mjs"],
    ["packages/cli/package.json", "node ../../scripts/require-pnpm-publish.mjs"],
    ["apps/mac/package.json", "node ../../scripts/require-pnpm-publish.mjs"],
    ["apps/linux/x64/package.json", "node ../../../scripts/require-pnpm-publish.mjs"],
    ["apps/linux/arm64/package.json", "node ../../../scripts/require-pnpm-publish.mjs"],
  ];
  for (const [rel, expected] of cases) {
    const pkg = JSON.parse(readFileSync(join(repoRoot, rel), "utf8"));
    assert.equal(pkg.scripts?.prepublishOnly, expected, `${rel} must set prepublishOnly`);
  }
});
