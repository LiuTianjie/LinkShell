import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Whether `gateway` is the one LAN mode set up: this computer's own, on `port`. */
export function isLanGateway(gateway: string | undefined, port: number | undefined): gateway is string {
  return port !== undefined && Boolean(gateway?.startsWith("ws://") && gateway.endsWith(`:${port}`));
}

/** LAN mode as `home`'s `config.json` records it, for the desktop's snapshots. Read-only. */
export function lanEntry(home: string): { port: number; url: string } | undefined {
  try {
    const { gateway, lanPort } = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { gateway?: string; lanPort?: number };
    return isLanGateway(gateway, lanPort) ? { port: lanPort!, url: gateway } : undefined;
  } catch {
    return undefined;
  }
}
