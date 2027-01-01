import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** A late Sparkle callback can report a lost install handler after the swap. The
 * outgoing sidecar must not claim the new desktop's marker or restart the old Host. */
export function macUpdateInstalled(bundle: string, target: string | undefined): boolean {
  if (!target) return false;
  try {
    return JSON.parse(readFileSync(join(bundle, "Contents/Resources/standalone.json"), "utf8")).version === target;
  } catch { return false; }
}

/** Arm before any same-bundle screen process can disappear. No Electron or Host
 * resources may be needed by the watcher once Sparkle exchanges the bundle. */
export async function watchMacUpdate(helper: string, home: string, failure: string): Promise<() => void> {
  const child = spawn(helper, ["--watch-update", String(process.pid), "--home", home], {
    stdio: ["ignore", "pipe", "ignore"], detached: true,
  });
  const lines = createInterface({ input: child.stdout });
  const cancel = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 5_000);
  child.on("error", () => abort.abort());
  lines.once("close", () => abort.abort());
  try {
    const [line] = await once(lines, "line", { signal: abort.signal });
    if (JSON.parse(line)?.ready !== true) throw new Error(failure);
    child.unref();
    return cancel;
  } catch {
    cancel();
    throw new Error(failure);
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.stdout.destroy();
  }
}
