import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ESA_WINDOWS_BASE,
  GITHUB_DOWNLOADS_BASE,
  GITHUB_RELEASES_API,
  canonicalWindowsManifestPayload,
  checkWindowsRelease,
  cleanWindowsUpdateDownloads,
  downloadWindowsInstaller,
  parseSignedWindowsManifest,
  verifyInstaller,
  windowsRelease,
} from "../dist/main/windows-update.js";

const release = (version, bytes = Buffer.from("installer"), arch = "x64", body = "") => {
  const name = `LinkShell-Setup-${version}-windows-${arch}.exe`;
  const url = `${GITHUB_DOWNLOADS_BASE}desktop-v${version}/${name}`;
  return { tag_name: `desktop-v${version}`, prerelease: version.includes("-"), body, published_at: "2027-01-02T01:00:00Z", assets: [
    { name, browser_download_url: url, size: bytes.length },
    { name: name + ".sha256", browser_download_url: url + ".sha256" },
  ] };
};

function makeKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  const publicBase64 = Buffer.from(jwk.x, "base64url").toString("base64");
  return { publicBase64, privateKey };
}

function makeSignedManifest({ arch = "x64", stable = null, beta = null, privateKey }) {
  const makeChannel = (entry) => {
    if (!entry) return null;
    const bytes = entry.bytes ?? Buffer.from(`installer-${entry.version}`);
    const name = `LinkShell-Setup-${entry.version}-windows-${arch}.exe`;
    return {
      version: entry.version,
      tag: `desktop-v${entry.version}`,
      name,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      url: entry.url ?? `${ESA_WINDOWS_BASE}${entry.version}/${name}`,
      fallbackUrl: entry.fallbackUrl ?? `${GITHUB_DOWNLOADS_BASE}desktop-v${entry.version}/${name}`,
      ...(entry.notes ? { notes: entry.notes } : {}),
      publishedAt: entry.publishedAt ?? "2027-01-02T02:00:00Z",
    };
  };
  const payload = {
    schema: 1,
    product: "linkshell",
    platform: "windows",
    arch,
    generatedAt: "2027-01-02T02:00:00Z",
    stable: makeChannel(stable),
    beta: makeChannel(beta),
  };
  const signature = sign(null, Buffer.from(canonicalWindowsManifestPayload(payload), "utf8"), privateKey).toString("base64");
  return { ...payload, signature };
}

test("Windows updates pick the newest compatible official release and respect prerelease order", () => {
  const releases = [release("1.0.1"), release("1.1.0-beta.9"), release("1.1.0-beta.10"), release("1.0.4", Buffer.from("installer"), "x64", "- Faster downloads")];
  const picked = windowsRelease(releases, false);
  assert.equal(picked?.version, "1.0.4");
  assert.equal(picked?.notes, "- Faster downloads");
  assert.equal(windowsRelease(releases, true)?.version, "1.1.0-beta.10");
  assert.equal(windowsRelease([...releases, release("1.1.0")], true)?.version, "1.1.0");
  assert.equal(windowsRelease(releases, false, "arm64"), undefined);
  assert.equal(windowsRelease([...releases, release("1.0.5", Buffer.from("arm"), "arm64")], false, "arm64")?.name, "LinkShell-Setup-1.0.5-windows-arm64.exe");
  const malicious = release("9.0.0");
  malicious.assets[0].browser_download_url = "https://github.com/another/project/releases/download/desktop-v9.0.0/installer.exe";
  const noChecksum = release("8.0.0"); noChecksum.assets.pop();
  assert.equal(windowsRelease([malicious, noChecksum, ...releases], false)?.version, "1.0.4");
});

test("signed ESA manifest verifies Ed25519 signature, channel selection, arch binding, and rejects tampering", () => {
  const { publicBase64, privateKey } = makeKeypair();
  const manifest = makeSignedManifest({
    arch: "x64",
    stable: { version: "0.10.186", notes: "## 更新内容\n- 国内 ESA 极速下载" },
    beta: { version: "0.10.187-beta.1", notes: "Beta test" },
    privateKey,
  });

  const stable = parseSignedWindowsManifest(manifest, false, "x64", publicBase64);
  assert.equal(stable?.version, "0.10.186");
  assert.equal(stable?.source, "esa");
  assert.equal(stable?.notes, "## 更新内容\n- 国内 ESA 极速下载");
  assert.equal(stable?.url, `${ESA_WINDOWS_BASE}0.10.186/LinkShell-Setup-0.10.186-windows-x64.exe`);
  assert.equal(stable?.fallbackUrl, `${GITHUB_DOWNLOADS_BASE}desktop-v0.10.186/LinkShell-Setup-0.10.186-windows-x64.exe`);

  const beta = parseSignedWindowsManifest(manifest, true, "x64", publicBase64);
  assert.equal(beta?.version, "0.10.187-beta.1");
  assert.equal(beta?.notes, "Beta test");

  // Arch mismatch must fail.
  assert.throws(() => parseSignedWindowsManifest(manifest, false, "arm64", publicBase64), /版本信息无效/);

  // Tampering any field breaks Ed25519 verification.
  const tampered = structuredClone(manifest);
  tampered.stable.sha256 = "0".repeat(64);
  assert.throws(() => parseSignedWindowsManifest(tampered, false, "x64", publicBase64), /版本信息无效/);

  // Wrong signing key must fail.
  const other = makeKeypair();
  assert.throws(() => parseSignedWindowsManifest(manifest, false, "x64", other.publicBase64), /版本信息无效/);

  // Even a signed manifest pointing at an untrusted host must be rejected.
  const evilHost = makeSignedManifest({
    arch: "x64",
    stable: { version: "0.10.186", url: "https://evil.example/LinkShell-Setup-0.10.186-windows-x64.exe" },
    privateKey,
  });
  assert.throws(() => parseSignedWindowsManifest(evilHost, false, "x64", publicBase64), /版本信息无效/);
});

test("checkWindowsRelease prefers signed ESA manifest and falls back to GitHub API when ESA fails", async () => {
  const { publicBase64, privateKey } = makeKeypair();
  const manifest = makeSignedManifest({ arch: "arm64", stable: { version: "0.10.186", notes: "ESA notes" }, privateKey });
  const requested = [];

  const fromEsa = await checkWindowsRelease(async (url) => {
    requested.push(url);
    if (url === `${ESA_WINDOWS_BASE}latest-win-arm64.json`) return new Response(JSON.stringify(manifest));
    throw new Error("should not hit GitHub when ESA succeeds");
  }, false, "arm64", { publicKey: publicBase64 });
  assert.equal(fromEsa?.version, "0.10.186");
  assert.equal(fromEsa?.source, "esa");
  assert.deepEqual(requested, [`${ESA_WINDOWS_BASE}latest-win-arm64.json`]);

  // ESA unreachable -> seamless fallback to GitHub Releases API.
  const fallbackRequested = [];
  const fromGitHub = await checkWindowsRelease(async (url) => {
    fallbackRequested.push(url);
    if (url.startsWith(ESA_WINDOWS_BASE)) return new Response("service unavailable", { status: 503 });
    if (url === GITHUB_RELEASES_API) return new Response(JSON.stringify([release("0.10.185", Buffer.from("gh"), "x64", "GitHub notes")]));
    throw new Error(`unexpected ${url}`);
  }, false, "x64", { publicKey: publicBase64 });
  assert.equal(fromGitHub?.version, "0.10.185");
  assert.equal(fromGitHub?.source, "github");
  assert.equal(fromGitHub?.notes, "GitHub notes");
  assert.deepEqual(fallbackRequested, [`${ESA_WINDOWS_BASE}latest-win-x64.json`, GITHUB_RELEASES_API]);
});

test("downloadWindowsInstaller uses signed manifest SHA-256 directly and falls back to GitHub on ESA download failure", async (t) => {
  const cache = await mkdtemp(join(tmpdir(), "linkshell-update-fallback-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const { publicBase64, privateKey } = makeKeypair();
  const bytes = Buffer.from("verified windows binary bytes");
  const manifest = makeSignedManifest({ arch: "x64", stable: { version: "0.10.186", bytes }, privateKey });
  const entry = parseSignedWindowsManifest(manifest, false, "x64", publicBase64);

  const attempts = [];
  const download = await downloadWindowsInstaller(entry, cache, async (url) => {
    attempts.push(url);
    if (url === entry.url) return new Response("edge failure", { status: 502 });
    if (url === entry.fallbackUrl) return new Response(bytes);
    throw new Error(`unexpected ${url}`);
  }, () => {});
  assert.deepEqual(attempts, [entry.url, entry.fallbackUrl]);
  assert.equal(download.sha256, createHash("sha256").update(bytes).digest("hex"));
  await verifyInstaller(download);
  assert.deepEqual(await readFile(download.path), bytes);
});

test("a verified installer survives cleanup while downloading or postponed, and changed bytes cannot execute", async (t) => {
  const cache = await mkdtemp(join(tmpdir(), "linkshell-update-test-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const bytes = Buffer.from("verified installer contents");
  const entry = windowsRelease([release("1.2.3", bytes)], false);
  let duringDownload;
  const fetch = async (url) => {
    if (url.endsWith(".sha256")) return new Response(`${createHash("sha256").update(bytes).digest("hex")}  ${entry.name}\n`);
    // A startup cleanup in another task of this process sees the transfer's owner marker.
    await cleanWindowsUpdateDownloads(cache);
    duringDownload = await readdir(cache);
    return new Response(bytes);
  };
  const download = await downloadWindowsInstaller(entry, cache, fetch, () => {});
  assert.equal(duringDownload.length, 1);
  await verifyInstaller(download);
  await cleanWindowsUpdateDownloads(cache);
  assert.deepEqual(await readFile(download.path), bytes);
  await writeFile(download.path, "tampered");
  await assert.rejects(verifyInstaller(download), /SHA-256/);
  await rm(join(download.directory, "owner"));
  await cleanWindowsUpdateDownloads(cache);
  assert.deepEqual(await readdir(cache), []);
});

test("corrupt or interrupted installer downloads are removed before any installer is returned", async (t) => {
  const cache = await mkdtemp(join(tmpdir(), "linkshell-update-test-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const entry = windowsRelease([release("1.2.3", Buffer.from("correct"))], false);
  const hash = createHash("sha256").update("correct").digest("hex");
  for (const broken of [new Response("altered"), new Response(new ReadableStream({ start(controller) { controller.error(new Error("network interrupted")); } }))]) {
    const fetch = async (url) => url.endsWith(".sha256") ? new Response(`${hash}  ${entry.name}\n`) : broken;
    await assert.rejects(downloadWindowsInstaller(entry, cache, fetch, () => {}));
    assert.deepEqual(await readdir(cache), []);
  }
});
