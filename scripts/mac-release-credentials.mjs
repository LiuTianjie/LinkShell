// No credential is exported from a user's keychain. A release runner can supply
// its own scoped keychain and ephemeral, secret-manager-mounted key files.
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

function privateFile(path, name) {
  if (!isAbsolute(path)) throw new Error(`${name} must be an absolute file path`);
  const file = statSync(path);
  if (!file.isFile() || (file.mode & 0o077)) throw new Error(`${name} must be a private file (0400 or 0600)`);
  return path;
}

export function signingKeychain(env = process.env) {
  if (!env.LINKSHELL_SIGN_KEYCHAIN) return [];
  const path = env.LINKSHELL_SIGN_KEYCHAIN;
  if (!isAbsolute(path) || !statSync(path).isFile()) throw new Error('LINKSHELL_SIGN_KEYCHAIN must point to an existing keychain');
  return [path];
}

export function codesignKeychainArgs() {
  const [keychain] = signingKeychain();
  return keychain ? ['--keychain', keychain] : [];
}

export function notaryAuth(env = process.env) {
  const { LINKSHELL_NOTARY_KEY_FILE: key, LINKSHELL_NOTARY_KEY_ID: id, LINKSHELL_NOTARY_ISSUER: issuer, LINKSHELL_NOTARY_PROFILE: profile } = env;
  // Explicit API credentials take precedence over a developer's shell default profile.
  if (key || id || issuer) {
    if (!key || !id) throw new Error('Notarization requires both LINKSHELL_NOTARY_KEY_FILE and LINKSHELL_NOTARY_KEY_ID');
    return ['--key', privateFile(key, 'LINKSHELL_NOTARY_KEY_FILE'), '--key-id', id, ...(issuer ? ['--issuer', issuer] : [])];
  }
  if (profile) return ['--keychain-profile', profile, ...(env.LINKSHELL_NOTARY_KEYCHAIN ? ['--keychain', env.LINKSHELL_NOTARY_KEYCHAIN] : [])];
  if (env.LINKSHELL_REQUIRE_NOTARIZED === '1' || env.LINKSHELL_NOTARY_KEYCHAIN) throw new Error('No notarization credentials configured');
  return null;
}

export function sparkleSigningArgs(account, env = process.env) {
  return env.LINKSHELL_SPARKLE_KEY_FILE
    ? ['--ed-key-file', privateFile(env.LINKSHELL_SPARKLE_KEY_FILE, 'LINKSHELL_SPARKLE_KEY_FILE')]
    : ['--account', account];
}
