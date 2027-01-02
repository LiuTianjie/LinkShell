import { execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import { loadAuth } from "../auth.js";
import { cachedMembership } from "../pro-membership.js";
import { isHostStarting, linkshellDir, readHostOwner, readPid } from "../utils/daemon.js";
import { lanEntry } from "../utils/lan-gateway.js";
import { standaloneBundle } from "../utils/standalone.js";
import { gatewayChoice, runDesktopSidecarAction } from "./desktop-actions.js";
import { resolveHostMode, silenceSqliteWarning, withRunningHost } from "./host.js";
import { accessPasswordEnabled } from "./password.js";

export { gatewayChoice };

export function installationSource(path: string): "homebrew" | "npm" {
  return path.includes(`${sep}Cellar${sep}linkshell${sep}`) ? "homebrew" : "npm";
}

function desktopAccount() {
  const auth = loadAuth();
  return auth?.userId ? { state: "signed-in", email: auth.email, userId: auth.userId, ...cachedMembership(auth.userId) } : { state: "signed-out" };
}

/** A versioned, read-only snapshot. Missing sections stay unknown, never healthy. */
export async function desktopSnapshot(version: string, options: { includeSessions?: boolean } = {}) {
  let executable = process.argv[1]!;
  try { executable = realpathSync(executable); } catch { /* Retain the launch path for diagnosis. */ }
  const home = linkshellDir();
  const account = desktopAccount();
  const includeSessions = options.includeSessions !== false;
  let liveAccess: { password?: boolean } | undefined;
  const [result, modeStatus] = await Promise.all([
    withRunningHost(async (client) => {
      const [machine, gateway, accessResult, sessions] = await Promise.all([
        client.call("machine.info", {}, 5000),
        client.call("gateway.status", {}, 5000),
        client.call("access.status", {}, 5000).catch(() => undefined),
        includeSessions ? client.call("sessions.list", { limit: 200 }, 5000) : Promise.resolve(undefined),
      ]);
      liveAccess = accessResult;
      return {
        machine,
        gateway,
        ...(sessions ? { sessions: sessions.sessions, hasMoreSessions: Boolean(sessions.nextBefore) } : {}),
      };
    }),
    resolveHostMode(home).catch(() => ({
      hostMode: "app" as const,
      serviceInstalled: false,
      serviceRunning: false,
    })),
  ]);
  const access = {
    password: typeof liveAccess?.password === "boolean"
      ? liveAccess.password
      : await accessPasswordEnabled({ live: false }).catch(() => false),
  };
  const lan = lanEntry(home);
  // A just-launched Host may publish its ownership while the first RPC connects.
  const pid = readPid("host");
  const base = {
    account,
    access,
    schema: 1,
    cliVersion: version,
    home,
    source: standaloneBundle() ? "standalone" : installationSource(executable),
    executable,
    hostOwner: pid ? readHostOwner(pid) ?? "external" : "none",
    appBundle: standaloneBundle(),
    hostMode: modeStatus.hostMode,
    serviceInstalled: modeStatus.serviceInstalled,
    serviceRunning: modeStatus.serviceRunning,
    ...(lan ? { lan } : {}),
  };
  if (result) return { ...base, status: "running", ...result };
  if (pid) {
    return { ...base, status: isHostStarting(home, { expectedPid: pid }) ? "starting" : "unreachable" };
  }
  return { ...base, status: isHostStarting(home) ? "starting" : "stopped" };
}

async function jsonInput(input: AsyncIterable<string | Buffer>): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > 8192) throw new Error("输入过长");
    chunks.push(buffer);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function passwordInput(input: AsyncIterable<string | Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > 4096) throw new Error("密码过长，请输入 4 到 128 位");
    chunks.push(buffer);
  }
  let password: unknown;
  try { password = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.password; } catch { /* Never echo the input. */ }
  if (typeof password !== "string" || password.length < 4 || password.length > 128) throw new Error("密码需要 4 到 128 位");
  return password;
}

/** Email and password, as JSON on stdin like the access password: never on the command line. */
async function credentialsInput(input: AsyncIterable<string | Buffer>): Promise<{ email: string; password: string }> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > 4096) throw new Error("登录信息过长，请检查邮箱和密码");
    chunks.push(buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof value?.email === "string" && typeof value?.password === "string" && value.email.trim() && value.password) {
      return { email: value.email, password: value.password };
    }
  } catch { /* Never echo an input that contains a password. */ }
  throw new Error("请输入邮箱和密码。");
}

/** Thin CLI dispatcher delegating all management actions to `desktop-actions.ts`. */
export async function runDesktop(
  version: string,
  action: string,
  input: AsyncIterable<string | Buffer> = process.stdin,
  options: { provider?: string } = {},
): Promise<void> {
  silenceSqliteWarning();
  try {
    if (action === "snapshot") {
      process.stdout.write(`${JSON.stringify(await desktopSnapshot(version))}\n`);
      return;
    }

    let actionName = action;
    let payload: Record<string, unknown> = {};

    if (action.startsWith("usage-")) {
      const match = /^usage-(1|7|30)-(.{1,128})$/.exec(action);
      if (!match) throw new Error("无效的用量筛选条件");
      actionName = "usage";
      payload = { days: Number(match[1]), agent: match[2]! };
    } else if (action === "login-password") {
      payload = await credentialsInput(input);
    } else if (action === "login-oauth") {
      payload = { provider: options.provider };
    } else if (action === "set-password") {
      payload = { password: await passwordInput(input) };
    } else if (
      action === "set-gateway" ||
      action === "set-host-mode" ||
      action === "install-service" ||
      action === "uninstall-service" ||
      action === "prepare-update"
    ) {
      payload = await jsonInput(input);
    }

    const result = await runDesktopSidecarAction(version, actionName, payload, {
      onAuthorize: (provider, url) => {
        // A line before the result: the window shows the link to reopen or copy while it waits.
        process.stdout.write(`${JSON.stringify({ event: "authorize", provider, url })}\n`);
      },
      stderr: (line) => { process.stderr.write(`${line}\n`); },
    });

    if (result.kind === "json") {
      process.stdout.write(`${JSON.stringify(result.payload)}\n`);
      return;
    }
    const snapshot = await desktopSnapshot(version, { includeSessions: action !== "startup" });
    process.stdout.write(`${JSON.stringify(snapshot)}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ schema: 1, status: "unknown", error: error instanceof Error ? error.message : String(error) })}\n`);
    process.exitCode = 1;
  }
}

export async function openDesktop(): Promise<void> {
  if (process.platform === "win32") {
    const app = standaloneBundle();
    if (!app) throw new Error("请安装 LinkShell Windows 桌面版，然后从开始菜单打开 LinkShell");
    const child = spawn(join(app, "LinkShell.exe"), [], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    return;
  }
  if (process.platform !== "darwin") throw new Error("LinkShell.app is available on macOS only");
  silenceSqliteWarning();
  const { shippedApp } = await import("@linkshell/host/core");
  const app = shippedApp();
  if (!app) throw new Error("LinkShell.app is missing; reinstall linkshell-cli with optional dependencies enabled");
  // Pass the exact Node and CLI pair: Finder's PATH need not contain the user's package manager.
  await promisify(execFile)("/usr/bin/open", ["-n", "-a", app, "--args", "--dashboard", "--cli-node", process.execPath, ...process.execArgv.flatMap((arg) => ["--cli-arg", arg]), "--cli-script", realpathSync(process.argv[1]!), "--cli-path", process.env.PATH ?? "", "--home", linkshellDir()]);
}
