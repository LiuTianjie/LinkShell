import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GatewayStatus } from "@linkshell/wire";
import { clearAuth, loadAuth } from "../auth.js";
import { GatewayAccountLeaveError, leaveGatewayAccount } from "../gateway-account.js";
import { linkshellDir } from "../utils/daemon.js";
import { stderrStyle } from "../utils/format.js";
import { OFFICIAL_GATEWAY, refreshGateway, sameGateway, withRunningHost } from "./host.js";

function pendingAccountLeavePath(home: string): string {
  return join(home, "pending-account-leave.json");
}

function writePendingAccountLeave(home: string, userId?: string): void {
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const target = pendingAccountLeavePath(home);
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ requestedAt: Date.now(), ...(userId ? { userId } : {}) })}\n`, { mode: 0o600 });
    if (process.platform !== "win32") {
      try { chmodSync(temporary, 0o600); } catch {}
    }
    renameSync(temporary, target);
    if (process.platform !== "win32") {
      try { chmodSync(target, 0o600); } catch {}
    }
  } catch {
    // Non-fatal: local credentials are still cleared below.
  }
}

function clearPendingAccountLeave(home: string): void {
  try { rmSync(pendingAccountLeavePath(home), { force: true }); } catch {}
}

export async function runLogout(): Promise<void> {
  const auth = loadAuth();
  if (!auth || !auth.accessToken) {
    process.stderr.write("\n  Not currently logged in.\n\n");
    return;
  }

  const home = linkshellDir();
  let before: GatewayStatus | undefined;
  let unbound = false;
  let disconnected: boolean;
  let replacedWithoutRevoking = false;
  let after: Awaited<ReturnType<typeof refreshGateway>>;

  // Reuse a single local Host connection for gateway.status + gateway.account.leave so offline
  // logout never pays multiple socket dial timeouts or exceeds the desktop UI timeout.
  const hostResult = await withRunningHost(async (client) => {
    let status: GatewayStatus;
    try {
      status = await client.call("gateway.status", {}, 2_500);
    } catch {
      return undefined;
    }
    // Persist the durable logout intent and clear local tokens BEFORE invoking gateway.account.leave,
    // matching the safety invariant that an offline/interrupted logout can never revive the account.
    writePendingAccountLeave(home, auth.userId);
    clearAuth();
    if (loadAuth()?.accessToken) {
      throw new Error("Could not remove the local account credentials; logout did not finish.");
    }
    if (status.status !== "off" && !status.account && !sameGateway(status.url, OFFICIAL_GATEWAY)) {
      return { status, unbound: true };
    }
    if (status.status !== "off" && (status.account || sameGateway(status.url, OFFICIAL_GATEWAY))) {
      try {
        await client.call("gateway.account.leave", {}, 4_500);
        return { status, unbound: true };
      } catch {
        return { status, unbound: false };
      }
    }
    return { status, unbound: false };
  }, { timeoutMs: 2_000 });

  if (hostResult) {
    before = hostResult.status;
    unbound = hostResult.unbound;
  } else {
    writePendingAccountLeave(home, auth.userId);
    clearAuth();
    if (loadAuth()?.accessToken) {
      throw new Error("Could not remove the local account credentials; logout did not finish.");
    }
  }

  try {
    if (!unbound && (!before || before.status === "off" || sameGateway(before.url, OFFICIAL_GATEWAY))) {
      try {
        await leaveGatewayAccount({ home, url: OFFICIAL_GATEWAY, token: auth.accessToken, name: before?.machine?.name, machineId: before?.machine?.id });
        unbound = true;
      } catch (error) {
        // Local credentials are already gone. Never claim an offline/old gateway acknowledged it.
        replacedWithoutRevoking = error instanceof GatewayAccountLeaveError && error.replaced;
      }
    }
    if (unbound) {
      clearPendingAccountLeave(home);
    }
    // Also disconnect an explicitly configured official gateway if revocation could not reach it.
    if (!before) {
      disconnected = true;
    } else {
      try {
        // If takeover succeeded but the gateway was too old to revoke, refreshing an
        // older Host would reconnect it with that old binding. Leave its socket replaced.
        after = replacedWithoutRevoking
          ? await withRunningHost((client) => client.call("gateway.status", {}, 2_500), { timeoutMs: 2_000 })
          : await refreshGateway(0);
        disconnected = !after || after.status === "off" || after.status === "offline" || !sameGateway(after.url, OFFICIAL_GATEWAY);
      } catch {
        disconnected = false;
      }
    }
  } finally {
    if (unbound) clearPendingAccountLeave(home);
  }
  const style = stderrStyle();
  process.stderr.write(`\n  ${style.green("✓")} Logged out locally${auth.email ? ` (${auth.email})` : ""}.\n`);
  if (!unbound) process.stderr.write("  The gateway could not confirm removing this computer's account binding. When it is reachable, remove this offline computer from your account's device list.\n");
  if (!disconnected) process.stderr.write("  The running Host could not confirm disconnecting. Stop the Host to end its existing remote connections; it will stay signed out when restarted.\n");
  if (before && before.status !== "off" && after?.status === "off") {
    process.stderr.write("  This computer is off the official gateway; the host and its sessions keep running.\n");
  }
  process.stderr.write("\n");
}
