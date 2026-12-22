import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeWindowsArch } from './prune-runtime.mjs';
import { signWindowsBinaries } from './sign.mjs';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(app, '../..');

export function resolveInstallerTarget({
  arch = 'x64',
  winDir = process.env.WINDIR || 'C:\\Windows',
  pathExists = existsSync,
} = {}) {
  const targetArch = normalizeWindowsArch(arch);
  const framework64 = join(winDir, 'Microsoft.NET/Framework64/v4.0.30319');
  if (targetArch === 'arm64') {
    const frameworkArm64 = join(winDir, 'Microsoft.NET/FrameworkArm64/v4.0.30319');
    const frameworkDir = pathExists(join(frameworkArm64, 'csc.exe')) ? frameworkArm64 : framework64;
    return {
      arch: targetArch,
      frameworkDir,
      platform: 'arm64',
      fallbackPlatform: 'anycpu',
    };
  }
  return {
    arch: targetArch,
    frameworkDir: framework64,
    platform: 'x64',
    fallbackPlatform: null,
  };
}

export function buildInstaller(
  archive,
  output,
  { main = 'LinkShell.Windows.Installer', sources = [], sign = true, arch = 'x64', version: explicitVersion } = {},
) {
  if (process.platform !== 'win32' || !existsSync(archive)) throw new Error('Build the installer on Windows with an existing portable ZIP.');
  const target = resolveInstallerTarget({ arch });
  const version = explicitVersion || JSON.parse(readFileSync(join(app, 'package.json'))).version;
  const versionFile = join(app, 'build/installer-version.txt');
  writeFileSync(versionFile, version);
  const framework = target.frameworkDir;
  const refs = ['PresentationFramework', 'PresentationCore', 'WindowsBase', 'System.Xaml'].map(name => {
    const wpf = join(framework, 'WPF', name + '.dll');
    return '/r:' + (existsSync(wpf) ? wpf : join(framework, name + '.dll'));
  });
  const compileWithPlatform = (platform) => {
    const args = ['/nologo', '/optimize+', `/platform:${platform}`, '/target:winexe', '/codepage:65001', `/main:${main}`, ...refs,
      `/win32icon:${join(app, 'build/LinkShell.ico')}`, `/win32manifest:${join(app, 'src/app.manifest')}`, `/out:${output}`,
      `/resource:${archive},payload.zip`, `/resource:${versionFile},installer-version.txt`,
      `/resource:${join(app, 'src/DesktopTheme.xaml')},DesktopTheme.xaml`, `/resource:${join(app, 'build/brand.png')},brand.png`,
      '/r:System.Core.dll', '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll',
      join(app, 'src/Installer.cs'), join(app, 'src/InstallerEngine.cs'), join(app, 'src/InstallerUpdate.cs'), join(app, 'src/InstallerText.cs'), ...sources];
    return spawnSync(join(framework, 'csc.exe'), args, { windowsHide: true, encoding: 'utf8' });
  };
  let result = compileWithPlatform(target.platform);
  if (result.error) throw result.error;
  if (result.status !== 0 && target.fallbackPlatform) {
    const combined = `${result.stdout || ''}\n${result.stderr || ''}`;
    if (/\bCS1672\b/i.test(combined)) {
      // Legacy .NET Framework 4.x csc.exe rejects /platform:arm64 with CS1672; fall back to AnyCPU.
      result = compileWithPlatform(target.fallbackPlatform);
      if (result.error) throw result.error;
    }
  }
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) throw new Error(`Installer compiler failed (${result.status}).`);
  if (sign) signWindowsBinaries([output]);
  writeFileSync(`${output}.sha256`, `${createHash('sha256').update(readFileSync(output)).digest('hex')}  ${basename(output)}\n`);
  return output;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const inline = process.argv.find(arg => arg.startsWith('--arch='))?.slice(7);
  const flagIndex = process.argv.indexOf('--arch');
  const flagValue = flagIndex >= 0 ? process.argv[flagIndex + 1] : undefined;
  const arch = normalizeWindowsArch(inline ?? flagValue ?? process.env.LINKSHELL_WINDOWS_ARCH ?? 'x64');
  const version = JSON.parse(readFileSync(join(app, 'package.json'))).version;
  const archive = join(root, `artifacts/LinkShell-${version}-windows-${arch}.zip`);
  const expected = readFileSync(`${archive}.sha256`, 'utf8').trim().split(/\s+/)[0];
  if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== expected) throw new Error('Portable ZIP checksum mismatch; rebuild the bundle.');
  console.log(buildInstaller(archive, join(root, `artifacts/LinkShell-Setup-${version}-windows-${arch}.exe`), { arch, version }));
}
