import { existsSync } from "node:fs";
import { isNamedPipe } from "./local-transport.js";
import { connectHost } from "./rpc/client.js";

// Kept apart from host.ts so a CLI command can ask whether a host runs without loading one.

/** Another live host owns this home. Not a failure of this process: supervisors should not retry it. */
export class HostAlreadyRunningError extends Error {
  readonly code = "host_already_running";
}

/** True when another host already answers on the socket. */
export async function isHostRunning(socketPath: string): Promise<boolean> {
  if (!isNamedPipe(socketPath) && !existsSync(socketPath)) return false;
  try {
    const client = await connectHost(socketPath, { timeoutMs: 2_000 });
    client.close();
    return true;
  } catch {
    return false;
  }
}
