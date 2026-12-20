import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { resolveElectronTarget } from '../scripts/electron.mjs';
import { resolveWebRtcSdk } from '../scripts/webrtc-sdk.mjs';
import { resolveVddRelease } from '../scripts/vdd-runtime.mjs';
import { parseShasums, resolveNativeBinaryPath, resolveNodeBinarySpec, resolveWindowsArch, windowsArtifactNames } from '../scripts/package.mjs';
import { resolveInstallerTarget } from '../scripts/installer.mjs';
import { pruneRuntime } from '../scripts/prune-runtime.mjs';

test('resolveWindowsArch defaults cleanly to x64 and supports x64/arm64 overrides', () => {
  assert.equal(resolveWindowsArch([], {}, 'win32', 'x64'), 'x64');
  assert.equal(resolveWindowsArch([], {}, 'win32', 'arm64'), 'arm64');
  assert.equal(resolveWindowsArch([], {}, 'darwin', 'arm64'), 'x64');
  assert.equal(resolveWindowsArch(['node', 'package.mjs', '--arch=arm64'], {}, 'win32', 'x64'), 'arm64');
  assert.equal(resolveWindowsArch(['node', 'package.mjs', '--arch', 'x64'], {}, 'win32', 'arm64'), 'x64');
  assert.equal(resolveWindowsArch([], { LINKSHELL_WINDOWS_ARCH: 'arm64' }, 'win32', 'x64'), 'arm64');
  assert.throws(() => resolveWindowsArch(['node', 'package.mjs', '--arch=ia32']), /Unsupported Windows architecture/);
});

test('windowsArtifactNames and resolveNodeBinarySpec produce arch-qualified outputs', () => {
  assert.deepEqual(windowsArtifactNames('0.10.113'), {
    arch: 'x64',
    archiveName: 'LinkShell-0.10.113-windows-x64.zip',
    installerName: 'LinkShell-Setup-0.10.113-windows-x64.exe',
  });
  assert.deepEqual(windowsArtifactNames('0.10.113', 'arm64'), {
    arch: 'arm64',
    archiveName: 'LinkShell-0.10.113-windows-arm64.zip',
    installerName: 'LinkShell-Setup-0.10.113-windows-arm64.exe',
  });

  const armNode = resolveNodeBinarySpec('22.21.0', 'arm64');
  assert.equal(armNode.url, 'https://nodejs.org/dist/v22.21.0/win-arm64/node.exe');
  assert.equal(armNode.checksumEntry, 'win-arm64/node.exe');

  const shasums = [
    '47cd67453da180a39cdf5daedb89862667b8e627e60c116607874633450cd30d  win-x64/node.exe',
    '17f35e7c7ed8626c6b9def40f57f8ae74ff6ff2e5788ca4bb0577d3e07d71bcc  win-arm64/node.exe',
  ].join('\n');
  assert.equal(parseShasums(shasums, 'win-arm64/node.exe'), '17f35e7c7ed8626c6b9def40f57f8ae74ff6ff2e5788ca4bb0577d3e07d71bcc');
  assert.equal(parseShasums(shasums, 'win-x64/node.exe'), '47cd67453da180a39cdf5daedb89862667b8e627e60c116607874633450cd30d');
});

test('electron, libwebrtc SDK, and MttVDD runtime resolve native win32-x64 and win32-arm64 targets with verified SHA-256 sums', () => {
  const x64Electron = resolveElectronTarget('x64');
  const arm64Electron = resolveElectronTarget('arm64');
  assert.deepEqual(x64Electron.electronDistArgs.slice(-2), ['x64', 'win32']);
  assert.deepEqual(arm64Electron.electronDistArgs.slice(-2), ['arm64', 'win32']);
  assert.equal(arm64Electron.rceditAsset, 'rcedit-x64.exe');

  const x64Rtc = resolveWebRtcSdk('x64');
  const arm64Rtc = resolveWebRtcSdk('arm64');
  assert.equal(x64Rtc.subdir, 'win-x64-release');
  assert.equal(arm64Rtc.subdir, 'win-arm64-release');
  assert.match(x64Rtc.sha256, /^[0-9a-f]{64}$/);
  assert.match(arm64Rtc.sha256, /^[0-9a-f]{64}$/);
  assert.notEqual(x64Rtc.sha256, arm64Rtc.sha256);
  assert.notEqual(x64Rtc.rootDir, arm64Rtc.rootDir);

  const x64Vdd = resolveVddRelease('x64');
  const arm64Vdd = resolveVddRelease('arm64');
  assert.match(x64Vdd.url, /VirtualDisplayDriver-x86\.Driver\.Only\.zip$/);
  assert.match(arm64Vdd.url, /VirtualDisplayDriver-ARM64\.Driver\.Only\.zip$/);
  assert.match(x64Vdd.sha256, /^[0-9a-f]{64}$/);
  assert.match(arm64Vdd.sha256, /^[0-9a-f]{64}$/);
  assert.notEqual(x64Vdd.sha256, arm64Vdd.sha256);
  assert.notEqual(x64Vdd.targetDir, arm64Vdd.targetDir);
});

test('pruneRuntime for arm64 retains win32-arm64 node-pty and sharp modules while removing x64 binaries', () => {
  const scratch = realpathSync(tmpdir());
  const root = mkdtempSync(join(scratch, 'linkshell-arm64-runtime-test-'));
  const keep = [
    'dist/cli/src/index.js',
    'node_modules/node-pty/prebuilds/win32-arm64/conpty.node',
    'node_modules/node-pty/prebuilds/win32-arm64/pty.node',
    'node_modules/node-pty/prebuilds/win32-arm64/conpty/OpenConsole.exe',
    'node_modules/@img/sharp-win32-arm64/lib/sharp-win32-arm64.node',
    'node_modules/@img/sharp-libvips-win32-arm64/lib/libvips-42.dll',
    'node_modules/node-pty/LICENSE',
  ];
  const remove = [
    'node_modules/node-pty/prebuilds/win32-x64/conpty.node',
    'node_modules/node-pty/prebuilds/win32-x64/pty.node',
    'node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node',
    'node_modules/@img/sharp-libvips-win32-x64/lib/libvips-42.dll',
    'node_modules/@anthropic-ai/claude-agent-sdk-win32-arm64/claude.exe',
  ];
  try {
    for (const path of [...keep, ...remove]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), path);
    }
    pruneRuntime(root, 'arm64');
    for (const path of keep) assert.ok(existsSync(join(root, path)), `ARM64 runtime file lost: ${path}`);
    for (const path of remove) assert.ok(!existsSync(join(root, path)), `Non-ARM64 file retained: ${path}`);
  } finally {
    assert.ok(realpathSync(root).startsWith(scratch + sep + 'linkshell-arm64-runtime-test-'));
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveNativeBinaryPath and resolveInstallerTarget select arch-matched binaries and compiler platform', () => {
  const existing = new Set([
    join('/build', 'LinkShell.Screen.exe'),
    join('/build', 'LinkShell.Screen-arm64.exe'),
    join('/build', 'LinkShell.Media.exe'),
    join('/build', 'LinkShell.Media-arm64.exe'),
  ]);
  const exists = (p) => existing.has(p);

  assert.equal(resolveNativeBinaryPath('/build', 'LinkShell.Screen', 'x64', exists), join('/build', 'LinkShell.Screen.exe'));
  assert.equal(resolveNativeBinaryPath('/build', 'LinkShell.Screen', 'arm64', exists), join('/build', 'LinkShell.Screen-arm64.exe'));
  assert.equal(resolveNativeBinaryPath('/build', 'LinkShell.Media', 'arm64', exists), join('/build', 'LinkShell.Media-arm64.exe'));
  assert.equal(resolveNativeBinaryPath('/build', 'LinkShell.Viewer', 'arm64', exists), join('/build', 'LinkShell.Viewer.exe'));

  const x64Target = resolveInstallerTarget({ arch: 'x64', winDir: 'C:\\Windows', pathExists: () => false });
  assert.equal(x64Target.platform, 'x64');
  assert.equal(x64Target.fallbackPlatform, null);
  assert.match(x64Target.frameworkDir, /Framework64[\\/]v4\.0\.30319$/);

  const arm64Native = resolveInstallerTarget({
    arch: 'arm64',
    winDir: 'C:\\Windows',
    pathExists: (p) => /FrameworkArm64[\\/]v4\.0\.30319[\\/]csc\.exe$/.test(p),
  });
  assert.equal(arm64Native.platform, 'arm64');
  assert.equal(arm64Native.fallbackPlatform, 'anycpu');
  assert.match(arm64Native.frameworkDir, /FrameworkArm64[\\/]v4\.0\.30319$/);

  const arm64Cross = resolveInstallerTarget({ arch: 'arm64', winDir: 'C:\\Windows', pathExists: () => false });
  assert.equal(arm64Cross.platform, 'arm64');
  assert.equal(arm64Cross.fallbackPlatform, 'anycpu');
  assert.match(arm64Cross.frameworkDir, /Framework64[\\/]v4\.0\.30319$/);
});
