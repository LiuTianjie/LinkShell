#!/usr/bin/env node
// Generate and Ed25519-sign LinkShell's Windows update manifest (`latest-win-{arch}.json`).
// Uses the same Ed25519 signing authority as macOS Sparkle (Keychain `linkshell-desktop` or
// `LINKSHELL_SPARKLE_KEY_FILE`), completely separate from OSS upload credentials.
//
// Usage:
//   node scripts/windows-manifest.mjs /path/to/sign_update \
//     --version 0.10.185 --arch x64 --installer path/to/LinkShell-Setup-0.10.185-windows-x64.exe \
//     --output path/to/latest-win-x64.json \
//     [--channel stable|beta] [--notes notes.md] [--existing prev-latest.json] [--published-at ISO]
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sparkleSigningArgs } from './mac-release-credentials.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const releaseConfig = JSON.parse(readFileSync(join(repoRoot, 'apps/mac/config/desktop-release.json'), 'utf8'));
const ESA_BASE = `${(releaseConfig.downloadsBaseURL || 'https://downloads.itool.tech/linkshell').replace(/\/+$/, '')}/`;
const GITHUB_BASE = 'https://github.com/LiuTianjie/LinkShell/releases/download/';

function parseArgs(argv) {
  const tool = argv[0];
  if (!tool || tool.startsWith('--')) {
    throw new Error('Usage: node scripts/windows-manifest.mjs /path/to/sign_update --version X.Y.Z --arch x64|arm64 --installer file.exe --output out.json [--channel stable|beta] [--notes file] [--existing prev.json] [--published-at ISO]');
  }
  const opts = { tool, version: '', arch: '', installer: '', output: '', channel: 'stable', notes: '', existing: '', publishedAt: '' };
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--version') opts.version = argv[++i] || '';
    else if (flag === '--arch') opts.arch = argv[++i] || '';
    else if (flag === '--installer') opts.installer = argv[++i] || '';
    else if (flag === '--output') opts.output = argv[++i] || '';
    else if (flag === '--channel') opts.channel = argv[++i] || 'stable';
    else if (flag === '--notes') opts.notes = argv[++i] || '';
    else if (flag === '--existing') opts.existing = argv[++i] || '';
    else if (flag === '--published-at') opts.publishedAt = argv[++i] || '';
    else throw new Error(`Unknown option: ${flag}`);
  }
  if (!opts.version || !['x64', 'arm64'].includes(opts.arch) || !opts.installer || !opts.output) {
    throw new Error('Missing required arguments: --version, --arch (x64|arm64), --installer, --output');
  }
  if (!['stable', 'beta'].includes(opts.channel)) throw new Error(`Invalid --channel: ${opts.channel}`);
  return opts;
}

function versionParts(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value);
  if (!match) throw new Error(`Invalid version: ${value}`);
  return { numbers: match.slice(1, 4).map(Number), prerelease: match[4]?.split('.') ?? [] };
}

function compareVersions(a, b) {
  const left = versionParts(a), right = versionParts(b);
  for (let i = 0; i < 3; i++) {
    const d = left.numbers[i] - right.numbers[i];
    if (d) return d;
  }
  if (!left.prerelease.length || !right.prerelease.length) return Number(!left.prerelease.length) - Number(!right.prerelease.length);
  for (let i = 0; i < Math.max(left.prerelease.length, right.prerelease.length); i++) {
    const x = left.prerelease[i], y = right.prerelease[i];
    if (x === undefined || y === undefined) return Number(x !== undefined) - Number(y !== undefined);
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

const opts = parseArgs(process.argv.slice(2));
const parsedVer = versionParts(opts.version);
if (opts.channel === 'stable' && parsedVer.prerelease.length > 0) {
  throw new Error(`Prerelease version ${opts.version} cannot be published to stable channel`);
}

const installerPath = resolve(opts.installer);
const expectedName = `LinkShell-Setup-${opts.version}-windows-${opts.arch}.exe`;
if (basename(installerPath) !== expectedName) {
  throw new Error(`Installer filename must be ${expectedName}, got ${basename(installerPath)}`);
}
const size = statSync(installerPath).size;
if (size <= 0) throw new Error(`Installer is empty: ${installerPath}`);
const sha256 = await sha256File(installerPath);

const siblingSha = `${installerPath}.sha256`;
if (existsSync(siblingSha)) {
  const text = readFileSync(siblingSha, 'utf8').trim();
  const match = /^([a-f0-9]{64})\s+\*?([^\r\n]+)\s*$/i.exec(text);
  if (!match || match[1].toLowerCase() !== sha256 || match[2] !== expectedName) {
    throw new Error(`Sibling checksum mismatch in ${siblingSha}`);
  }
}

let notes;
if (opts.notes) {
  const text = readFileSync(resolve(opts.notes), 'utf8').replace(/\r\n/g, '\n').trim();
  if (text) notes = text;
}

const publishedAt = opts.publishedAt || new Date().toISOString();
const tag = `desktop-v${opts.version}`;
const entry = {
  version: opts.version,
  tag,
  name: expectedName,
  size,
  sha256,
  url: `${ESA_BASE}${opts.version}/${expectedName}`,
  fallbackUrl: `${GITHUB_BASE}${tag}/${expectedName}`,
  ...(notes ? { notes } : {}),
  publishedAt,
};

let stable = null;
let beta = null;
if (opts.existing && existsSync(resolve(opts.existing))) {
  const prev = JSON.parse(readFileSync(resolve(opts.existing), 'utf8'));
  if (prev && prev.arch === opts.arch) {
    stable = prev.stable ?? null;
    beta = prev.beta ?? null;
  }
}

if (opts.channel === 'stable') {
  stable = entry;
  if (beta && compareVersions(stable.version, beta.version) >= 0) {
    beta = null;
  }
} else {
  beta = entry;
}

const payload = {
  schema: 1,
  product: 'linkshell',
  platform: 'windows',
  arch: opts.arch,
  generatedAt: new Date().toISOString(),
  stable,
  beta,
};

const canonical = canonicalJson(payload);
const tmp = mkdtempSync(join(tmpdir(), 'linkshell-win-manifest-'));
try {
  const payloadFile = join(tmp, 'payload.json');
  writeFileSync(payloadFile, canonical, 'utf8');
  const signature = execFileSync(
    resolve(opts.tool),
    [...sparkleSigningArgs(releaseConfig.keychainAccount), '-p', payloadFile],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
  ).trim();
  const key = createPublicKey({
    format: 'jwk',
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(releaseConfig.publicEDKey, 'base64').toString('base64url') },
  });
  if (!verify(null, Buffer.from(canonical, 'utf8'), key, Buffer.from(signature, 'base64'))) {
    throw new Error('Generated Windows manifest signature failed Ed25519 verification');
  }
  const signed = { ...payload, signature };
  const outPath = resolve(opts.output);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(signed, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ arch: opts.arch, channel: opts.channel, version: opts.version, size, sha256, output: outPath }, null, 2));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
