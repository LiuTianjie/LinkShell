import { createRequire } from "node:module";
import { loadAuth } from "../auth.js";
import { refreshMembership } from "../pro-membership.js";
import { isHostStarting, linkshellDir, readPid } from "../utils/daemon.js";
import { executeCleanTakeover, type CleanTakeoverDeps } from "../utils/takeover.js";
import { prepareDesktopUpdate, recoverDesktopUpdate, stopDesktopUpdateHost } from "./desktop-update.js";
import { probeGatewayHealthz } from "./gateway.js";
import {
  configureLanGateway,
  followAccountGateway,
  joinGatewayAfterLogin,
  normalizeHostMode,
  readHostConfig,
  refreshGateway,
  resolveHostMode,
  restartHost,
  setHostMode,
  startHost,
  stopHost,
  withRunningHost,
  writeHostConfig,
} from "./host.js";
import { runLogin } from "./login.js";
import { runLogout } from "./logout.js";
import { applyAccessPassword } from "./password.js";
import {
  loginWithOAuth,
  loginWithPassword,
  OAUTH_PROVIDERS,
  openInBrowser,
  type OAuthProvider,
} from "./sign-in.js";

export type DesktopSidecarActionResult =
  | { kind: "snapshot" }
  | { kind: "json"; payload: unknown };

export interface DesktopActionHooks {
  onAuthorize?: (provider: OAuthProvider, url: string) => void;
  stderr?: (line: string) => void;
  takeoverDeps?: CleanTakeoverDeps;
  /** The login shell's environment, being read by the sidecar since it started; absent when this launch does not start the host. */
  loginShellEnv?: Promise<NodeJS.ProcessEnv | undefined>;
}

/**
 * The gateway the window chose: `off`, or the address of one's own (ws, wss, http or https; the
 * host speaks WebSocket to either). The official one is `connect-gateway`.
 */
export function gatewayChoice(raw: unknown): string {
  if (raw === "off") return "off";
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) throw new Error("请输入网关地址");
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error("网关地址格式不正确，例如 wss://gateway.example.com"); }
  if (!["ws:", "wss:", "http:", "https:"].includes(url.protocol) || !url.hostname) {
    throw new Error("网关地址需要以 wss://、ws://、https:// 或 http:// 开头");
  }
  if (url.username || url.password) throw new Error("网关地址里不能带用户名或密码");
  return url.toString().replace(/\/+$/, "");
}

/** Stops the LAN gateway when another choice replaces it. */
function leaveLanMode(home: string): void {
  if (readHostConfig(home).lanPort !== undefined) configureLanGateway(home, "off");
}

/** Starts this computer's own gateway on the local network, and says so when its port is taken. */
async function enterLanMode(home: string): Promise<void> {
  const port = readHostConfig(home).lanPort ?? 8787;
  configureLanGateway(home, port);
  const deadline = Date.now() + 5_000;
  while (!(await probeGatewayHealthz(port, undefined, 500))?.ok) {
    if (Date.now() > deadline) {
      leaveLanMode(home);
      writeHostConfig(home, { ...readHostConfig(home), gateway: "off" });
      throw new Error(`局域网网关没有启动：端口 ${port} 可能已被占用。`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function stopHostAndSweepOrphans(
  home: string,
  version: string,
  stderr: (line: string) => void,
  takeoverDeps?: CleanTakeoverDeps,
): Promise<void> {
  await stopHost();
  if (readPid("host") || await withRunningHost(async () => true)) {
    throw new Error("本机服务尚未停止");
  }
  const { hostPaths, inspectProcessInventory, reapOrphans } = await import("@linkshell/host/core");
  const inventory = takeoverDeps?.inspectInventory
    ? await takeoverDeps.inspectInventory(home).catch(() => undefined)
    : await inspectProcessInventory({ home }).catch(() => undefined);
  const hasKillableHelpers = Boolean(
    inventory?.processes.some((proc) => !proc.protectedSelfOrAncestor && proc.kind !== "windows-app"),
  );
  if (hasKillableHelpers) {
    await executeCleanTakeover(
      {
        home,
        expectedVersion: version,
        reason: "manual",
        skipStart: true,
        log: stderr,
      },
      takeoverDeps,
    );
  } else {
    const reap = takeoverDeps?.reapHostOrphans ?? reapOrphans;
    await reap(hostPaths(home).runDir, stderr);
  }
}

/**
 * Single source of truth for desktop management actions — invoked both in-process by the warm
 * Workspace Sidecar and by the thin `linkshell desktop` CLI dispatcher.
 *
 * All start/stop/restart actions delegate to OS-service-aware `startHost`/`stopHost`/`restartHost`
 * and respect `hostMode: "app" | "service"`.
 */
export async function runDesktopSidecarAction(
  version: string,
  name: string,
  input: Record<string, unknown> = {},
  hooks: DesktopActionHooks = {},
): Promise<DesktopSidecarActionResult> {
  const home = linkshellDir();
  const stderr = hooks.stderr ?? ((line: string) => { process.stderr.write(`${line}\n`); });

  switch (name) {
    case "startup": {
      try { await recoverDesktopUpdate(version); }
      catch (error) { throw new Error(`服务恢复需要处理：${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
      // Only an unset mode is written here; asking the service manager for a mode already chosen is wasted.
      if (!normalizeHostMode(readHostConfig(home).hostMode)) await resolveHostMode(home, { persistInferred: true }).catch(() => undefined);
      const running = await withRunningHost(async (client) => {
        await client.call("machine.info", {}, 5_000);
        return true;
      }).catch(() => false);
      const pid = readPid("host");
      if (!running && !pid && !isHostStarting(home)) {
        try { await startHost(undefined, { loginShellEnv: hooks.loginShellEnv }); }
        catch (error) { throw new Error(`后台服务启动失败：${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
      }
      return { kind: "snapshot" };
    }
    case "start":
      await startHost();
      return { kind: "snapshot" };
    case "stop":
      await stopHost();
      return { kind: "snapshot" };
    case "restart":
      await restartHost();
      return { kind: "snapshot" };
    case "quit-host": {
      // Honor explicit `hostMode`:
      // - "service": OS supervisor owns the 24/7 Host; quitting the desktop window keeps Host running.
      // - "app": Desktop app owns Host; quitting stops Host and reaps orphans.
      const modeStatus = await resolveHostMode(home);
      if (modeStatus.hostMode === "service") {
        return { kind: "json", payload: { status: "running", hostMode: "service", keptRunning: true } };
      }
      await stopHostAndSweepOrphans(home, version, stderr, hooks.takeoverDeps);
      return { kind: "json", payload: { status: "stopped", hostMode: "app" } };
    }
    case "quit-all": {
      // Explicit tray/menu action ("停止后台服务并退出"): stops Host even in `service` mode via OS supervisor.
      const modeStatus = await resolveHostMode(home);
      await stopHostAndSweepOrphans(home, version, stderr, hooks.takeoverDeps);
      return { kind: "json", payload: { status: "stopped", hostMode: modeStatus.hostMode } };
    }
    case "install-service": {
      const gateway = typeof input.gateway === "string" ? input.gateway : undefined;
      await setHostMode("service", { home, gateway });
      return { kind: "snapshot" };
    }
    case "uninstall-service": {
      await setHostMode("app", { home, ensureRunning: input.ensureRunning !== false });
      return { kind: "snapshot" };
    }
    case "set-host-mode": {
      const mode = normalizeHostMode(input.mode);
      if (!mode) throw new Error("无效的服务运行模式（仅支持 app 或 service）");
      await setHostMode(mode, { home, ensureRunning: input.ensureRunning !== false });
      return { kind: "snapshot" };
    }
    case "takeover": {
      const report = await executeCleanTakeover({
        home,
        expectedVersion: version,
        reason: "manual",
      });
      return { kind: "json", payload: report };
    }
    case "recover-update":
      await recoverDesktopUpdate(version);
      return { kind: "snapshot" };
    case "prepare-update":
      await prepareDesktopUpdate({
        targetVersion: typeof input.targetVersion === "string" ? input.targetVersion : undefined,
        force: input.force === true,
      });
      return { kind: "snapshot" };
    case "stop-update-host":
      await stopDesktopUpdateHost();
      return { kind: "snapshot" };
    case "account-refresh":
      await followAccountGateway((await refreshMembership()).plan);
      return { kind: "snapshot" };
    case "login": {
      const result = await runLogin();
      if (!result) throw new Error("登录未完成或已超时，请重试。");
      await joinGatewayAfterLogin(result.plan);
      return { kind: "snapshot" };
    }
    case "login-password": {
      const email = input.email;
      const password = input.password;
      if (typeof email !== "string" || typeof password !== "string" || !email.trim() || !password) {
        throw new Error("请输入邮箱和密码。");
      }
      const result = await loginWithPassword({ email, password });
      await joinGatewayAfterLogin(result.plan);
      return { kind: "snapshot" };
    }
    case "login-oauth": {
      const provider = input.provider as OAuthProvider;
      if (!OAUTH_PROVIDERS.includes(provider)) throw new Error("不支持的登录方式");
      const result = await loginWithOAuth({
        provider,
        open: (url) => {
          hooks.onAuthorize?.(provider, url);
          openInBrowser(url);
        },
      });
      await joinGatewayAfterLogin(result.plan);
      return { kind: "snapshot" };
    }
    case "logout":
      await runLogout();
      return { kind: "snapshot" };
    case "connect-gateway": {
      if (!loadAuth()?.userId) throw new Error("请先登录账号。");
      if (process.env.LINKSHELL_GATEWAY) throw new Error("网关由启动环境指定，请移除 LINKSHELL_GATEWAY 后重新打开 App。");
      leaveLanMode(home);
      const config = readHostConfig(home);
      delete config.gateway;
      writeHostConfig(home, config);
      await startHost();
      await refreshGateway(15_000);
      return { kind: "snapshot" };
    }
    case "set-gateway": {
      if (process.env.LINKSHELL_GATEWAY) throw new Error("网关由启动环境指定，请移除 LINKSHELL_GATEWAY 后重新打开 App。");
      if (input.gateway === "lan") {
        await enterLanMode(home);
      } else {
        const gateway = gatewayChoice(input.gateway);
        leaveLanMode(home);
        writeHostConfig(home, { ...readHostConfig(home), gateway });
      }
      await startHost();
      await refreshGateway(15_000);
      return { kind: "snapshot" };
    }
    case "set-password": {
      const password = input.password;
      if (typeof password !== "string" || password.length < 4 || password.length > 128) {
        throw new Error("密码需要 4 到 128 位");
      }
      await applyAccessPassword(password);
      return { kind: "snapshot" };
    }
    case "remove-password":
      await applyAccessPassword(undefined);
      return { kind: "snapshot" };
    case "pair":
    case "pair-qr": {
      const result = await withRunningHost(async (client) => {
        const gateway = await client.call("gateway.status", {});
        if (gateway.status !== "online") {
          throw new Error("请先开启一种连接方式。局域网直连和自建网关无需登录；官方网关需要 iTool 会员账号。");
        }
        return client.call("pairing.start", {}, 20_000);
      });
      if (!result) throw new Error("请先启动本机服务");
      if (name === "pair-qr") {
        // Reuse the encoder already shipped for terminal pairing; the desktop draws the matrix.
        const require = createRequire(import.meta.url);
        const QRCode = require("qrcode-terminal/vendor/QRCode") as new (
          type: number,
          level: number,
        ) => { addData(text: string): void; make(): void; modules: boolean[][] };
        const qr = new QRCode(-1, 0); // M error correction, matching the Mac pairing card.
        qr.addData(result.link);
        qr.make();
        return { kind: "json", payload: { ...result, qr: qr.modules } };
      }
      return { kind: "json", payload: result };
    }
    case "usage": {
      const days = Number(input.days);
      const agent = typeof input.agent === "string" ? input.agent : "all";
      if (![1, 7, 30].includes(days) || !/^[A-Za-z0-9_.-]{1,128}$/.test(agent)) {
        throw new Error("无效的用量筛选条件");
      }
      const result = await withRunningHost((client) =>
        client.call("usage.summary", { days: days as 1 | 7 | 30, agent }, 120_000),
      );
      if (!result) throw new Error("请先启动本机服务");
      return { kind: "json", payload: result };
    }
    default:
      throw new Error("Unknown desktop action");
  }
}
