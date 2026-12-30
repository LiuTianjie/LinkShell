import type { GatewayStatus } from "@linkshell/wire";
import { setTimeout as delay } from "node:timers/promises";
import { getValidToken, loadAuth } from "../auth.js";

// A recovery expectation, never a backup of reusable credentials.
export interface UpdateAccount { userId: string; gatewayOnline: boolean }

export async function captureUpdateAccount(home: string, gateway: GatewayStatus): Promise<UpdateAccount | undefined> {
  const auth = loadAuth(home);
  const onlineId = gateway.status === "online" ? gateway.account?.userId : undefined;
  if (onlineId) {
    // A live socket can outlast its disk credentials. Don't cut the user's last route
    // until the replacement Host can read the same session, including any rotation.
    const token = auth?.userId === onlineId ? await getValidToken({ expectedHome: home }) : null;
    const saved = loadAuth(home);
    if (!token || saved?.userId !== onlineId || saved.accessToken !== token || !(saved.expiresAt > Date.now())) {
      throw new Error("更新已暂停：无法确认当前在线账号的本地登录凭据，未停止原 Host");
    }
  } else if (auth?.userId && auth.expiresAt - Date.now() < 120_000) {
    // Even if the gateway is momentarily reconnecting during an update, finish any expiring
    // token rotation BEFORE stopping Host / Sidecar so no refresh is cut off mid-flight.
    await getValidToken({ expectedHome: home }).catch(() => null);
  }
  const latest = loadAuth(home);
  return latest?.userId ? { userId: latest.userId, gatewayOnline: Boolean(onlineId) } : undefined;
}

export async function verifyUpdateAccount(
  home: string, expected: UpdateAccount | undefined, gateway: GatewayStatus,
  readGateway: () => Promise<GatewayStatus | undefined>,
): Promise<void> {
  if (!expected) return; // Older markers did not record an account; don't invent one.
  let status: GatewayStatus | undefined = gateway;
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (loadAuth(home)?.userId !== expected.userId) throw new Error("更新后未保留原账号的登录状态；已保留恢复记录");
    if (!expected.gatewayOnline || (status?.status === "online" && status.account?.userId === expected.userId)) return;
    if (status?.status === "off" || status?.status === "online" || Date.now() >= deadline) {
      throw new Error("更新后尚未以原账号连回网关；已保留恢复记录，不会将本机 Host 启动视为远程恢复成功");
    }
    await delay(250);
    status = await readGateway();
  }
}
