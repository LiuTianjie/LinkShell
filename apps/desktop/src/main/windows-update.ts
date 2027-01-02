import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { desktopError } from "./errors.js";

export const ESA_WINDOWS_BASE = "https://downloads.itool.tech/linkshell/";
export const GITHUB_RELEASES_API = "https://api.github.com/repos/LiuTianjie/LinkShell/releases?per_page=100";
export const GITHUB_DOWNLOADS_BASE = "https://github.com/LiuTianjie/LinkShell/releases/download/";
/** Shared Ed25519 release signing authority (matches apps/mac/config/desktop-release.json). */
export const WINDOWS_UPDATE_PUBLIC_ED_KEY = "yK9G8e19PWpV1gIFHh1uZz3j0Yc/4A6Slxa/vsDkxsc=";
const MAX_INSTALLER_BYTES = 2 * 1024 ** 3;
const MAX_NOTES_CHARS = 16_384;

export type WindowsArch = "x64" | "arm64";

export interface WindowsRelease {
  version: string;
  name: string;
  url: string;
  fallbackUrl?: string;
  checksumUrl?: string;
  sha256?: string;
  size: number;
  notes?: string;
  releaseDate?: string;
  source?: "esa" | "github";
}

export interface DownloadedInstaller {
  directory: string;
  path: string;
  sha256: string;
  version: string;
}

export interface CheckWindowsReleaseOptions {
  /** Override Ed25519 public key (base64 raw 32-byte key) for unit tests only. */
  publicKey?: string;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

function versionParts(value: string): { numbers: number[]; prerelease: string[] } | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value);
  if (!match) return undefined;
  return { numbers: match.slice(1, 4).map(Number), prerelease: match[4]?.split(".") ?? [] };
}

function normalizeNotes(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  return trimmed ? trimmed.slice(0, MAX_NOTES_CHARS) : undefined;
}

function normalizeDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Deterministic canonical UTF-8 JSON matching Python `json.dumps(..., ensure_ascii=False, sort_keys=True, separators=(",", ":"))`. */
export function canonicalWindowsManifestPayload(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalWindowsManifestPayload(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalWindowsManifestPayload(entry)}`).join(",")}}`;
}

function ed25519KeyFromBase64(base64Key: string): KeyObject {
  const raw = Buffer.from(base64Key, "base64");
  if (raw.length !== 32) throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  return createPublicKey({
    format: "jwk",
    key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") },
  });
}

/** GitHub sorts releases by publication time, which can put an older maintenance release first. */
export function compareVersions(a: string, b: string): number {
  const left = versionParts(a), right = versionParts(b);
  if (!left || !right) throw desktopError("invalidVersion", "版本号无效");
  for (let index = 0; index < 3; index++) {
    const delta = left.numbers[index]! - right.numbers[index]!;
    if (delta) return delta;
  }
  if (!left.prerelease.length || !right.prerelease.length) return Number(!left.prerelease.length) - Number(!right.prerelease.length);
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index++) {
    const x = left.prerelease[index], y = right.prerelease[index];
    if (x === undefined || y === undefined) return Number(x !== undefined) - Number(y !== undefined);
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function parseSignedChannelEntry(raw: unknown, arch: WindowsArch, allowPrerelease: boolean): WindowsRelease | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  const entry = raw as Record<string, unknown>;
  if (typeof entry.version !== "string") throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  const version = entry.version;
  const parsed = versionParts(version);
  if (!parsed || (!allowPrerelease && parsed.prerelease.length)) return undefined;
  const tag = `desktop-v${version}`;
  const name = `LinkShell-Setup-${version}-windows-${arch}.exe`;
  const expectedUrl = `${ESA_WINDOWS_BASE}${version}/${name}`;
  const expectedFallback = `${GITHUB_DOWNLOADS_BASE}${tag}/${name}`;
  if (entry.tag !== tag || entry.name !== name || entry.url !== expectedUrl) {
    throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  }
  if (entry.fallbackUrl !== undefined && entry.fallbackUrl !== null && entry.fallbackUrl !== expectedFallback) {
    throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  }
  if (!Number.isSafeInteger(entry.size) || (entry.size as number) <= 0 || (entry.size as number) > MAX_INSTALLER_BYTES) {
    throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  }
  if (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
    throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  }
  const notes = normalizeNotes(entry.notes);
  const releaseDate = normalizeDate(entry.publishedAt);
  return {
    version,
    name,
    url: expectedUrl,
    ...(entry.fallbackUrl === expectedFallback ? { fallbackUrl: expectedFallback, checksumUrl: `${expectedFallback}.sha256` } : {}),
    sha256: entry.sha256,
    size: entry.size as number,
    ...(notes ? { notes } : {}),
    ...(releaseDate ? { releaseDate } : {}),
    source: "esa",
  };
}

/**
 * Parses and cryptographically verifies a signed ESA Windows release manifest
 * (`https://downloads.itool.tech/linkshell/latest-win-{arch}.json`).
 */
export function parseSignedWindowsManifest(
  manifest: unknown,
  beta: boolean,
  arch: WindowsArch = "x64",
  publicKeyBase64 = WINDOWS_UPDATE_PUBLIC_ED_KEY,
): WindowsRelease | undefined {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  }
  const record = manifest as Record<string, unknown>;
  if (typeof record.signature !== "string" || !record.signature) {
    throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  }
  const sigBytes = Buffer.from(record.signature, "base64");
  if (sigBytes.length !== 64) {
    throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  }
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key !== "signature") payload[key] = value;
  }
  const canonical = canonicalWindowsManifestPayload(payload);
  const publicKey = ed25519KeyFromBase64(publicKeyBase64);
  if (!verify(null, Buffer.from(canonical, "utf8"), publicKey, sigBytes)) {
    throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  }
  if (record.schema !== 1 || record.product !== "linkshell" || record.platform !== "windows" || record.arch !== arch) {
    throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  }
  const candidates: WindowsRelease[] = [];
  const stable = parseSignedChannelEntry(record.stable, arch, false);
  if (stable) candidates.push(stable);
  if (beta) {
    const betaEntry = parseSignedChannelEntry(record.beta, arch, true);
    if (betaEntry) candidates.push(betaEntry);
  }
  return candidates.sort((a, b) => compareVersions(b.version, a.version))[0];
}

/** Only the matching installer and checksum on this project's official GitHub release may be executed. */
export function windowsRelease(releases: unknown, beta: boolean, arch: WindowsArch = "x64"): WindowsRelease | undefined {
  if (!Array.isArray(releases)) throw desktopError("invalidReleaseInfo", "GitHub 版本信息无效");
  const candidates: WindowsRelease[] = [];
  for (const raw of releases) {
    if (!raw || typeof raw !== "object") continue;
    const release = raw as Record<string, unknown>;
    if (release.draft || (!beta && release.prerelease) || typeof release.tag_name !== "string") continue;
    const tag = release.tag_name;
    if (!tag.startsWith("desktop-v")) continue;
    const version = tag.slice("desktop-v".length);
    const parsed = versionParts(version);
    if (!parsed || (!beta && parsed.prerelease.length) || !Array.isArray(release.assets)) continue;
    const name = `LinkShell-Setup-${version}-windows-${arch}.exe`;
    const asset = release.assets.find((entry: { name?: unknown }) => entry?.name === name);
    const checksum = release.assets.find((entry: { name?: unknown }) => entry?.name === name + ".sha256");
    const url = `${GITHUB_DOWNLOADS_BASE}${tag}/${name}`;
    if (asset?.browser_download_url !== url || checksum?.browser_download_url !== url + ".sha256") continue;
    if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_INSTALLER_BYTES) continue;
    const notes = normalizeNotes(release.body);
    const releaseDate = normalizeDate(release.published_at);
    candidates.push({
      version,
      name,
      url,
      checksumUrl: checksum.browser_download_url,
      size: asset.size,
      ...(notes ? { notes } : {}),
      ...(releaseDate ? { releaseDate } : {}),
      source: "github",
    });
  }
  return candidates.sort((a, b) => compareVersions(b.version, a.version))[0];
}

export async function checkWindowsRelease(
  fetch: Fetch,
  beta: boolean,
  arch: WindowsArch = "x64",
  options: CheckWindowsReleaseOptions = {},
): Promise<WindowsRelease | undefined> {
  const manifestUrl = `${ESA_WINDOWS_BASE}latest-win-${arch}.json`;
  let primaryError: unknown;
  try {
    const response = await fetch(manifestUrl, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`ESA ${response.status}`);
    return parseSignedWindowsManifest(await response.json(), beta, arch, options.publicKey ?? WINDOWS_UPDATE_PUBLIC_ED_KEY);
  } catch (error) {
    primaryError = error;
  }

  try {
    const response = await fetch(GITHUB_RELEASES_API, {
      headers: { accept: "application/vnd.github+json" },
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`GitHub ${response.status}`);
    return windowsRelease(await response.json(), beta, arch);
  } catch (fallbackError) {
    throw primaryError ?? fallbackError;
  }
}

export async function verifyInstaller(download: DownloadedInstaller): Promise<void> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(download.path)) hash.update(chunk as Buffer);
  if (hash.digest("hex") !== download.sha256) throw desktopError("installerChecksumFailed", "安装包 SHA-256 校验失败，请重新下载");
}

async function resolveExpectedSha256(release: WindowsRelease, fetch: Fetch): Promise<string> {
  if (release.sha256) {
    if (!/^[a-f0-9]{64}$/.test(release.sha256)) {
      throw desktopError("installerChecksumInvalid", "安装包校验信息无效");
    }
    return release.sha256;
  }
  if (!release.checksumUrl) {
    throw desktopError("installerChecksumInvalid", "安装包校验信息无效");
  }
  const checksum = await fetch(release.checksumUrl, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
  if (!checksum.ok) throw desktopError("installerChecksumUnavailable", `无法读取安装包校验值（${checksum.status}）`, { status: checksum.status });
  const text = await checksum.text();
  const expected = /^([a-f0-9]{64})\s+\*?([^\r\n]+)\s*$/i.exec(text.trim());
  if (text.length > 1024 || !expected || expected[2] !== release.name) throw desktopError("installerChecksumInvalid", "安装包校验信息无效");
  return expected[1]!.toLowerCase();
}

async function streamVerifiedDownload(
  url: string,
  expectedSize: number,
  expectedSha256: string,
  temporary: string,
  fetch: Fetch,
  progress: (downloaded: number, total: number) => void,
): Promise<void> {
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(30 * 60_000) });
  if (!response.ok || !response.body) throw desktopError("installerDownloadFailed", `安装包下载失败（${response.status}）`, { status: response.status });
  const file = await open(temporary, "wx", 0o600);
  const reader = response.body.getReader();
  const hash = createHash("sha256");
  let received = 0, lastProgress = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > expectedSize) throw desktopError("installerSizeMismatch", "下载大小与发布信息不一致");
      hash.update(value);
      await file.writeFile(value);
      if (Date.now() - lastProgress >= 200) { progress(received, expectedSize); lastProgress = Date.now(); }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    await file.close();
  }
  if (received !== expectedSize || hash.digest("hex") !== expectedSha256) {
    throw desktopError("installerChecksumRetry", "安装包 SHA-256 校验失败，请重试下载");
  }
  progress(received, expectedSize);
}

export async function downloadWindowsInstaller(
  release: WindowsRelease,
  cache: string,
  fetch: Fetch,
  progress: (downloaded: number, total: number) => void,
): Promise<DownloadedInstaller> {
  const sha256 = await resolveExpectedSha256(release, fetch);
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(join(cache, "download-"));
  const urls = [release.url, ...(release.fallbackUrl && release.fallbackUrl !== release.url ? [release.fallbackUrl] : [])];
  try {
    await writeFile(join(directory, "owner"), String(process.pid), { flag: "wx", mode: 0o600 });
    const path = join(directory, release.name);
    const temporary = path + ".part";
    let lastError: unknown;
    for (const url of urls) {
      await rm(temporary, { force: true }).catch(() => undefined);
      try {
        await streamVerifiedDownload(url, release.size, sha256, temporary, fetch, progress);
        await rename(temporary, path);
        return { directory, path, sha256, version: release.version };
      } catch (error) {
        lastError = error;
        await rm(temporary, { force: true }).catch(() => undefined);
      }
    }
    throw lastError;
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Cleans completed/abandoned Windows installer downloads and stale `.tmp` artifacts
 * after restart while never touching an active download or running installer process.
 */
export async function cleanWindowsUpdateDownloads(cache: string): Promise<void> {
  const entries = await readdir(cache, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^download-[a-zA-Z0-9]+$/.test(entry.name)) continue;
    const directory = join(cache, entry.name);
    let active = false;
    for (const marker of ["owner", "ready"]) {
      const pid = Number(await readFile(join(directory, marker), "utf8").catch(() => ""));
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      try { process.kill(pid, 0); active = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") active = true; }
    }
    if (active) continue;
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}
