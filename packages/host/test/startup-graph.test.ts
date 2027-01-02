import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// What a host serving sessions must not load: the screen, Fusion, the direct channel (werift and its x509/asn1
// stack), Dive, the MCP SDK (and ajv with it), the terminal picture decoder and the Windows/Linux screen code.
// They load when a client first uses them (rpc/server.ts); a static import of any of them undoes that.
const HEAVY = [
  /\/node_modules\/werift\//,
  /\/node_modules\/@modelcontextprotocol\//,
  /\/node_modules\/ajv\//,
  /\/node_modules\/@peculiar\//,
  /\/node_modules\/asn1js\//,
  /\/node_modules\/pngjs\//,
  /\/host\/src\/screen(?:-viewer|-session|-pacer|-unlock|-h264|-metrics|-loading)?\.ts$/,
  /\/host\/src\/screen-viewer\//,
  /\/host\/src\/fusion(?:\.ts$|\/)/,
  /\/host\/src\/direct\.ts$/,
  /\/host\/src\/live\/(?!rpc\.ts$)/,
  /\/host\/src\/(?:windows|linux)-[a-z-]+\.ts$/,
];

const tsxLoader = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));
const src = (file: string) => new URL(`../src/${file}`, import.meta.url).href;

/** Every module URL a fresh process resolves while running `body` (an ES module script). */
function loadedBy(body: string, env: NodeJS.ProcessEnv = {}): Promise<string[]> {
  const script = `
    const { registerHooks } = await import("node:module");
    const loaded = new Set();
    registerHooks({ resolve(specifier, context, next) { const found = next(specifier, context); loaded.add(found.url); return found; } });
    ${body}
    process.stdout.write(JSON.stringify([...loaded]) + "\\n");
    process.exit(0);
  `;
  const child = spawn(process.execPath, ["--no-warnings", "--import", tsxLoader, "--input-type=module", "-e", script], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    let out = "";
    child.stdout!.on("data", (chunk) => (out += chunk));
    child.once("exit", (code) => {
      try {
        if (code !== 0) throw new Error(`exited ${code}`);
        resolve(JSON.parse(out.trim().split("\n").pop()!) as string[]);
      } catch (error) {
        reject(error);
      }
    });
  });
}

const heavyIn = (urls: string[]) => urls.filter((url) => HEAVY.some((pattern) => pattern.test(url)));

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

// registerHooks is Node 22.15+; the host supports 22.13.
const hooks = await import("node:module").then((mod) => "registerHooks" in mod);

describe.skipIf(!hooks || process.platform === "win32")("startup module graph", () => {
  it("a host that starts and serves machine.info and sessions loads none of the on-demand features", async () => {
    const home = mkdtempSync(join("/tmp", "lssg-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const loaded = await loadedBy(
      `
      const { startHost } = await import(${JSON.stringify(src("host.ts"))});
      const { connectHost } = await import(${JSON.stringify(src("rpc/client.ts"))});
      const host = await startHost({ home: ${JSON.stringify(home)}, version: "test", env: {}, drivers: () => [], discoveryIntervalMs: 0, startupMaintenanceDelayMs: 60_000, mdns: false, log: () => {} });
      const client = await connectHost(host.paths.hostSocket);
      await client.call("machine.info", {});
      await client.call("sessions.list", {});
      await client.call("fusion.stop", {});
      client.close();
      await host.stop();
      `,
      { LINKSHELL_HOME: home, LINKSHELL_MDNS: "off" },
    );
    expect(loaded.some((url) => url.endsWith("/host/src/rpc/server.ts"))).toBe(true);
    expect(heavyIn(loaded)).toEqual([]);
  }, 60_000);

  it("the CLI's light entry loads no host", async () => {
    const loaded = await loadedBy(`await import(${JSON.stringify(src("core.ts"))});`);
    expect(loaded.some((url) => url.endsWith("/host/src/core.ts"))).toBe(true);
    expect(heavyIn(loaded)).toEqual([]);
    expect(loaded.filter((url) => /\/host\/src\/(?:host|hub|store|gateway|terminals)\.ts$|\/host\/src\/(?:drivers|rpc\/server)/.test(url))).toEqual([]);
  }, 30_000);
});
