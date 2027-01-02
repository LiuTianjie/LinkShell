import { runMacMicCommand } from "@linkshell/host/core";
import { stdoutStyle } from "../utils/format.js";

export type MicAction = "status" | "install" | "uninstall";

export async function runMicCommand(action: MicAction, options: { json?: boolean } = {}): Promise<void> {
  const result = await runMacMicCommand(action);
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.error) process.exitCode = 1;
    return;
  }

  const style = stdoutStyle();
  const ok = action === "uninstall" ? result.installed !== true && !result.error : result.installed === true && !result.error;
  if (result.error) {
    process.stderr.write(`  ${style.red("✗")} ${String(result.error)}\n`);
    process.exitCode = 1;
    return;
  }

  if (action === "install") {
    process.stdout.write(`  ${style.green("✓")} LinkShell Microphone virtual driver installed and loaded.\n`);
    return;
  }
  if (action === "uninstall") {
    process.stdout.write(`  ${style.green("✓")} LinkShell Microphone virtual driver removed.\n`);
    return;
  }

  const loaded = result.installed === true;
  const deviceName = typeof result.deviceName === "string" ? result.deviceName : "LinkShell Microphone";
  const clients = typeof result.inputClients === "number" ? result.inputClients : 0;
  process.stdout.write(
    `  ${ok ? style.green("✓") : style.yellow("!")} Virtual Microphone   ${
      loaded ? `ready (${deviceName}, active clients: ${clients})` : "not installed — run: linkshell mic install"
    }\n`,
  );
}
