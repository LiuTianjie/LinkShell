// Starting, stopping and restarting a service that is already installed, through the service manager that
// supervises it, and keeping the host's unit file pointing at the current binary. Installing and removing
// the unit is in run.ts.
import {
  DEFAULT_FS,
  GATEWAY_SERVICE,
  HOST_SERVICE,
  isServiceSupported,
  normalizePathForCompare,
  platformPath,
  resolveServiceContext,
  resolveUnitFilePath,
  unitName,
  type CommandRunner,
  type ServiceContext,
  type ServiceContextOptions,
  type ServiceDeps,
  type ServicePlatform,
  type ServiceSpec,
  type ServiceStatusResult,
} from "./context.js";
import { bootstrapLaunchAgent, defaultRunner, formatCommandFailure, isLegacyLaunchctlUnsupported, runServiceCommand, writeServiceFileAtomic } from "./exec.js";
import { isPidAlive } from "../../utils/pid.js";
import { planInstallService } from "./plan.js";
import { defaultWaitForHostReady } from "./run.js";
import { getGatewayServiceStatus, getHomeServiceStatus, getServiceStatus, unitMatchesHome } from "./status.js";
import { extractGatewayFromServiceFile } from "./units.js";

/** systemd keeps its own copy of a unit; launchd and the scheduled task read the file when they start it. */
async function reloadRewrittenUnit(platform: ServicePlatform, runner: CommandRunner): Promise<void> {
  if (platform === "linux") {
    await runServiceCommand(runner, { command: "systemctl", args: ["--user", "daemon-reload"] });
  }
}

/** Loads a LaunchAgent again from its plist, so launchd takes a rewritten one. */
async function reloadLaunchAgent(runner: CommandRunner, domain: string, name: string, filePath: string): Promise<void> {
  const bootout = await runner("launchctl", ["bootout", `${domain}/${name}`]);
  const bootCmd = { command: "launchctl", args: ["bootstrap", domain, filePath] };
  const bootRes = await bootstrapLaunchAgent(runner, bootCmd, bootout.exitCode === 0);
  if (bootRes.exitCode !== 0 && isLegacyLaunchctlUnsupported(bootRes)) {
    await runner("launchctl", ["unload", "-w", filePath]);
    await runServiceCommand(runner, { command: "launchctl", args: ["load", "-w", filePath] });
  } else if (bootRes.exitCode !== 0) {
    throw new Error(formatCommandFailure(bootCmd, bootRes));
  }
}

/** Restarts a loaded LaunchAgent in place, loading it again only if launchd refuses. */
async function kickstartLaunchAgent(runner: CommandRunner, domain: string, name: string, filePath: string): Promise<void> {
  const kick = await runner("launchctl", ["kickstart", "-k", `${domain}/${name}`]);
  if (kick.exitCode !== 0) {
    await reloadLaunchAgent(runner, domain, name, filePath);
  }
}

/**
 * Atomically updates an installed OS service unit/plist/wrapper if `nodePath`, `entryScript`, or
 * bundle environment changed (e.g. during Clean-Takeover Phase 2 before unloading the old host).
 */
export async function syncManagedHostServiceUnit(
  options: ServiceContextOptions = {},
  deps: ServiceDeps = {},
): Promise<{ updated: boolean; matched: boolean; filePath?: string }> {
  let ctx: ServiceContext;
  try {
    ctx = resolveServiceContext(options);
  } catch {
    return { updated: false, matched: false };
  }
  const fsImpl = deps.fs ?? DEFAULT_FS;
  const runner = deps.runner ?? defaultRunner;
  const filePath = resolveUnitFilePath(ctx, HOST_SERVICE);
  if (!fsImpl.existsSync(filePath)) return { updated: false, matched: false, filePath };

  let existingContent: string;
  try {
    existingContent = fsImpl.readFileSync(filePath, "utf8");
    if (!unitMatchesHome(ctx.platform, existingContent, ctx)) return { updated: false, matched: false, filePath };
  } catch {
    return { updated: false, matched: false, filePath };
  }

  const preservedGateway = options.gateway ?? extractGatewayFromServiceFile(ctx.platform, existingContent);
  const updatedPlan = planInstallService({ ...options, gateway: preservedGateway });
  if (existingContent === updatedPlan.fileContent) {
    return { updated: false, matched: true, filePath };
  }
  writeServiceFileAtomic(fsImpl, updatedPlan.filePath, updatedPlan.fileContent, updatedPlan.fileMode);
  await reloadRewrittenUnit(ctx.platform, runner);
  return { updated: true, matched: true, filePath };
}

/** Starts the installed host unit. `rewritten` says its file has just changed, so a running copy is replaced. */
async function startHostUnit(
  ctx: ServiceContext,
  status: ServiceStatusResult,
  rewritten: boolean,
  runner: CommandRunner,
): Promise<void> {
  const name = unitName(ctx.platform, HOST_SERVICE);
  switch (ctx.platform) {
    case "linux":
      await runServiceCommand(runner, { command: "systemctl", args: ["--user", rewritten ? "restart" : "start", name] });
      return;
    case "darwin": {
      const domain = `gui/${ctx.uid}`;
      if (status.loaded && !rewritten) {
        await kickstartLaunchAgent(runner, domain, name, status.filePath);
      } else {
        await reloadLaunchAgent(runner, domain, name, status.filePath);
      }
      return;
    }
    case "win32":
      if (rewritten && status.running) {
        await runner("schtasks", ["/End", "/TN", name]);
      }
      await runServiceCommand(runner, { command: "schtasks", args: ["/Run", "/TN", name] });
      return;
  }
}

/**
 * Starts an installed OS-supervised host service for `options.linkshellHome` without spawning
 * an unsupervised duplicate daemon. Refreshes the service unit atomically if binary paths changed.
 */
export async function startManagedHostService(
  options: ServiceContextOptions & { waitTimeoutMs?: number } = {},
  deps: ServiceDeps = {},
): Promise<"started" | "not-managed"> {
  let ctx: ServiceContext;
  try {
    ctx = resolveServiceContext(options);
  } catch {
    return "not-managed";
  }
  const runner = deps.runner ?? defaultRunner;
  const waitReady = deps.waitForHostReady ?? (deps.runner ? undefined : defaultWaitForHostReady);
  const status = await getHomeServiceStatus(options, deps).catch(() => undefined);
  if (!status || !status.installed) return "not-managed";

  const synced = await syncManagedHostServiceUnit(options, deps);
  if (!synced.matched) return "not-managed";

  if (status.running && !synced.updated) {
    if (waitReady) {
      const timeoutMs = options.waitTimeoutMs ?? 20_000;
      const ready = await waitReady(ctx.linkshellHome, timeoutMs);
      if (!ready) {
        // The OS supervisor reports running, yet the control socket never answered — restart once to self-heal.
        await restartHostUnit(ctx, status.filePath, false, runner);
        const readyAfterRestart = await waitReady(ctx.linkshellHome, timeoutMs);
        if (!readyAfterRestart) {
          const logPath = platformPath(ctx.platform).join(ctx.linkshellHome, "host.log");
          throw new Error(
            `LinkShell host service (${status.serviceName}) is running, but host did not become ready within ${timeoutMs / 1000}s; see ${logPath}`,
          );
        }
      }
    }
    return "started";
  }
  await startHostUnit(ctx, status, synced.updated, runner);

  if (waitReady) {
    const ready = await waitReady(ctx.linkshellHome, options.waitTimeoutMs ?? 20_000);
    if (!ready) {
      const logPath = platformPath(ctx.platform).join(ctx.linkshellHome, "host.log");
      throw new Error(
        `LinkShell host service (${status.serviceName}) started, but host did not become ready within ${(options.waitTimeoutMs ?? 20_000) / 1000}s; see ${logPath}`,
      );
    }
  }
  return "started";
}

/**
 * Asks the service manager to stop a running unit. With `strictBootout`, a launchd refusal other than
 * "no such service" is an error; without it the refusal is left alone.
 */
async function stopUnit(
  ctx: ServiceContext,
  service: ServiceSpec,
  filePath: string,
  runner: CommandRunner,
  options: { strictBootout: boolean },
): Promise<void> {
  const name = unitName(ctx.platform, service);
  switch (ctx.platform) {
    case "linux":
      await runServiceCommand(runner, { command: "systemctl", args: ["--user", "stop", name] });
      return;
    case "darwin": {
      const target = `gui/${ctx.uid}/${name}`;
      const res = await runner("launchctl", ["bootout", target]);
      if (res.exitCode !== 0 && isLegacyLaunchctlUnsupported(res)) {
        await runServiceCommand(runner, { command: "launchctl", args: ["unload", filePath] });
      } else if (
        options.strictBootout &&
        res.exitCode !== 0 &&
        !/could not find service|service not found/i.test(`${res.stdout}\n${res.stderr}`)
      ) {
        throw new Error(formatCommandFailure({ command: "launchctl", args: ["bootout", target] }, res));
      }
      return;
    }
    case "win32":
      await runServiceCommand(runner, { command: "schtasks", args: ["/End", "/TN", name] });
      return;
  }
}

/**
 * Stops the LinkShell host via its OS service manager if the service is actively managing it.
 * Prevents systemd `Restart=on-failure` or launchd `KeepAlive` from immediately respawning the host.
 */
export async function stopManagedHostService(
  options: ServiceContextOptions = {},
  deps: ServiceDeps = {},
): Promise<"stopped" | "not-managed"> {
  let ctx: ServiceContext;
  try {
    ctx = resolveServiceContext(options);
  } catch {
    return "not-managed";
  }
  const fsImpl = deps.fs ?? DEFAULT_FS;
  const runner = deps.runner ?? defaultRunner;
  const status = await getServiceStatus(options, deps).catch(() => undefined);
  if (!status || (!status.running && !status.loaded)) return "not-managed";

  if (!status.installed) {
    // On macOS, a deleted plist can leave a KeepAlive LaunchAgent loaded in launchd memory.
    // Boot it out for the default home so it stops respawning fighting Hosts.
    if (ctx.platform !== "darwin") return "not-managed";
    const defaultHome = platformPath(ctx.platform).join(ctx.homeDir, ".linkshell");
    if (normalizePathForCompare(ctx.platform, ctx.linkshellHome) !== normalizePathForCompare(ctx.platform, defaultHome)) {
      return "not-managed";
    }
  } else {
    try {
      const content = fsImpl.readFileSync(status.filePath, "utf8");
      if (!unitMatchesHome(ctx.platform, content, ctx)) return "not-managed";
    } catch {}
  }

  // On macOS/Linux, a loaded unit that is momentarily not running (e.g. launchd KeepAlive
  // throttle between crash restarts) MUST still be unloaded so it cannot respawn a fighting Host.
  // On Windows, `loaded` merely means the scheduled task exists in Task Scheduler.
  if (ctx.platform === "win32" && !status.running) return "not-managed";
  await stopUnit(ctx, HOST_SERVICE, status.filePath, runner, { strictBootout: status.running });
  return "stopped";
}

/** Stops the gateway via its OS user service manager if active. */
export async function stopManagedGatewayService(
  options: ServiceContextOptions = {},
  deps: ServiceDeps = {},
): Promise<"stopped" | "not-managed"> {
  let ctx: ServiceContext;
  try {
    ctx = resolveServiceContext(options);
  } catch {
    return "not-managed";
  }
  if (!isServiceSupported(GATEWAY_SERVICE, ctx.platform)) return "not-managed";
  const runner = deps.runner ?? defaultRunner;
  const status = await getGatewayServiceStatus(options, deps).catch(() => undefined);
  if (!status || !status.installed || !status.running) return "not-managed";

  await stopUnit(ctx, GATEWAY_SERVICE, status.filePath, runner, { strictBootout: false });
  return "stopped";
}

/** Restarts the installed host unit; `rewritten` says its file has just changed. */
async function restartHostUnit(ctx: ServiceContext, filePath: string, rewritten: boolean, runner: CommandRunner): Promise<void> {
  const name = unitName(ctx.platform, HOST_SERVICE);
  switch (ctx.platform) {
    case "linux":
      await runServiceCommand(runner, { command: "systemctl", args: ["--user", "restart", name] });
      return;
    case "darwin": {
      const domain = `gui/${ctx.uid}`;
      if (rewritten) {
        await reloadLaunchAgent(runner, domain, name, filePath);
      } else {
        await kickstartLaunchAgent(runner, domain, name, filePath);
      }
      return;
    }
    case "win32":
      await runner("schtasks", ["/End", "/TN", name]);
      await runServiceCommand(runner, { command: "schtasks", args: ["/Run", "/TN", name] });
      return;
  }
}

/**
 * Restarts a service-managed host while keeping supervision intact, refreshing the unit/plist if
 * `nodePath` or `entryScript` changed (e.g. after `linkshell upgrade`).
 */
export async function restartManagedHostService(
  options: ServiceContextOptions & { waitTimeoutMs?: number } = {},
  deps: ServiceDeps = {},
): Promise<"restarted" | "not-managed"> {
  let ctx: ServiceContext;
  try {
    ctx = resolveServiceContext(options);
  } catch {
    return "not-managed";
  }
  const fsImpl = deps.fs ?? DEFAULT_FS;
  const runner = deps.runner ?? defaultRunner;
  const waitReady = deps.waitForHostReady ?? (deps.runner ? undefined : defaultWaitForHostReady);
  const status = await getServiceStatus(options, deps).catch(() => undefined);
  if (!status || !status.installed) return "not-managed";

  let existingContent = "";
  try {
    existingContent = fsImpl.readFileSync(status.filePath, "utf8");
    if (!unitMatchesHome(ctx.platform, existingContent, ctx)) return "not-managed";
  } catch {}

  if (!status.running && !status.loaded) return "not-managed";

  const previousPid = status.running ? status.pid : undefined;
  const preservedGateway = options.gateway ?? extractGatewayFromServiceFile(ctx.platform, existingContent);
  const updatedPlan = planInstallService({ ...options, gateway: preservedGateway });
  const unitChanged = existingContent !== updatedPlan.fileContent;

  if (unitChanged) {
    writeServiceFileAtomic(fsImpl, updatedPlan.filePath, updatedPlan.fileContent, updatedPlan.fileMode);
    await reloadRewrittenUnit(ctx.platform, runner);
  }
  await restartHostUnit(ctx, updatedPlan.filePath, unitChanged, runner);

  if (waitReady) {
    // When running against a real OS supervisor, wait briefly for the previous PID to exit so
    // `defaultWaitForHostReady` cannot falsely succeed against the dying Host's still-open socket.
    if (!deps.runner && !deps.waitForHostReady && previousPid && previousPid > 0) {
      const exitDeadline = Date.now() + 8_000;
      while (isPidAlive(previousPid) && Date.now() < exitDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    const ready = await waitReady(ctx.linkshellHome, options.waitTimeoutMs ?? 25_000);
    if (!ready) {
      throw new Error(
        `LinkShell host service (${updatedPlan.serviceName}) restarted, but host did not become ready within ${(options.waitTimeoutMs ?? 25_000) / 1000}s; see ${updatedPlan.logPath}`,
      );
    }
  }
  return "restarted";
}
