import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { acquireInstanceLock, instanceLockHeld } from "../src/instance-lock.js";
import { HostAlreadyRunningError, startHost, type RunningHost } from "../src/host.js";
import { connectHost } from "../src/rpc/client.js";

const moduleUrl = new URL("../src/instance-lock.ts", import.meta.url).href;
const tsxLoader = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));

// A separate process that takes the lock, reports, then (optionally) spawns a long-lived child and idles.
function holder(home: string, spawnChild: boolean): Promise<{ proc: ChildProcess; acquired: boolean; childPid?: number }> {
  const script = `
    const { acquireInstanceLock } = await import(${JSON.stringify(moduleUrl)});
    const { spawn } = await import("node:child_process");
    const lock = await acquireInstanceLock(${JSON.stringify(home)}, ${JSON.stringify(home)});
    let childPid;
    if (lock && ${spawnChild}) { const c = spawn("sleep", ["60"], { detached: true, stdio: "ignore" }); c.unref(); childPid = c.pid; }
    process.stdout.write(JSON.stringify({ acquired: Boolean(lock), childPid }) + "\\n");
    setInterval(() => {}, 1000);
  `;
  const proc = spawn(process.execPath, ["--import", tsxLoader, "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    let out = "";
    proc.stdout!.on("data", (chunk) => {
      out += chunk;
      const line = out.split("\n")[0];
      if (out.includes("\n")) resolve({ proc, ...(JSON.parse(line!) as { acquired: boolean; childPid?: number }) });
    });
    proc.once("exit", (code) => reject(new Error(`holder exited ${code}`)));
  });
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function tempHome(): string {
  const dir = mkdtempSync(join(process.platform === "win32" ? process.env.TEMP ?? "." : "/tmp", "lsil-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe.skipIf(process.platform === "win32")("instance lock", () => {
  it("admits exactly one holder among concurrent processes", async () => {
    const home = tempHome();
    const holders = await Promise.all(Array.from({ length: 8 }, () => holder(home, false)));
    for (const h of holders) cleanup.push(() => h.proc.kill("SIGKILL"));
    expect(holders.filter((h) => h.acquired)).toHaveLength(1);
  }, 30_000);

  it("is released the moment the holder is SIGKILLed, even while its children live on", async () => {
    const home = tempHome();
    const first = await holder(home, true);
    expect(first.acquired).toBe(true);
    expect(first.childPid).toBeGreaterThan(0);
    cleanup.push(() => { try { process.kill(first.childPid!, "SIGKILL"); } catch {} });
    expect(await acquireInstanceLock(home, home)).toBeUndefined();
    const exited = new Promise((resolve) => first.proc.once("exit", resolve));
    first.proc.kill("SIGKILL");
    await exited;
    // The orphaned child must not have inherited the lock.
    expect(() => process.kill(first.childPid!, 0)).not.toThrow();
    const lock = await acquireInstanceLock(home, home);
    expect(lock).toBeDefined();
    lock!.release();
  }, 30_000);

  it("can be taken again in-process after release", async () => {
    const home = tempHome();
    const a = await acquireInstanceLock(home, home);
    expect(a).toBeDefined();
    a!.release();
    const b = await acquireInstanceLock(home, home);
    expect(b).toBeDefined();
    b!.release();
  });

  it("keys Linux and Windows locks by home, so two homes don't exclude each other", async () => {
    const one = await acquireInstanceLock(tempHome(), tempHome());
    const two = await acquireInstanceLock(tempHome(), tempHome());
    expect(one).toBeDefined();
    expect(two).toBeDefined();
    one!.release();
    two!.release();
  });

  it("refuses a second host on the same home, and the running host rebinds host.sock when someone deletes it", async () => {
    const home = tempHome();
    const options = { home, version: "0.0.0-test", drivers: () => [], iceServers: false as const, mdns: false, startupMaintenanceDelayMs: 60_000, instanceLockWaitMs: 300 };
    let host: RunningHost | undefined;
    try {
      host = await startHost(options);
      await expect(startHost(options)).rejects.toBeInstanceOf(HostAlreadyRunningError);
      // What an older CLI's sweep did to live hosts.
      rmSync(host.paths.hostSocket, { force: true });
      const deadline = Date.now() + 8_000;
      while (!existsSync(host.paths.hostSocket) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      const client = await connectHost(host.paths.hostSocket);
      try {
        expect((await client.call("machine.info", {})).hostVersion).toBe("0.0.0-test");
      } finally {
        client.close();
      }
    } finally {
      await host?.stop();
    }
    // A clean stop frees the home for the next host.
    const next = await startHost(options);
    await next.stop();
  }, 30_000);

  it("reports no host for a home that never ran one, without creating anything", async () => {
    const home = tempHome();
    const runDir = join(home, "run");
    await expect(instanceLockHeld(home, runDir)).resolves.toBe(false);
    expect(existsSync(runDir)).toBe(false);
  });
});
