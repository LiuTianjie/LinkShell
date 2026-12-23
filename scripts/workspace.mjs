import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const action = process.argv[2];
if (!['build', 'typecheck', 'test'].includes(action)) throw new Error('Unknown workspace action');
const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error('Run this script through pnpm');
if (action === 'test') {
  // The scripts in this directory belong to no package, so `pnpm -r test` never reaches their tests.
  const own = spawnSync(process.execPath, ['--test', 'scripts/*.test.mjs'], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'inherit', windowsHide: true });
  if (own.error) throw own.error;
  if (own.status !== 0) process.exit(own.status ?? 1);
}
const result = spawnSync(process.execPath, [pnpm, '-r', ...(process.platform !== 'darwin' ? ['--filter', '!@linkshell/mac'] : []), ...(action === 'test' ? ['--if-present', '--workspace-concurrency=1'] : []), action], { stdio: 'inherit', windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
