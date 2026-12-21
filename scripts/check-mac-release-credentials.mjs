#!/usr/bin/env node
// Probe the three independent authorities before spending time on a release build.
import { execFileSync } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { codesignKeychainArgs, notaryAuth, signingKeychain, sparkleSigningArgs } from './mac-release-credentials.mjs';

const config = JSON.parse(readFileSync(new URL('../apps/mac/config/desktop-release.json', import.meta.url)));
const tool = process.argv[2];
if (!tool) throw new Error('Usage: node scripts/check-mac-release-credentials.mjs /path/to/sign_update');
const tmp = mkdtempSync(join(tmpdir(), 'linkshell-signing-check-'));
try {
  const run = (command, args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000 }).trim();
  const identity = process.env.LINKSHELL_SIGN_IDENTITY || /"(Developer ID Application: [^"]+)"/.exec(run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning', ...signingKeychain()]))?.[1];
  if (!identity) throw new Error('No Developer ID Application identity');
  const probe = join(tmp, 'probe');
  copyFileSync('/usr/bin/true', probe);
  run('/usr/bin/codesign', ['--force', '--sign', identity, ...codesignKeychainArgs(), '--timestamp=none', probe]);
  run('/usr/bin/codesign', ['--verify', '--strict', '-R', '=anchor apple generic and certificate leaf[subject.OU] = "L95PYLFT86" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists', probe]);
  console.log('Developer ID: signed and verified (without contacting the timestamp service)');
  const auth = notaryAuth({ ...process.env, LINKSHELL_REQUIRE_NOTARIZED: '1' });
  run('/usr/bin/xcrun', ['notarytool', 'history', ...auth, '--output-format', 'json']);
  console.log('Notary: authenticated to Apple (no upload)');
  const signature = run(resolve(tool), [...sparkleSigningArgs(config.keychainAccount), '-p', probe]);
  const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(config.publicEDKey, 'base64').toString('base64url') } });
  if (!verify(null, readFileSync(probe), key, Buffer.from(signature, 'base64'))) throw new Error('Sparkle signing key does not match the installed clients’ public key');
  console.log('Sparkle: signed and verified against the release public key');
} finally { rmSync(tmp, { recursive: true, force: true }); }
