#!/usr/bin/env node
// Use Sparkle's generate_appcast with optional delta generation, arch-scoped delta filenames,
// inline release notes (<description>), and Ed25519 signature verification before output.
//
// Usage:
//   node appcast.mjs /path/to/generate_appcast archive.dmg https://download-prefix/ output.xml \
//     [--arch arm64|x64] [--prev older1.dmg ...] [--max-deltas 3] [--deltas-out dir] \
//     [--notes notes.txt] [--channel beta]
import { sparkleSigningArgs } from '../../../scripts/mac-release-credentials.mjs';
import { execFileSync } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep generated appcasts and delta patches readable even under a umask-0077 release wrapper.
process.umask(0o022);

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(readFileSync(join(root, 'config/desktop-release.json'), 'utf8'));

function parseArgs(argv) {
  const positional = [];
  const prev = [];
  let arch = '';
  let maxDeltas;
  let deltasOut = '';
  let notesFile = '';
  let channel = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--prev') prev.push(argv[++i]);
    else if (arg === '--arch') arch = argv[++i] || '';
    else if (arg === '--max-deltas') maxDeltas = Number(argv[++i]);
    else if (arg === '--deltas-out') deltasOut = argv[++i] || '';
    else if (arg === '--notes') notesFile = argv[++i] || '';
    else if (arg === '--channel') channel = argv[++i] || '';
    else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else positional.push(arg);
  }
  const [tool, archive, downloadURL, output] = positional;
  if (!tool || !archive || !downloadURL || !output || !downloadURL.endsWith('/')) {
    throw new Error('Usage: node appcast.mjs /path/to/generate_appcast archive.dmg https://download-prefix/ output.xml [--arch arm64|x64] [--prev older.dmg ...] [--max-deltas N] [--deltas-out dir] [--notes file] [--channel beta]');
  }
  if (!arch) {
    const inferred = /-(arm64|x64)\.dmg$/i.exec(basename(archive));
    if (inferred) arch = inferred[1].toLowerCase();
  }
  if (arch && !['arm64', 'x64'].includes(arch)) throw new Error(`Unsupported --arch: ${arch}`);
  if (maxDeltas === undefined) maxDeltas = prev.length > 0 ? Math.min(prev.length, 3) : 0;
  if (!Number.isInteger(maxDeltas) || maxDeltas < 0 || maxDeltas > 5) throw new Error(`Invalid --max-deltas: ${maxDeltas}`);
  if (maxDeltas > 0 && !deltasOut) throw new Error('--deltas-out is required when generating deltas (--prev / --max-deltas > 0)');
  return { tool, archive, downloadURL, output, arch, prev, maxDeltas, deltasOut, notesFile, channel };
}

function escapeCdata(text) {
  return text.replace(/]]>/g, ']]]]><![CDATA[>');
}

function verifyEd25519(filePath, signatureBase64) {
  const key = createPublicKey({
    format: 'jwk',
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(config.publicEDKey, 'base64').toString('base64url') },
  });
  const ok = verify(null, readFileSync(filePath), key, Buffer.from(signatureBase64, 'base64'));
  if (!ok) throw new Error(`Ed25519 signature verification failed for ${basename(filePath)}`);
}

function extractAttr(tag, name) {
  const match = new RegExp(`\\b${name}="([^"]+)"`).exec(tag);
  return match?.[1];
}

const opts = parseArgs(process.argv.slice(2));
const archivePath = resolve(opts.archive);
const archiveName = basename(archivePath);
const temporary = mkdtempSync(join(tmpdir(), 'linkshell-appcast-'));

try {
  cpSync(archivePath, join(temporary, archiveName));
  for (const prevArchive of opts.prev) {
    const resolvedPrev = resolve(prevArchive);
    const prevName = basename(resolvedPrev);
    if (prevName === archiveName) continue;
    cpSync(resolvedPrev, join(temporary, prevName));
  }

  const genArgs = [
    ...sparkleSigningArgs(config.keychainAccount),
    '--download-url-prefix', opts.downloadURL,
    '--maximum-deltas', String(opts.maxDeltas),
    '--maximum-versions', '1',
    '-o', join(temporary, 'appcast.xml'),
    temporary,
  ];
  execFileSync(resolve(opts.tool), genArgs, { stdio: 'inherit' });

  let xml = readFileSync(join(temporary, 'appcast.xml'), 'utf8');

  // Verify the main archive enclosure and ensure no unexpected filename mismatch.
  const versionMatch = /<sparkle:shortVersionString>([^<]+)<\/sparkle:shortVersionString>/.exec(xml);
  const version = versionMatch?.[1]?.trim();
  if (!version) throw new Error('Generated appcast is missing <sparkle:shortVersionString>');

  // Rename generated *.delta files to include architecture (preventing arm64/x64 collision
  // inside the shared linkshell/<version>/ OSS directory) and verify every Ed25519 signature.
  const copiedDeltas = [];
  if (opts.deltasOut) mkdirSync(resolve(opts.deltasOut), { recursive: true });
  const deltaFiles = readdirSync(temporary).filter((name) => name.endsWith('.delta')).sort();

  for (const originalDeltaName of deltaFiles) {
    const originalPath = join(temporary, originalDeltaName);
    const originalUrl = `${opts.downloadURL}${originalDeltaName}`;
    // Find the matching delta enclosure tag in the XML to read deltaFrom and signature.
    const tagRegex = new RegExp(`<enclosure\\b[^>]*\\burl="${originalUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*/>`);
    const tagMatch = tagRegex.exec(xml);
    if (!tagMatch) continue;
    const tag = tagMatch[0];
    const deltaFrom = extractAttr(tag, 'sparkle:deltaFrom') || 'prev';
    const edSignature = extractAttr(tag, 'sparkle:edSignature');
    const declaredLength = Number(extractAttr(tag, 'length'));
    const actualLength = statSync(originalPath).size;
    if (!edSignature) throw new Error(`Missing sparkle:edSignature on delta ${originalDeltaName}`);
    if (declaredLength !== actualLength) throw new Error(`Delta length mismatch for ${originalDeltaName}: ${declaredLength} != ${actualLength}`);
    verifyEd25519(originalPath, edSignature);

    const safeFrom = deltaFrom.replace(/[^0-9A-Za-z._-]/g, '_');
    const archSuffix = opts.arch ? `-${opts.arch}` : '';
    const canonicalDeltaName = `LinkShell-${version}-from-${safeFrom}${archSuffix}.delta`;
    const destDeltaPath = join(resolve(opts.deltasOut), canonicalDeltaName);
    cpSync(originalPath, destDeltaPath);
    const canonicalUrl = `${opts.downloadURL}${canonicalDeltaName}`;
    xml = xml.replace(originalUrl, canonicalUrl);
    copiedDeltas.push({ name: canonicalDeltaName, path: destDeltaPath, deltaFrom, size: actualLength, edSignature });
  }

  // Verify main DMG enclosure length and Ed25519 signature.
  const mainUrl = `${opts.downloadURL}${archiveName}`;
  const mainTagRegex = new RegExp(`<enclosure\\b[^>]*\\burl="${mainUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*/>`);
  const mainTagMatch = mainTagRegex.exec(xml);
  if (!mainTagMatch) throw new Error(`Main enclosure for ${archiveName} not found in generated appcast`);
  const mainSig = extractAttr(mainTagMatch[0], 'sparkle:edSignature');
  const mainLength = Number(extractAttr(mainTagMatch[0], 'length'));
  const actualMainLength = statSync(archivePath).size;
  if (!mainSig) throw new Error(`Missing sparkle:edSignature for ${archiveName}`);
  if (mainLength !== actualMainLength) throw new Error(`Archive length mismatch: ${mainLength} != ${actualMainLength}`);
  verifyEd25519(archivePath, mainSig);

  // Inject optional <sparkle:channel> if requested and not already present.
  if (opts.channel && !xml.includes('<sparkle:channel>')) {
    xml = xml.replace('</sparkle:shortVersionString>', `</sparkle:shortVersionString>\n            <sparkle:channel>${opts.channel}</sparkle:channel>`);
  }

  // Inject optional release notes as standard Sparkle inline <description>.
  if (opts.notesFile) {
    const notesPath = resolve(opts.notesFile);
    if (!existsSync(notesPath)) throw new Error(`Notes file not found: ${notesPath}`);
    const notes = readFileSync(notesPath, 'utf8').trim();
    if (notes) {
      xml = xml.replace(/<description>[\s\S]*?<\/description>\s*/g, '');
      const descBlock = `            <description><![CDATA[${escapeCdata(notes)}]]></description>\n`;
      xml = xml.replace(/(\s*<enclosure\b)/, `\n${descBlock}$1`);
    }
  }

  const outPath = resolve(opts.output);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, xml.endsWith('\n') ? xml : `${xml}\n`, 'utf8');
  console.log(JSON.stringify({
    version,
    arch: opts.arch || null,
    archive: archiveName,
    size: actualMainLength,
    deltas: copiedDeltas.map(({ name, deltaFrom, size }) => ({ name, deltaFrom, size })),
    output: outPath,
  }, null, 2));
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
