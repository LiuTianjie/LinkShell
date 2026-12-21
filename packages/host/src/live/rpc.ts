import { RpcError, type MethodParams, type MethodResult } from "@linkshell/wire";
import type { LiveSessionManager } from "./session.js";

/** `live.*` RPC handler table mounted on `HostRpcServer` (mirroring `rpc/mcp.ts`). */
export function liveHandlers(live: LiveSessionManager | undefined) {
  const requireLive = (): LiveSessionManager => {
    if (!live) throw RpcError.app("not_supported", "这台电脑暂不支持 LinkShell Dive");
    return live;
  };
  return {
    "live.capabilities": async (_params: MethodParams<"live.capabilities">): Promise<MethodResult<"live.capabilities">> =>
      requireLive().capabilities(),
    "live.profiles.get": async (_params: MethodParams<"live.profiles.get">): Promise<MethodResult<"live.profiles.get">> =>
      requireLive().settings.listViews(),
    "live.profiles.set": async (params: MethodParams<"live.profiles.set">): Promise<MethodResult<"live.profiles.set">> => {
      requireLive().settings.saveConfig(params.profiles, params.defaultProfileId);
      return { ok: true };
    },
    "live.secret.set": async (params: MethodParams<"live.secret.set">): Promise<MethodResult<"live.secret.set">> => {
      const res = await requireLive().settings.setSecret(params.profileId, params.apiKey);
      return { ok: true, ...res };
    },
    "live.start": async (params: MethodParams<"live.start">, context?: unknown): Promise<MethodResult<"live.start">> =>
      requireLive().start(params, context),
    "live.stop": async (params: MethodParams<"live.stop">): Promise<MethodResult<"live.stop">> => {
      await requireLive().stop(params.liveId);
      return { ok: true };
    },
    "live.mode": async (params: MethodParams<"live.mode">): Promise<MethodResult<"live.mode">> => ({
      ok: true,
      ...requireLive().setMode(params.liveId, params.mode),
    }),
    "live.steer": async (params: MethodParams<"live.steer">): Promise<MethodResult<"live.steer">> => {
      requireLive().steer(params.liveId, params.text);
      return { ok: true };
    },
    "live.bargeIn": async (params: MethodParams<"live.bargeIn">): Promise<MethodResult<"live.bargeIn">> => ({
      ok: true,
      ...requireLive().bargeIn(params.liveId, params.reason),
    }),
    "live.speechEnd": async (params: MethodParams<"live.speechEnd">): Promise<MethodResult<"live.speechEnd">> => {
      requireLive().speechEnd(params.liveId);
      return { ok: true };
    },
    "live.confirm": async (params: MethodParams<"live.confirm">): Promise<MethodResult<"live.confirm">> => {
      requireLive().confirm(params.liveId, params.actionId, params.allow, params.rememberForSession);
      return { ok: true };
    },
    "live.audio": async (params: MethodParams<"live.audio">): Promise<MethodResult<"live.audio">> => {
      requireLive().ingestRpcAudio(params.liveId, params.pcm16Base64, params.sampleRate, params.speechEnd);
      return { ok: true };
    },
    "live.memory.get": async (_params: MethodParams<"live.memory.get">): Promise<MethodResult<"live.memory.get">> =>
      requireLive().getMemory(),
    "live.memory.scan": async (params: MethodParams<"live.memory.scan">): Promise<MethodResult<"live.memory.scan">> =>
      requireLive().scanMemory(params),
    "live.memory.set": async (params: MethodParams<"live.memory.set">): Promise<MethodResult<"live.memory.set">> =>
      requireLive().setMemory(params),
  };
}
