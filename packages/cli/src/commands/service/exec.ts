// Running one command for a service manager and writing one unit file: the default runner, what a failed
// command is reported as, and how an old launchctl is recognised. It decides nothing about which commands run.
import { execFile } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { DEFAULT_FS, type CommandResult, type CommandRunner, type ServiceCommand, type ServiceFs } from "./context.js";
import { formatCommand } from "./plan.js";

export const defaultRunner: CommandRunner = (command, args) =>
  new Promise((resolve) => {
    const env = process.platform === "win32" ? process.env : { ...process.env, LC_ALL: "C" };
    execFile(command, args, { encoding: "utf8", timeout: 25_000, windowsHide: true, env }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
        return;
      }
      const code = typeof (error as NodeJS.ErrnoException & { status?: unknown }).code === "number"
        ? Number((error as NodeJS.ErrnoException & { status?: number }).code)
        : typeof (error as { status?: unknown }).status === "number"
          ? Number((error as { status?: number }).status)
          : 1;
      resolve({
        exitCode: code,
        stdout: stdout ?? "",
        stderr: stderr ?? error.message,
        error,
      });
    });
  });

export function isLegacyLaunchctlUnsupported(result: CommandResult): boolean {
  const combined = `${result.stdout}\n${result.stderr}`;
  return /unrecognized subcommand|unknown subcommand|not supported|usage:\s*launchctl/i.test(combined);
}

function isTransientBootstrapTeardownError(result: CommandResult): boolean {
  const combined = `${result.stdout}\n${result.stderr}`;
  return (
    result.exitCode === 5 ||
    result.exitCode === 37 ||
    /input\/output error|operation already in progress/i.test(combined)
  );
}

/**
 * Runs `launchctl bootstrap` and retries briefly when an immediately preceding `bootout`
 * succeeded (exit 0) and launchd is still finishing asynchronous job teardown.
 */
export async function bootstrapLaunchAgent(
  runner: CommandRunner,
  cmd: ServiceCommand,
  bootoutSucceeded: boolean,
  options: { maxAttempts?: number; retryDelayMs?: number } = {},
): Promise<CommandResult> {
  const maxAttempts = bootoutSucceeded ? Math.max(1, options.maxAttempts ?? 5) : 1;
  const retryDelayMs = options.retryDelayMs ?? 200;
  let result = await runner(cmd.command, cmd.args);
  for (let attempt = 1; attempt < maxAttempts && result.exitCode !== 0 && !isLegacyLaunchctlUnsupported(result) && isTransientBootstrapTeardownError(result); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    result = await runner(cmd.command, cmd.args);
  }
  return result;
}

export function formatCommandFailure(cmd: ServiceCommand, result: CommandResult): string {
  const detail = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join(" — ");
  const base = `${formatCommand(cmd)} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`;
  if (cmd.command === "launchctl" && /input\/output error/i.test(detail)) {
    return `${base} — ensure you are running inside an active macOS user GUI session`;
  }
  if (cmd.command === "systemctl") {
    if (/not been booted with systemd|system has not been booted/i.test(detail)) {
      return `${base} — this environment is not booted with systemd (Docker, WSL2 without systemd=true in /etc/wsl.conf, or Alpine/OpenRC). Use \`linkshell host --daemon\` instead.`;
    }
    if (/failed to connect to bus|no medium found|connection refused/i.test(detail)) {
      return `${base} — systemd user bus is unavailable. If you switched users with \`su\`/\`sudo\`, log in directly via SSH or export XDG_RUNTIME_DIR="/run/user/$(id -u)" DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus".`;
    }
  }
  return base;
}

export async function runServiceCommand(runner: CommandRunner, cmd: ServiceCommand): Promise<CommandResult> {
  const result = await runner(cmd.command, cmd.args);
  if (result.exitCode !== 0 && !cmd.ignoreFailure) {
    throw new Error(formatCommandFailure(cmd, result));
  }
  return result;
}

export function writeServiceFileAtomic(fsImpl: ServiceFs, filePath: string, content: string, mode: number): void {
  if (fsImpl !== DEFAULT_FS) {
    fsImpl.writeFileSync(filePath, content, { mode });
    return;
  }
  const temporary = `${filePath}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { mode });
  renameSync(temporary, filePath);
}
