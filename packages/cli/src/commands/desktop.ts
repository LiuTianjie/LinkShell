import { loadAuth } from "../auth.js";
import { runLogin } from "./login.js";
import { loginWithOAuth, loginWithPassword, openInBrowser, OAUTH_PROVIDERS, type OAuthProvider } from "./sign-in.js";
import { runLogout } from "./logout.js";
import { followAccountGateway, joinGatewayAfterLogin, readHostConfig, writeHostConfig, refreshGateway } from "./host.js";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { standaloneBundle } from "../utils/standalone.js";
import { prepareDesktopUpdate, recoverDesktopUpdate, stopDesktopUpdateHost } from "./desktop-update.js";
import { sep, join } from "node:path";
import { ensureHostRunning, silenceSqliteWarning, stopHost, withRunningHost } from "./host.js";
import { linkshellDir, readHostLaunch, readHostOwner, readPid, stopDaemonAndWait } from "../utils/daemon.js";
import { cachedMembership, refreshMembership } from "../pro-membership.js";
import { accessPasswordEnabled, applyAccessPassword } from "./password.js";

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
  const account = desktopAccount();
  const pid = readPid("host");
  const includeSessions = options.includeSessions !== false;
  let liveAccess: { password?: boolean } | undefined;
  const result = await withRunningHost(async (client) => {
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
  });
  const access = {
    password: typeof liveAccess?.password === "boolean"
      ? liveAccess.password
      : await accessPasswordEnabled({ live: false }).catch(() => false),
  };
  const base = { account, access, schema: 1, cliVersion: version, home: linkshellDir(), source: standaloneBundle() ? "standalone" : installationSource(executable), executable, hostOwner: pid ? readHostOwner(pid) ?? "external" : "none", appBundle: standaloneBundle() };
  return result ? { ...base, status: "running", ...result } : { ...base, status: pid ? "unreachable" : "stopped" };
}

/** The new password, as JSON on stdin (never on the command line, where `ps` shows it). */
/**
 * The gateway the window chose: `off`, or the address of one's own (ws, wss, http or https; the
 * host speaks WebSocket to either). The official one is `connect-gateway`.
 */
export function gatewayChoice(raw: unknown): string {
  if (raw === "off") return "off";
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) throw new Error("请输入网关地址");
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error("网关地址格式不正确，例如 wss://gateway.example.com"); }
  if (!["ws:", "wss:", "http:", "https:"].includes(url.protocol) || !url.hostname) throw new Error("网关地址需要以 wss://、ws://、https:// 或 http:// 开头");
  if (url.username || url.password) throw new Error("网关地址里不能带用户名或密码");
  return url.toString().replace(/\/+$/, "");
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
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) ?? {}; } catch { return {}; }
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

export async function runDesktop(version: string, action: string, input: AsyncIterable<string | Buffer> = process.stdin, options: { provider?: string } = {}): Promise<void> {
  silenceSqliteWarning();
  try {
    if (action === "quit-host") {
      // Unlike an update handoff this is an explicit Quit of this profile. A supervised
      // host must be stopped through its supervisor or it could immediately respawn.
      await stopHost();
      if (readPid("host") || await withRunningHost(async () => true)) throw new Error("本机服务尚未停止");
      const { hostPaths, reapOrphans } = await import("@linkshell/host");
      await reapOrphans(hostPaths().runDir, (line) => process.stderr.write(`${line}\n`));
      process.stdout.write('{"status":"stopped"}\n');
      return;
    }
    if (action === "account-refresh") await followAccountGateway((await refreshMembership()).plan);
    else if (action === "pair" || action === "pair-qr") {
      const result = await withRunningHost(async client => {
        const gateway = await client.call("gateway.status", {});
        if (gateway.status !== "online") throw new Error("请先连接网关。官方网关需要登录 iTool 会员账号；自建网关可以免登录配对。");
        return client.call("pairing.start", {}, 20_000);
      });
      if (!result) throw new Error("请先启动本机服务");
      if (action === "pair-qr") {
        // Reuse the encoder already shipped for terminal pairing; the desktop draws the matrix.
        const require = createRequire(import.meta.url);
        const QRCode = require("qrcode-terminal/vendor/QRCode") as new (type: number, level: number) => { addData(text: string): void; make(): void; modules: boolean[][] };
        const qr = new QRCode(-1, 0); // M error correction, matching the Mac pairing card.
        qr.addData(result.link); qr.make();
        process.stdout.write(`${JSON.stringify({ ...result, qr: qr.modules })}\n`);
      } else process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    if (action.startsWith("usage-")) {
      const match = /^usage-(1|7|30)-(.{1,128})$/.exec(action);
      if (!match) throw new Error("无效的用量筛选条件");
      const result = await withRunningHost(client => client.call("usage.summary", { days: Number(match[1]) as 1 | 7 | 30, agent: match[2]! }, 120_000));
      if (!result) throw new Error("请先启动本机服务");
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    if (action === "login") {
      const result = await runLogin();
      if (!result) throw new Error("登录未完成或已超时，请重试。");
      await joinGatewayAfterLogin(result.plan);
    }
    else if (action === "login-password") {
      const result = await loginWithPassword(await credentialsInput(input));
      await joinGatewayAfterLogin(result.plan);
    }
    else if (action === "login-oauth") {
      const provider = options.provider as OAuthProvider;
      if (!OAUTH_PROVIDERS.includes(provider)) throw new Error("不支持的登录方式");
      const result = await loginWithOAuth({
        provider,
        // A line before the result: the window shows the link to reopen or copy while it waits.
        open: (url) => {
          process.stdout.write(`${JSON.stringify({ event: "authorize", provider, url })}\n`);
          openInBrowser(url);
        },
      });
      await joinGatewayAfterLogin(result.plan);
    }
    else if (action === "logout") await runLogout();
    else if (action === "connect-gateway") {
      if (!loadAuth()?.userId) throw new Error("请先登录账号。");
      if (process.env.LINKSHELL_GATEWAY) throw new Error("网关由启动环境指定，请移除 LINKSHELL_GATEWAY 后重新打开 App。");
      const config = readHostConfig(linkshellDir());
      delete config.gateway;
      writeHostConfig(linkshellDir(), config);
      await ensureHostRunning();
      await refreshGateway(15_000);
    }
    else if (action === "set-gateway") {
      if (process.env.LINKSHELL_GATEWAY) throw new Error("网关由启动环境指定，请移除 LINKSHELL_GATEWAY 后重新打开 App。");
      const gateway = gatewayChoice((await jsonInput(input)).gateway);
      writeHostConfig(linkshellDir(), { ...readHostConfig(linkshellDir()), gateway });
      await ensureHostRunning();
      await refreshGateway(15_000);
    }
    else if (action === "set-password") await applyAccessPassword(await passwordInput(input));
    else if (action === "remove-password") await applyAccessPassword(undefined);
    else if (action === "prepare-update") { await prepareDesktopUpdate(); }
    else if (action === "recover-update") { await recoverDesktopUpdate(version); }
    else if (action === "stop-update-host") { await stopDesktopUpdateHost(); }
    else if (action === "startup") {
      // Combine update recovery, stopped-host auto-start and initial snapshot into one process spawn.
      try { await recoverDesktopUpdate(version); }
      catch (error) { throw new Error(`服务恢复需要处理：${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
      const current = await desktopSnapshot(version, { includeSessions: false });
      if (current.status !== "stopped") {
        process.stdout.write(`${JSON.stringify(current)}\n`);
        return;
      }
      try { await ensureHostRunning(); }
      catch (error) { throw new Error(`后台服务启动失败：${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
      process.stdout.write(`${JSON.stringify(await desktopSnapshot(version, { includeSessions: false }))}\n`);
      return;
    }
    else if (action === "start") await ensureHostRunning();
    else if (action === "stop" || action === "restart") {
      const pid = readPid("host");
      const env = { ...process.env, ...(pid ? readHostLaunch(pid) : {}) };
      await stopDaemonAndWait("host", 30_000, pid ?? undefined);
      if (action === "restart") await ensureHostRunning(env);
    } else if (action !== "snapshot" && action !== "account-refresh") throw new Error("Unknown desktop action");
    process.stdout.write(`${JSON.stringify(await desktopSnapshot(version))}\n`);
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
  const { shippedApp } = await import("@linkshell/host");
  const app = shippedApp();
  if (!app) throw new Error("LinkShell.app is missing; reinstall linkshell-cli with optional dependencies enabled");
  // Pass the exact Node and CLI pair: Finder's PATH need not contain the user's package manager.
  await promisify(execFile)("/usr/bin/open", ["-n", "-a", app, "--args", "--dashboard", "--cli-node", process.execPath, ...process.execArgv.flatMap((arg) => ["--cli-arg", arg]), "--cli-script", realpathSync(process.argv[1]!), "--cli-path", process.env.PATH ?? "", "--home", linkshellDir()]);
}
