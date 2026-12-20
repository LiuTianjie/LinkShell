import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopOriginMode, WORKSPACE_APP_ORIGIN, WorkspacePolicy } from "../dist/main/policy.js";
import { installCliSymlink, launchOptions, resolveScopedUserData } from "../dist/main/runtime.js";

const ready = (url) => JSON.stringify({ url });
const token = "a".repeat(43);

test("accepts only the sidecar's loopback address with a capability", () => {
  const url = WorkspacePolicy.readyURL(ready(`http://127.0.0.1:52455/#desktop=${token}`));
  assert.equal(url.port, "52455");
  for (const bad of [
    `http://localhost:52455/#desktop=${token}`,
    `https://127.0.0.1:52455/#desktop=${token}`,
    `http://127.0.0.1:52455/x#desktop=${token}`,
    `http://127.0.0.1:52455/?a=1#desktop=${token}`,
    `http://user@127.0.0.1:52455/#desktop=${token}`,
    `http://127.0.0.1:52455/#desktop=short`,
    `http://127.0.0.1:52455/`,
  ]) assert.throws(() => WorkspacePolicy.readyURL(ready(bad)), bad);
  assert.throws(() => WorkspacePolicy.readyURL("not json"));
});

test("only the workspace origin's main frame reaches the bridge", () => {
  const policy = new WorkspacePolicy(new URL(`http://127.0.0.1:52455/#desktop=${token}`));
  assert.ok(policy.allowsBridge("http://127.0.0.1:52455/", true));
  assert.ok(!policy.allowsBridge("http://127.0.0.1:52455/", false));
  assert.ok(!policy.allowsBridge("http://localhost:52455/", true));
  assert.ok(!policy.allowsBridge("http://127.0.0.1:52456/", true));
  assert.ok(!policy.allowsBridge("about:srcdoc", true));
  assert.ok(!policy.allowsBridge(undefined, true));
});

test("previews and viewer frames may load, but are not trusted", () => {
  const policy = new WorkspacePolicy(new URL(`http://127.0.0.1:52455/#desktop=${token}`));
  assert.ok(policy.isPreview("http://localhost:52455/preview/x"));
  assert.ok(!policy.isTrusted("http://localhost:52455/preview/x"));
  assert.ok(policy.allowsSubframe("about:srcdoc"));
  assert.ok(policy.allowsSubframe("blob:null/abc"));
  assert.ok(policy.allowsSubframe("blob:http://127.0.0.1:52455/abc"));
  assert.ok(!policy.allowsSubframe("blob:http://evil.example/abc"));
  assert.ok(!policy.allowsSubframe("file:///etc/passwd"));
});

test("external links never open local files or loopback services", () => {
  assert.ok(WorkspacePolicy.externalURL("https://linkshell.itool.tech/"));
  for (const bad of [
    "file:///etc/hosts", "http://localhost:3000", "http://localhost./", "http://127.0.0.1:8080",
    "http://[::1]/", "http://[0:0:0:0:0:0:0:1]/", "http://[::]/", "http://0.0.0.0/",
    "http://[::ffff:7f00:1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:0:0]/",
    "http://[::ffff:a9fe:a9fe]/", "http://[fe80::1]/",
    "http://169.254.169.254/latest", "https://user:pass@example.com/", "javascript:alert(1)", "http://a.localhost/",
  ]) {
    assert.ok(!WorkspacePolicy.externalURL(bad), bad);
  }
});

test("custom linkshell-app://workspace origin tracks previewOrigin separately without breaking sandbox isolation", () => {
  assert.equal(desktopOriginMode({}), "custom");
  assert.equal(desktopOriginMode({ LINKSHELL_DESKTOP_ORIGIN: "loopback" }), "loopback");
  assert.equal(desktopOriginMode({ LINKSHELL_DESKTOP_ORIGIN: "LOOPBACK" }), "loopback");

  const sidecarUrl = WorkspacePolicy.readyURL(ready(`http://127.0.0.1:52455/#desktop=${token}`));
  const policy = WorkspacePolicy.forSidecar(sidecarUrl, "custom");
  assert.equal(policy.origin.href, `${WORKSPACE_APP_ORIGIN}/`);
  assert.equal(policy.origin.port, "");
  assert.equal(policy.previewOrigin.href, "http://localhost:52455/");
  assert.equal(policy.sidecarOrigin.href, "http://127.0.0.1:52455/");

  assert.ok(policy.isTrusted("linkshell-app://workspace/"));
  assert.ok(policy.isTrusted("linkshell-app://workspace/fusion.html?hub=abc"));
  assert.ok(!policy.isTrusted("linkshell-app://other/"));
  assert.ok(!policy.isTrusted("http://127.0.0.1:52455/"));
  assert.ok(!policy.isTrusted("http://localhost:52455/preview/bridge.html"));

  assert.ok(policy.isPreview("http://localhost:52455/preview/bridge.html"));
  assert.ok(!policy.isPreview("http://localhost:52456/preview/bridge.html"));
  assert.ok(!policy.isPreview("linkshell-app://workspace/preview/bridge.html"));

  assert.ok(policy.allowsBridge("linkshell-app://workspace/", true));
  assert.ok(!policy.allowsBridge("linkshell-app://workspace/", false));
  assert.ok(!policy.allowsBridge("http://localhost:52455/preview/bridge.html", true));
  assert.ok(!policy.allowsBridge("http://127.0.0.1:52455/", true));

  assert.ok(policy.allowsSubframe("http://localhost:52455/preview/bridge.html"));
  assert.ok(policy.allowsSubframe("blob:linkshell-app://workspace/abc"));
  assert.ok(policy.allowsSubframe("blob:http://localhost:52455/abc"));
  assert.ok(!policy.allowsSubframe("blob:http://evil.example/abc"));

  const loopbackPolicy = WorkspacePolicy.forSidecar(sidecarUrl, "loopback");
  assert.equal(loopbackPolicy.origin.href, sidecarUrl.href);
  assert.ok(loopbackPolicy.isTrusted("http://127.0.0.1:52455/"));
  assert.ok(loopbackPolicy.isPreview("http://localhost:52455/preview/bridge.html"));
});

test("reads what the Swift launcher and `linkshell app` pass on", () => {
  const options = launchOptions(["/x/LinkShell Desktop", "--dashboard", "--home", "/tmp/h", "--cli-node", "/n", "--cli-arg", "--a", "--cli-arg", "--b", "--cli-script", "/s.js", "--check-updates"]);
  assert.deepEqual(options, { home: "/tmp/h", cliNode: "/n", cliScript: "/s.js", cliArgs: ["--a", "--b"], cliPath: undefined, checkUpdates: true, hidden: false });
  assert.equal(launchOptions(["x"]).checkUpdates, false);
  // Windows starts it at sign-in with --hidden (the Run entry): no window until it is asked for.
  assert.equal(launchOptions(["LinkShell.exe", "--hidden"]).hidden, true);
  assert.deepEqual(
    launchOptions(["LinkShell Desktop", "--dashboard", "--fusion-connect", "m4-key", "--fusion-launch", "com.anthropic.claudefordesktop"]),
    { home: undefined, cliNode: undefined, cliScript: undefined, cliArgs: [], cliPath: undefined, checkUpdates: false, hidden: false, fusionConnect: "m4-key", fusionLaunch: "com.anthropic.claudefordesktop" },
  );
});

test("allowsRedirect aligns subframe redirects with allowsSubframe while locking main frame to trusted origin", () => {
  const sidecarUrl = WorkspacePolicy.readyURL(ready(`http://127.0.0.1:52455/#desktop=${token}`));
  const policy = WorkspacePolicy.forSidecar(sidecarUrl, "custom");
  assert.ok(policy.allowsRedirect("linkshell-app://workspace/", true));
  assert.ok(!policy.allowsRedirect("http://localhost:52455/preview/bridge.html", true));
  assert.ok(!policy.allowsRedirect("https://accounts.example.com/oauth", true));
  assert.ok(policy.allowsRedirect("http://localhost:52455/preview/bridge.html", false));
  assert.ok(policy.allowsRedirect("https://accounts.example.com/oauth", false));
  assert.ok(!policy.allowsRedirect("http://127.0.0.1:8080/internal", false));
  assert.ok(!policy.allowsRedirect("file:///etc/passwd", false));
});

test("resolveScopedUserData isolates custom --home without overriding explicit userData or default home", () => {
  const base = "/Users/me/Library/Application Support/LinkShell";
  assert.equal(resolveScopedUserData(base, { isCustomHome: false, scope: "0123456789abcdef9999" }, ["LinkShell"], {}), base);
  assert.equal(
    resolveScopedUserData(base, { isCustomHome: true, scope: "0123456789abcdef9999" }, ["LinkShell", "--home", "/tmp/h"], {}),
    join(base, "homes", "0123456789abcdef"),
  );
  assert.equal(
    resolveScopedUserData(base, { isCustomHome: true, scope: "0123456789abcdef9999" }, ["LinkShell", "--user-data-dir=/tmp/p", "--home", "/tmp/h"], {}),
    base,
  );
  assert.equal(
    resolveScopedUserData(base, { isCustomHome: true, scope: "0123456789abcdef9999" }, ["LinkShell", "--home", "/tmp/h"], { LINKSHELL_QA_PROFILE: "/tmp/qa" }),
    base,
  );
});

test("installCliSymlink replaces dangling symlinks while preserving live files and symlinks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "linkshell-cli-link-"));
  try {
    const link = join(dir, "bin", "linkshell");
    const realTarget = join(dir, "Applications", "LinkShell.app", "linkshell-cli");
    const otherLiveTarget = join(dir, "homebrew-linkshell");
    const missingOldTarget = join(dir, "Downloads", "LinkShell.app", "linkshell-cli");
    await installCliSymlink(link, realTarget);
    assert.equal(readlinkSync(link), realTarget);
    // Idempotent when already matching.
    assert.equal(await installCliSymlink(link, realTarget), link);

    // Dangling symlink (app moved from Downloads to /Applications) is replaced cleanly.
    rmSync(link);
    symlinkSync(missingOldTarget, link);
    assert.equal(await installCliSymlink(link, realTarget), link);
    assert.equal(readlinkSync(link), realTarget);

    // Live symlink owned by another install is never overwritten.
    rmSync(link);
    writeFileSync(otherLiveTarget, "#!/bin/sh\n");
    symlinkSync(otherLiveTarget, link);
    await assert.rejects(() => installCliSymlink(link, realTarget), /已存在/);

    // Regular file is never overwritten.
    rmSync(link);
    writeFileSync(link, "#!/bin/sh\n");
    await assert.rejects(() => installCliSymlink(link, realTarget), /已存在/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
