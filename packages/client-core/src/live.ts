import {
  RPC_METHOD_NOT_FOUND,
  RpcError,
  type DiveActivity,
  type LiveAudioFlushNotification,
  type LiveAudioParams,
  type LiveBargeInReason,
  type LiveCapabilitiesResult,
  type LiveConfirmRequiredNotification,
  type LiveMemoryCounts,
  type LiveMemoryNotification,
  type LiveMemoryScanParams,
  type LiveMemorySetParams,
  type LiveMemorySnapshot,
  type LiveMode,
  type LiveOverlayItem,
  type LiveOverlayNotification,
  type LivePrivacyReason,
  type LiveProfileConfig,
  type LiveProfileView,
  type LiveProvider,
  type LiveStartParams,
  type LiveStartResult,
  type LiveState,
  type LiveStateNotification,
  type LiveTranscriptNotification,
  type LiveTranscriptRole,
  type LiveUsageNotification,
} from "@linkshell/wire";

export const LIVE_TRANSCRIPT_LIMIT = 80;

export type LiveMemoryState = LiveMemorySnapshot;

export interface LiveTranscriptEntry {
  id: string;
  role: LiveTranscriptRole;
  text: string;
  final: boolean;
  ts: number;
}

export interface LiveUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  framesSent: number;
  estimatedUsd: number;
  budgetUsd: number;
  elapsedSec: number;
}

export interface LivePendingConfirm {
  liveId: string;
  actionId: string;
  summary: string;
  reason: string;
  targetRect?: [number, number, number, number];
  actionKind: string;
}

export interface LiveSessionState {
  supported: boolean;
  axTrusted: boolean;
  recording: boolean;
  liveId?: string;
  state: LiveState;
  activity?: DiveActivity;
  mode: LiveMode;
  epoch: number;
  audioEpoch: number;
  displayId?: string;
  privacyReason?: LivePrivacyReason;
  error?: string;
  provider?: LiveProvider;
  model?: string;
  overlayItems: LiveOverlayItem[];
  overlaySeq: number;
  transcript: LiveTranscriptEntry[];
  pendingConfirm?: LivePendingConfirm;
  usage?: LiveUsageSnapshot;
  profiles: LiveProfileView[];
  defaultProfileId?: string;
  memory?: LiveMemoryState;
}

export function emptyLiveState(): LiveSessionState {
  return {
    supported: false,
    axTrusted: false,
    recording: false,
    state: "idle",
    mode: "copilot",
    epoch: 0,
    audioEpoch: 0,
    overlayItems: [],
    overlaySeq: -1,
    transcript: [],
    profiles: [],
  };
}

/** True when a Live session is running, connecting, paused, or awaiting input. */
export function isLiveSessionActive(live: Pick<LiveSessionState, "state" | "liveId">): boolean {
  if (!live.liveId) return false;
  return live.state !== "idle" && live.state !== "emergency_stop" && live.state !== "error";
}

/** Drops stale per-session data while keeping host capability and profile metadata. */
export function resetLiveSession(current: LiveSessionState): LiveSessionState {
  return {
    ...current,
    liveId: undefined,
    state: "idle",
    activity: undefined,
    epoch: current.epoch,
    displayId: undefined,
    privacyReason: undefined,
    error: undefined,
    provider: undefined,
    model: undefined,
    overlayItems: [],
    overlaySeq: -1,
    transcript: [],
    pendingConfirm: undefined,
    usage: undefined,
  };
}

export function reduceLiveCapabilities(
  current: LiveSessionState,
  result: LiveCapabilitiesResult,
): LiveSessionState {
  const activeState = result.activeState ?? (result.activeLiveId ? current.state : "idle");
  const serverActive =
    Boolean(result.activeLiveId) &&
    activeState !== "idle" &&
    activeState !== "emergency_stop" &&
    activeState !== "error";

  if (serverActive && result.activeLiveId) {
    const sameSession = current.liveId === result.activeLiveId;
    return {
      ...current,
      supported: result.supported,
      axTrusted: result.axTrusted,
      recording: result.recording,
      profiles: result.profiles,
      defaultProfileId: result.defaultProfileId,
      liveId: result.activeLiveId,
      state: activeState,
      activity:
        result.activeActivity ??
        (sameSession ? current.activity : activeState === "active" || activeState === "tutor" ? "listening" : undefined),
      mode: result.activeMode ?? current.mode,
      ...(sameSession
        ? {}
        : {
            overlayItems: [],
            overlaySeq: -1,
            pendingConfirm: undefined,
            privacyReason: undefined,
            error: undefined,
          }),
    };
  }

  // Keep an in-flight local start attempt intact if capabilities raced with `live.start`,
  // otherwise clear any stale zombie session when Host authoritatively reports no active session.
  if (current.state === "connecting") {
    return {
      ...current,
      supported: result.supported,
      axTrusted: result.axTrusted,
      recording: result.recording,
      profiles: result.profiles,
      defaultProfileId: result.defaultProfileId,
    };
  }

  return {
    ...resetLiveSession(current),
    supported: result.supported,
    axTrusted: result.axTrusted,
    recording: result.recording,
    profiles: result.profiles,
    defaultProfileId: result.defaultProfileId,
  };
}

export function reduceLiveStarted(
  current: LiveSessionState,
  result: LiveStartResult,
): LiveSessionState {
  const sameSession = current.liveId === result.liveId;
  const defaultActivity: DiveActivity | undefined =
    result.state === "active" || result.state === "tutor" ? "listening" : undefined;
  return {
    ...current,
    liveId: result.liveId,
    displayId: result.displayId,
    state: result.state,
    activity: sameSession ? (current.activity ?? defaultActivity) : defaultActivity,
    mode: result.mode,
    epoch: sameSession ? Math.max(current.epoch, result.epoch) : result.epoch,
    provider: result.provider,
    model: result.model,
    privacyReason: sameSession ? current.privacyReason : undefined,
    error: undefined,
    overlayItems: sameSession ? current.overlayItems : [],
    overlaySeq: sameSession ? current.overlaySeq : -1,
    transcript: sameSession ? current.transcript : [],
    pendingConfirm: sameSession ? current.pendingConfirm : undefined,
    usage: sameSession ? current.usage : undefined,
  };
}

export function reduceLiveState(
  current: LiveSessionState,
  event: LiveStateNotification,
): LiveSessionState {
  if (
    current.liveId &&
    current.liveId !== event.liveId &&
    isLiveSessionActive(current) &&
    event.state !== "connecting"
  ) {
    return current;
  }
  const sameSession = current.liveId === event.liveId;
  const nextEpoch = sameSession ? Math.max(current.epoch, event.epoch) : event.epoch;
  const clearsOverlay =
    event.state === "idle" ||
    event.state === "emergency_stop" ||
    event.state === "human_override" ||
    event.state === "paused_privacy" ||
    event.state === "error" ||
    nextEpoch > current.epoch;
  const clearsConfirm =
    event.state !== "awaiting_confirm";
  const nextActivity: DiveActivity | undefined =
    event.activity ??
    (event.state === "idle" ||
    event.state === "error" ||
    event.state === "emergency_stop" ||
    event.state === "human_override" ||
    event.state === "paused_privacy"
      ? undefined
      : event.state === "active" || event.state === "tutor"
        ? (sameSession && current.activity && current.activity !== "idle" ? current.activity : "listening")
        : current.activity);

  return {
    ...current,
    liveId: event.liveId,
    state: event.state,
    activity: nextActivity,
    mode: event.mode,
    epoch: nextEpoch,
    displayId: event.displayId || current.displayId,
    privacyReason: event.state === "paused_privacy" ? event.privacyReason : undefined,
    error: event.state === "error" ? event.error : undefined,
    provider: event.provider ?? (sameSession ? current.provider : undefined),
    model: event.model ?? (sameSession ? current.model : undefined),
    ...(clearsOverlay ? { overlayItems: [], overlaySeq: -1 } : {}),
    ...(clearsConfirm ? { pendingConfirm: undefined } : {}),
  };
}

/** Rejects stale overlay packets whose epoch is behind the local/authoritative epoch. */
export function reduceLiveOverlay(
  current: LiveSessionState,
  event: LiveOverlayNotification,
): LiveSessionState {
  if (current.liveId && event.liveId !== current.liveId) return current;
  if (event.epoch < current.epoch) return current;
  if (event.epoch === current.epoch && event.seq <= current.overlaySeq) return current;
  return {
    ...current,
    epoch: event.epoch,
    overlaySeq: event.seq,
    overlayItems: event.items,
  };
}

export function reduceLiveTranscript(
  current: LiveSessionState,
  event: LiveTranscriptNotification,
): LiveSessionState {
  if (current.liveId && event.liveId !== current.liveId) return current;
  const entry: LiveTranscriptEntry = {
    id: event.id,
    role: event.role,
    text: event.text,
    final: event.final,
    ts: event.ts,
  };
  const existingIdx = current.transcript.findIndex((item) => item.id === event.id);
  let next: LiveTranscriptEntry[];
  if (existingIdx >= 0) {
    next = current.transcript.slice();
    next[existingIdx] = entry;
  } else {
    next = [...current.transcript, entry];
    if (next.length > LIVE_TRANSCRIPT_LIMIT) {
      next = next.slice(next.length - LIVE_TRANSCRIPT_LIMIT);
    }
  }
  return { ...current, transcript: next };
}

export function reduceLiveConfirmRequired(
  current: LiveSessionState,
  event: LiveConfirmRequiredNotification,
): LiveSessionState {
  if (current.liveId && event.liveId !== current.liveId) return current;
  return {
    ...current,
    liveId: event.liveId,
    state: "awaiting_confirm",
    pendingConfirm: {
      liveId: event.liveId,
      actionId: event.actionId,
      summary: event.summary,
      reason: event.reason,
      targetRect: event.targetRect,
      actionKind: event.actionKind,
    },
  };
}

export function reduceLiveUsage(
  current: LiveSessionState,
  event: LiveUsageNotification,
): LiveSessionState {
  if (current.liveId && event.liveId !== current.liveId) return current;
  return {
    ...current,
    usage: {
      inputTokens: event.inputTokens,
      outputTokens: event.outputTokens,
      framesSent: event.framesSent,
      estimatedUsd: event.estimatedUsd,
      budgetUsd: event.budgetUsd,
      elapsedSec: event.elapsedSec,
    },
  };
}

export function reduceLiveAudioFlush(
  current: LiveSessionState,
  event: LiveAudioFlushNotification,
): LiveSessionState {
  if (current.liveId && event.liveId !== current.liveId) return current;
  if (event.audioEpoch < current.audioEpoch) return current;
  return { ...current, audioEpoch: event.audioEpoch };
}

/** True when a host is older or does not advertise Dive Memory RPCs (`live.memory.*`). */
export function isLiveMemoryUnsupportedError(error: unknown): boolean {
  if (error instanceof RpcError) {
    return (
      error.code === RPC_METHOD_NOT_FOUND ||
      error.appCode === "host_outdated" ||
      error.appCode === "not_supported"
    );
  }
  const candidate = error as { code?: unknown; appCode?: unknown } | null | undefined;
  if (!candidate || typeof candidate !== "object") return false;
  return (
    candidate.code === RPC_METHOD_NOT_FOUND ||
    candidate.appCode === "host_outdated" ||
    candidate.appCode === "not_supported"
  );
}

export function reduceLiveMemory(
  current: LiveSessionState,
  snapshot: LiveMemorySnapshot | undefined,
): LiveSessionState {
  if (!snapshot) {
    return current.memory === undefined ? current : { ...current, memory: undefined };
  }
  return {
    ...current,
    memory: {
      ...snapshot,
      counts: { ...snapshot.counts },
    },
  };
}

/**
 * Optimistically advances epoch, clears stale AI overlays, and enters
 * `human_override` / `emergency_stop` at 0 ms on local touch/stop before RPC round-trip.
 * Casual `"voice"` interruptions only bump `audioEpoch` and shift `speaking -> listening` so
 * active drawings, in-flight tools, and session state are preserved (matching Host semantics).
 */
export function applyOptimisticBargeIn(
  current: LiveSessionState,
  reason: LiveBargeInReason,
): LiveSessionState {
  if (!isLiveSessionActive(current)) return current;
  if (reason === "voice") {
    return {
      ...current,
      audioEpoch: current.audioEpoch + 1,
      activity: current.activity === "speaking" ? "listening" : current.activity,
    };
  }
  const nextState: LiveState = reason === "stop" ? "emergency_stop" : "human_override";
  return {
    ...current,
    epoch: current.epoch + 1,
    audioEpoch: current.audioEpoch + 1,
    state: nextState,
    activity: undefined,
    overlayItems: [],
    overlaySeq: -1,
    pendingConfirm: reason === "stop" ? undefined : current.pendingConfirm,
  };
}

export interface LiveActions {
  liveCapabilities(): Promise<LiveCapabilitiesResult>;
  liveStart(params?: LiveStartParams): Promise<LiveStartResult>;
  liveStop(liveId?: string): Promise<void>;
  liveSetMode(mode: LiveMode, liveId?: string): Promise<{ mode: LiveMode; state: LiveState }>;
  liveSteer(text: string, liveId?: string): Promise<void>;
  liveBargeIn(reason: LiveBargeInReason, liveId?: string): Promise<number>;
  liveSpeechEnd(liveId?: string): Promise<void>;
  liveConfirm(actionId: string, allow: boolean, rememberForSession?: boolean, liveId?: string): Promise<void>;
  liveGetProfiles(): Promise<{ profiles: LiveProfileView[]; defaultProfileId?: string }>;
  liveSetProfile(profiles: LiveProfileConfig[], defaultProfileId?: string): Promise<void>;
  liveSetSecret(profileId: string, apiKey: string): Promise<{ configured: boolean; hint?: string }>;
  liveSendAudio(params: LiveAudioParams): Promise<void>;
  liveMemoryGet(): Promise<LiveMemorySnapshot | undefined>;
  liveMemoryScan(params?: LiveMemoryScanParams): Promise<LiveMemorySnapshot | undefined>;
  liveMemorySet(params: LiveMemorySetParams): Promise<LiveMemorySnapshot | undefined>;
}

export type {
  DiveActivity,
  LiveAudioParams,
  LiveBargeInReason,
  LiveCapabilitiesResult,
  LiveMemoryCounts,
  LiveMemoryNotification,
  LiveMemoryScanParams,
  LiveMemorySetParams,
  LiveMemorySnapshot,
  LiveMode,
  LiveOverlayItem,
  LiveProfileConfig,
  LiveProfileView,
  LiveProvider,
  LiveStartParams,
  LiveStartResult,
  LiveState,
};
