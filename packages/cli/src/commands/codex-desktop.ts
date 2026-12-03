import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Launch the native client on its own supported shared daemon instead of a private stdio writer. */
export async function openSharedCodexDesktop(): Promise<void> {
  if (process.platform !== "darwin") throw new Error("这个启动方式目前只适用于 macOS");
  const candidates = ["/Applications", join(homedir(), "Applications")].flatMap(root => ["ChatGPT.app", "Codex.app"].map(name => join(root, name)));
  const app = candidates.find(path => existsSync(join(path, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex")));
  if (!app) throw new Error("未找到支持共享服务的 Codex 桌面版");
  // LaunchServices doesn't apply environment changes to an already running process. Never quit another user's turn.
  const { stdout: running } = await run("/usr/bin/lsappinfo", ["find", `bundlepath=${app}`]);
  if (running.includes("ASN:")) throw new Error("请先完成当前工作并退出 Codex 桌面版，再运行此命令。不会停止现有回合。");
  const bin = join(app, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
  if (process.env.CODEX_CLI_PATH || process.env.CODEX_APP_SERVER_FORCE_CLI === "1") throw new Error("Codex 当前强制使用独立 CLI；请先取消覆盖再启动共享模式。");
  await run(bin, ["app-server", "daemon", "start"], { timeout: 30_000 });
  const { stdout } = await run(bin, ["app-server", "daemon", "version"], { timeout: 5000 });
  const { appServerVersion } = JSON.parse(stdout) as { appServerVersion?: string };
  if (!appServerVersion) throw new Error("Codex 共享服务未就绪");
  await run("/usr/bin/open", ["--env", "CODEX_APP_SERVER_USE_LOCAL_DAEMON=1", "-a", app]);
  console.log(`已请求 Codex 桌面版通过本地共享服务 ${appServerVersion} 打开。`);
}
