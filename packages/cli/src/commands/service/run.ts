// Carrying out an install or uninstall plan: stopping what the unit would collide with, writing the unit file,
// running the plan's commands in the platform's order and reporting the result. The plan itself is made in
// plan.ts; starting and stopping a service that is already installed is in managed.ts.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import { stdoutStyle } from "../../utils/format.js";
import { parsePid } from "../../utils/pid.js";
import {
  DEFAULT_FS,
  GATEWAY_SERVICE,
  HOST_SERVICE,
  normalizePathForCompare,
  platformPath,
  resolveServiceContext,
  type CommandRunner,
  type InstallServicePlan,
  type ServiceContextOptions,
  type ServiceDeps,
  type ServiceFs,
  type ServicePlatform,
  type ServiceSpec,
  type UninstallServicePlan,
} from "./context.js";
import { bootstrapLaunchAgent, defaultRunner, formatCommandFailure, isLegacyLaunchctlUnsupported, runServiceCommand, writeServiceFileAtomic } from "./exec.js";
import {
  formatInstallDryRun,
  formatUninstallDryRun,
  planInstallGatewayService,
  planInstallService,
  planUninstallGatewayService,
  planUninstallService,
} from "./plan.js";
import { checkLinuxLinger } from "./status.js";

export async function defaultWaitForHostReady(linkshellHome: string, timeoutMs: number): Promise<boolean> {
  const host = await import("@linkshell/host/core");
  const { hostSocket } = host.hostPaths(linkshellHome);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await host.isHostRunning(hostSocket)) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

async function defaultWaitForGatewayReady(host: string | undefined, port: number, timeoutMs: number): Promise<boolean> {
  const probeHost = host && host !== "0.0.0.0" && host !== "::" ? host : "127.0.0.1";
  const url = `http://${probeHost.includes(":") ? `[${probeHost}]` : probeHost}:${port}/healthz`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return true;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

export async function stopHostByPidFile(
  linkshellHome: string,
  platform: ServicePlatform,
  fsImpl: ServiceFs = DEFAULT_FS,
): Promise<boolean> {
  const pidFile = platformPath(platform).join(linkshellHome, "host.pid");
  if (!fsImpl.existsSync(pidFile)) return false;

  const pid = parsePid(fsImpl.readFileSync(pidFile, "utf8"));
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  // Import lazily so module load never caches LINKSHELL_HOME before tests or callers set it.
  const daemon = await import("../../utils/daemon.js");
  if (normalizePathForCompare(platform, linkshellHome) === normalizePathForCompare(platform, daemon.linkshellDir())) {
    return daemon.stopDaemonAndWait("host", 15_000, pid);
  }

  // Verify process identity even for a custom LINKSHELL_HOME so a recycled PID is never signaled.
  if (!daemon.verifyDaemonIdentity("host", pid, { platform, home: linkshellHome })) {
    try { fsImpl.rmSync(pidFile, { force: true }); } catch {}
    return false;
  }

  if (platform === "win32") {
    const { connectHost, hostPaths } = await import("@linkshell/host/core");
    const client = await connectHost(hostPaths(linkshellHome).hostSocket);
    try { await client.call("desktop.shutdown", { pid }, 5000); }
    finally { client.close(); }
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        fsImpl.rmSync(pidFile, { force: true });
        return false;
      }
      throw error;
    }
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        fsImpl.rmSync(pidFile, { force: true });
        return true;
      }
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Existing LinkShell host (PID ${pid}) did not stop within 10s.`);
}

async function ensureLinuxLingerAndReport(
  user: string | undefined,
  runner: CommandRunner,
  fsImpl: ServiceFs,
  deps: ServiceDeps,
): Promise<{ lingerEnabled?: boolean; banner?: string }> {
  const linger = deps.checkLinger
    ? await deps.checkLinger(user)
    : await checkLinuxLinger({ user, runner, fs: fsImpl });
  if (linger === true) return { lingerEnabled: true };
  if (linger !== false || !user) return { lingerEnabled: linger };

  const enableRes = await runner("loginctl", ["enable-linger", user]);
  if (enableRes.exitCode === 0) {
    return { lingerEnabled: true };
  }
  return {
    lingerEnabled: false,
    banner: [
      "  ! User linger is disabled — systemd will stop this service when your SSH session ends.",
      "    To keep LinkShell running after logout and across reboots, run:",
      `      sudo loginctl enable-linger ${user}`,
    ].join("\n"),
  };
}

function persistHostModeConfig(linkshellHome: string, mode: "app" | "service", fsImpl: ServiceFs): void {
  if (fsImpl !== DEFAULT_FS) return;
  try {
    mkdirSync(linkshellHome, { recursive: true, mode: 0o700 });
    const configPath = (process.platform === "win32" ? win32 : posix).join(linkshellHome, "config.json");
    let existing: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {}
    const next = { ...existing, hostMode: mode };
    const temporary = `${configPath}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, configPath);
    if (process.platform !== "win32") {
      try { chmodSync(configPath, 0o600); } catch {}
    }
  } catch {
    // Non-fatal: config persistence must not block service management.
  }
}


type LingerNote = { lingerEnabled?: boolean; banner?: string };

/** Where installing the host and installing the gateway differ in what they do, not only in names. */
interface InstallHooks {
  /** Stops a copy the service manager did not start, so the unit does not bring up a second one. Host only. */
  stopUnmanaged?: () => Promise<unknown>;
  /** Asked once systemd has started the unit. `failure` completes "Service … was enabled, but …". */
  readiness?: { wait: () => Promise<boolean>; failure: string };
  /** Runs once the service is installed, before the summary. */
  onInstalled?: () => void;
  /** Summary lines only this service has, shown under the title. */
  summaryLines?: string[];
}

async function installLaunchAgent(
  plan: InstallServicePlan,
  runner: CommandRunner,
  writeUnit: () => void,
  hooks: InstallHooks,
): Promise<void> {
  const bootout = await runner(plan.commands[0]!.command, plan.commands[0]!.args);
  if (bootout.exitCode !== 0 && isLegacyLaunchctlUnsupported(bootout) && plan.fallbackCommands?.[0]) {
    await runner(plan.fallbackCommands[0].command, plan.fallbackCommands[0].args);
  }
  await hooks.stopUnmanaged?.();

  writeUnit();

  const bootstrapCmd = plan.commands[1]!;
  const bootstrapRes = await bootstrapLaunchAgent(runner, bootstrapCmd, bootout.exitCode === 0);
  if (bootstrapRes.exitCode !== 0) {
    if (isLegacyLaunchctlUnsupported(bootstrapRes) && plan.fallbackCommands) {
      for (const cmd of plan.fallbackCommands) {
        await runServiceCommand(runner, cmd);
      }
    } else {
      throw new Error(formatCommandFailure(bootstrapCmd, bootstrapRes));
    }
  }
  if (hooks.readiness) {
    const ready = await hooks.readiness.wait();
    if (!ready) {
      throw new Error(
        `Service ${plan.serviceName} was installed, but ${hooks.readiness.failure}. ` +
        `Inspect logs at: ${plan.logPath}`,
      );
    }
  }
}

async function installSystemdUnit(
  plan: InstallServicePlan,
  user: string | undefined,
  runner: CommandRunner,
  fsImpl: ServiceFs,
  deps: ServiceDeps,
  writeUnit: () => void,
  hooks: InstallHooks,
): Promise<LingerNote> {
  const activeProbe = await runner("systemctl", ["--user", "is-active", plan.serviceName]);
  const wasSystemdActive = activeProbe.exitCode === 0 && activeProbe.stdout.trim() === "active";

  writeUnit();

  await runServiceCommand(runner, plan.commands[0]!);
  if (!wasSystemdActive) {
    await hooks.stopUnmanaged?.();
  }
  await runServiceCommand(runner, plan.commands[1]!);
  if (wasSystemdActive) {
    await runServiceCommand(runner, { command: "systemctl", args: ["--user", "restart", plan.serviceName] });
  }
  if (hooks.readiness) {
    const ready = await hooks.readiness.wait();
    if (!ready) {
      throw new Error(
        `Service ${plan.serviceName} was enabled, but ${hooks.readiness.failure}. ` +
        `Inspect logs with: journalctl --user -u ${plan.serviceName} -n 50 (or ${plan.logPath})`,
      );
    }
  }
  return ensureLinuxLingerAndReport(user, runner, fsImpl, deps);
}

async function installScheduledTask(
  plan: InstallServicePlan,
  runner: CommandRunner,
  writeUnit: () => void,
  hooks: InstallHooks,
): Promise<void> {
  writeUnit();
  await hooks.stopUnmanaged?.();
  for (const cmd of plan.commands) {
    await runServiceCommand(runner, cmd);
  }
  if (hooks.readiness) {
    const ready = await hooks.readiness.wait();
    if (!ready) {
      throw new Error(
        `Service ${plan.serviceName} was installed, but ${hooks.readiness.failure}. ` +
        `Inspect logs at: ${plan.logPath}`,
      );
    }
  }
}

async function runInstall(
  plan: InstallServicePlan,
  service: ServiceSpec,
  options: { dryRun?: boolean; user?: string },
  deps: ServiceDeps,
  hooks: InstallHooks,
): Promise<InstallServicePlan> {
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  if (options.dryRun) {
    stdout(formatInstallDryRun(plan));
    return plan;
  }

  const fsImpl = deps.fs ?? DEFAULT_FS;
  const runner = deps.runner ?? defaultRunner;
  const pathApi = platformPath(plan.platform);
  const style = stdoutStyle();

  const writeUnit = () => {
    fsImpl.mkdirSync(pathApi.dirname(plan.filePath), { recursive: true });
    fsImpl.mkdirSync(plan.linkshellHome, { recursive: true, mode: 0o700 });
    if (plan.platform !== "win32" && fsImpl === DEFAULT_FS) {
      try { chmodSync(plan.linkshellHome, 0o700); } catch {}
    }
    writeServiceFileAtomic(fsImpl, plan.filePath, plan.fileContent, plan.fileMode);
  };

  let lingerNote: LingerNote = {};
  switch (plan.platform) {
    case "darwin":
      await installLaunchAgent(plan, runner, writeUnit, hooks);
      break;
    case "linux":
      lingerNote = await installSystemdUnit(plan, options.user, runner, fsImpl, deps, writeUnit, hooks);
      break;
    case "win32":
      await installScheduledTask(plan, runner, writeUnit, hooks);
      break;
  }

  hooks.onInstalled?.();

  stdout(
    [
      "",
      `  ${style.green("✓")} Installed LinkShell ${service.noun} service (${plan.serviceName})`,
      ...(hooks.summaryLines ?? []),
      `    File:   ${plan.filePath}`,
      `    Log:    ${plan.logPath}`,
      ...(lingerNote.lingerEnabled === true ? ["    Linger: enabled (persists across SSH logout and reboot)"] : []),
      `    Status: ${service.statusCommand}`,
      `    Remove: ${service.removeCommand}`,
      ...(lingerNote.banner ? ["", lingerNote.banner] : []),
      "",
    ].join("\n"),
  );
  return plan;
}

async function runUninstall(
  plan: UninstallServicePlan,
  service: ServiceSpec,
  options: { dryRun?: boolean },
  deps: ServiceDeps,
  onUninstalled?: () => void,
): Promise<UninstallServicePlan> {
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  if (options.dryRun) {
    stdout(formatUninstallDryRun(plan));
    return plan;
  }

  const fsImpl = deps.fs ?? DEFAULT_FS;
  const runner = deps.runner ?? defaultRunner;
  const hadFile = fsImpl.existsSync(plan.filePath);
  const style = stdoutStyle();

  for (const cmd of plan.commands) {
    const res = await runServiceCommand(runner, cmd);
    if (
      plan.platform === "darwin" &&
      cmd.args[0] === "bootout" &&
      res.exitCode !== 0 &&
      isLegacyLaunchctlUnsupported(res) &&
      plan.fallbackCommands?.[0]
    ) {
      await runServiceCommand(runner, plan.fallbackCommands[0]);
    }
  }

  fsImpl.rmSync(plan.filePath, { force: true });

  for (const cmd of plan.postRemoveCommands ?? []) {
    await runServiceCommand(runner, cmd);
  }

  onUninstalled?.();

  stdout(
    hadFile
      ? `\n  ${style.green("✓")} Uninstalled LinkShell ${service.noun} service (${plan.serviceName})\n\n`
      : `\n  LinkShell ${service.noun} service (${plan.serviceName}) is already uninstalled.\n\n`,
  );
  return plan;
}

export async function runInstallService(
  options: ServiceContextOptions & { dryRun?: boolean } = {},
  deps: ServiceDeps = {},
): Promise<InstallServicePlan> {
  const ctx = resolveServiceContext(options);
  const plan = planInstallService(options);
  const fsImpl = deps.fs ?? DEFAULT_FS;
  const stopExisting =
    deps.stopExistingHost ??
    (async (home: string) => {
      await stopHostByPidFile(home, plan.platform, fsImpl);
      if (fsImpl === DEFAULT_FS) {
        const { sweepStrayHostsForHome } = await import("../host.js");
        await sweepStrayHostsForHome(home, { gracefulTimeoutMs: 6_000 }).catch(() => undefined);
      }
    });
  const waitReady = deps.waitForHostReady ?? (deps.runner ? undefined : defaultWaitForHostReady);
  return runInstall(plan, HOST_SERVICE, { dryRun: options.dryRun, user: ctx.user }, deps, {
    stopUnmanaged: () => stopExisting(plan.linkshellHome),
    ...(waitReady
      ? { readiness: { wait: () => waitReady(plan.linkshellHome, 15_000), failure: "LinkShell host did not become ready within 15s" } }
      : {}),
    onInstalled: () => persistHostModeConfig(plan.linkshellHome, "service", fsImpl),
  });
}

export async function runUninstallService(
  options: ServiceContextOptions & { dryRun?: boolean } = {},
  deps: ServiceDeps = {},
): Promise<UninstallServicePlan> {
  return runUninstall(planUninstallService(options), HOST_SERVICE, options, deps, () =>
    persistHostModeConfig(resolveServiceContext(options).linkshellHome, "app", deps.fs ?? DEFAULT_FS),
  );
}

export async function runInstallGatewayService(
  options: ServiceContextOptions & { dryRun?: boolean; port?: number; host?: string } = {},
  deps: ServiceDeps = {},
): Promise<InstallServicePlan> {
  const ctx = resolveServiceContext(options);
  const port = options.port ?? 8787;
  const plan = planInstallGatewayService(options);
  const waitGateway = deps.waitForGatewayReady ?? (deps.runner ? undefined : defaultWaitForGatewayReady);
  return runInstall(plan, GATEWAY_SERVICE, { dryRun: options.dryRun, user: ctx.user }, deps, {
    ...(waitGateway
      ? { readiness: { wait: () => waitGateway(options.host, port, 10_000), failure: `/healthz did not respond on port ${port} within 10s` } }
      : {}),
    summaryLines: [`    Listen: ${options.host ?? "0.0.0.0"}:${port}`],
  });
}

export async function runUninstallGatewayService(
  options: ServiceContextOptions & { dryRun?: boolean } = {},
  deps: ServiceDeps = {},
): Promise<UninstallServicePlan> {
  return runUninstall(planUninstallGatewayService(options), GATEWAY_SERVICE, options, deps);
}
