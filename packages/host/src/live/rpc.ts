import { RpcError, type MethodParams, type MethodResult } from "@linkshell/wire";
import type { LiveSessionManager } from "./session.js";

/**
 * `live.*` RPC handler table mounted on `HostRpcServer` (mirroring `rpc/mcp.ts`). `load` makes the manager on
 * first use, so Dive's modules stay out of a host nobody asks for Dive on.
 */
export function liveHandlers(load: () => Promise<LiveSessionManager | undefined>) {
  const requireLive = async (): Promise<LiveSessionManager> => {
    const live = await load();
    if (!live) throw RpcError.app("not_supported", "这台电脑暂不支持 LinkShell Dive");
    return live;
  };
  return {
    "live.capabilities": async (_params: MethodParams<"live.capabilities">): Promise<MethodResult<"live.capabilities">> =>
      (await requireLive()).capabilities(),
    "live.profiles.get": async (_params: MethodParams<"live.profiles.get">): Promise<MethodResult<"live.profiles.get">> =>
      (await requireLive()).settings.listViews(),
    "live.profiles.set": async (params: MethodParams<"live.profiles.set">): Promise<MethodResult<"live.profiles.set">> => {
      (await requireLive()).settings.saveConfig(params.profiles, params.defaultProfileId);
      return { ok: true };
    },
    "live.secret.set": async (params: MethodParams<"live.secret.set">): Promise<MethodResult<"live.secret.set">> => {
      const res = await (await requireLive()).settings.setSecret(params.profileId, params.apiKey);
      return { ok: true, ...res };
    },
    "live.start": async (params: MethodParams<"live.start">, context?: unknown): Promise<MethodResult<"live.start">> =>
      (await requireLive()).start(params, context),
    "live.stop": async (params: MethodParams<"live.stop">): Promise<MethodResult<"live.stop">> => {
      await (await requireLive()).stop(params.liveId);
      return { ok: true };
    },
    "live.mode": async (params: MethodParams<"live.mode">): Promise<MethodResult<"live.mode">> => ({
      ok: true,
      ...(await requireLive()).setMode(params.liveId, params.mode),
    }),
    "live.steer": async (params: MethodParams<"live.steer">): Promise<MethodResult<"live.steer">> => {
      (await requireLive()).steer(params.liveId, params.text);
      return { ok: true };
    },
    "live.bargeIn": async (params: MethodParams<"live.bargeIn">): Promise<MethodResult<"live.bargeIn">> => ({
      ok: true,
      ...(await requireLive()).bargeIn(params.liveId, params.reason),
    }),
    "live.speechEnd": async (params: MethodParams<"live.speechEnd">): Promise<MethodResult<"live.speechEnd">> => {
      (await requireLive()).speechEnd(params.liveId);
      return { ok: true };
    },
    "live.confirm": async (params: MethodParams<"live.confirm">): Promise<MethodResult<"live.confirm">> => {
      (await requireLive()).confirm(params.liveId, params.actionId, params.allow, params.rememberForSession);
      return { ok: true };
    },
    "live.audio": async (params: MethodParams<"live.audio">): Promise<MethodResult<"live.audio">> => {
      (await requireLive()).ingestRpcAudio(params.liveId, params.pcm16Base64, params.sampleRate, params.speechEnd);
      return { ok: true };
    },
    "live.memory.get": async (_params: MethodParams<"live.memory.get">): Promise<MethodResult<"live.memory.get">> =>
      (await requireLive()).getMemory(),
    "live.memory.scan": async (params: MethodParams<"live.memory.scan">): Promise<MethodResult<"live.memory.scan">> =>
      (await requireLive()).scanMemory(params),
    "live.memory.set": async (params: MethodParams<"live.memory.set">): Promise<MethodResult<"live.memory.set">> =>
      (await requireLive()).setMemory(params),
  };
}
