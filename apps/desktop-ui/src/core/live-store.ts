import { createStore, type StoreApi } from "zustand/vanilla";
import { isLiveMemoryUnsupportedError, type HostLink } from "@linkshell/client-core";
import type {
  DiveActivity,
  LiveAudioFlushNotification,
  LiveAudioOutNotification,
  LiveBargeInReason,
  LiveCapabilitiesResult,
  LiveConfirmRequiredNotification,
  LiveFence,
  LiveMemoryNotification,
  LiveMemorySnapshot,
  LiveMode,
  LiveOverlayItem,
  LiveOverlayNotification,
  LivePrivacyReason,
  LiveProfileConfig,
  LiveProfileView,
  LiveProvider,
  LiveState,
  LiveTranscriptNotification,
  LiveTranscriptRole,
  LiveUsageNotification,
  LiveVoiceMode,
} from "@linkshell/wire";

export const LIVE_DEFAULT_PROFILE_PRESETS: readonly LiveProfileView[] = [
  {
    id: "gemini-4-live",
    label: "Gemini 4 Live",
    provider: "gemini-live",
    model: "models/gemini-4-live",
    configured: false,
    supportsVoice: true,
  },
] as const;

export interface LiveTranscriptEntry {
  id: string;
  role: LiveTranscriptRole;
  text: string;
  final: boolean;
  ts: number;
}

export interface LiveOverlayFrame {
  epoch: number;
  seq: number;
  items: LiveOverlayItem[];
  dimmed: boolean;
}

export interface LiveUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  framesSent: number;
  estimatedUsd: number;
  budgetUsd: number;
  elapsedSec: number;
}

export interface LiveStoreState {
  supported: boolean;
  capabilitiesLoaded: boolean;
  axTrusted: boolean;
  recording: boolean;
  profiles: LiveProfileView[];
  defaultProfileId?: string;
  selectedProfileId?: string;
  budgetUsd: number;

  liveId?: string;
  displayId?: string;
  state: LiveState;
  activity?: DiveActivity;
  mode: LiveMode;
  epoch: number;
  provider?: LiveProvider;
  model?: string;
  privacyReason?: LivePrivacyReason;
  error?: string;

  voiceEnabled: boolean;
  voiceMode: LiveVoiceMode;
  pttPressed: boolean;
  micMuted: boolean;
  humanOverride: boolean;

  pendingConfirm?: LiveConfirmRequiredNotification;
  transcripts: LiveTranscriptEntry[];
  usage?: LiveUsageSnapshot;

  minAcceptedEpoch: number;
  overlayEpoch: number;
  overlaySeq: number;
  overlayItems: LiveOverlayItem[];
  lastAudioEpoch: number;

  busy: boolean;
  secretSaving: boolean;
  secretError?: string;

  memory?: LiveMemorySnapshot;
  memoryLoading: boolean;
  memorySaving: boolean;
  memoryError?: string;
}

export type LiveOverlayListener = (frame: LiveOverlayFrame) => void;
export type LiveAudioOutListener = (chunk: LiveAudioOutNotification) => void;
export type LiveAudioFlushListener = (flush: LiveAudioFlushNotification) => void;
export type LiveVoiceHintListener = (hint: { active: boolean; mode: LiveVoiceMode; talking: boolean }) => void;

export interface LiveAttachOptions {
  nativeAudioChannel?: boolean;
  onOverlay?: LiveOverlayListener;
  onAudioOut?: LiveAudioOutListener;
  onAudioFlush?: LiveAudioFlushListener;
}

export interface LiveStartOptions {
  display?: string;
  mode?: LiveMode;
  fence?: LiveFence;
  profileId?: string;
  voiceEnabled?: boolean;
  voiceMode?: LiveVoiceMode;
  budgetUsd?: number;
  nativeAudioChannel?: boolean;
}

const MAX_TRANSCRIPTS = 20;
const DEFAULT_BUDGET_USD = 2;

const INITIAL_LIVE_STATE: LiveStoreState = {
  supported: false,
  capabilitiesLoaded: false,
  axTrusted: true,
  recording: true,
  profiles: [],
  budgetUsd: DEFAULT_BUDGET_USD,
  state: "idle",
  mode: "copilot",
  epoch: 0,
  voiceEnabled: true,
  voiceMode: "handsfree",
  pttPressed: false,
  micMuted: false,
  humanOverride: false,
  transcripts: [],
  minAcceptedEpoch: 0,
  overlayEpoch: 0,
  overlaySeq: 0,
  overlayItems: [],
  lastAudioEpoch: 0,
  busy: false,
  secretSaving: false,
  memoryLoading: false,
  memorySaving: false,
};

/** Returns true when an incoming overlay update should be applied (epoch/seq monotonicity). */
export function shouldAcceptOverlayFrame(
  current: { minAcceptedEpoch: number; overlayEpoch: number; overlaySeq: number },
  incoming: { epoch: number; seq: number },
): boolean {
  if (incoming.epoch < current.minAcceptedEpoch) return false;
  if (incoming.epoch < current.overlayEpoch) return false;
  if (incoming.epoch === current.overlayEpoch && incoming.seq <= current.overlaySeq) return false;
  return true;
}

/**
 * Pure double-Escape emergency-stop detector. Returns `true` when two presses
 * occur within `windowMs` (default 350ms) and resets the latch after firing.
 */
export function createDoubleEscDetector(windowMs = 350): (nowMs?: number) => boolean {
  let lastEscAt = -Infinity;
  return (nowMs = typeof performance !== "undefined" ? performance.now() : Date.now()) => {
    const elapsed = nowMs - lastEscAt;
    if (elapsed >= 0 && elapsed <= windowMs) {
      lastEscAt = -Infinity;
      return true;
    }
    lastEscAt = nowMs;
    return false;
  };
}

/** Active Live session states where the floating HUD should be visible. */
export function isLiveSessionActive(state: LiveState): boolean {
  return (
    state === "connecting" ||
    state === "tutor" ||
    state === "active" ||
    state === "awaiting_confirm" ||
    state === "paused_privacy" ||
    state === "human_override"
  );
}

/** Merge host-reported profiles with safe preset placeholders only when host reports none. */
export function resolveDisplayProfiles(profiles: LiveProfileView[]): LiveProfileView[] {
  return profiles.length > 0 ? profiles : [...LIVE_DEFAULT_PROFILE_PRESETS];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err || "Live request failed");
}

function mergeTranscript(
  current: LiveTranscriptEntry[],
  incoming: LiveTranscriptNotification,
): LiveTranscriptEntry[] {
  const entry: LiveTranscriptEntry = {
    id: incoming.id,
    role: incoming.role,
    text: incoming.text,
    final: incoming.final,
    ts: incoming.ts,
  };
  const idx = current.findIndex((item) => item.id === incoming.id);
  if (idx >= 0) {
    const next = current.slice();
    next[idx] = entry;
    return next;
  }
  const appended = [...current, entry];
  return appended.length > MAX_TRANSCRIPTS
    ? appended.slice(appended.length - MAX_TRANSCRIPTS)
    : appended;
}

export interface LiveController {
  readonly store: StoreApi<LiveStoreState>;
  getState(): LiveStoreState;
  subscribe(listener: () => void): () => void;
  subscribeOverlay(listener: LiveOverlayListener): () => void;
  subscribeAudioOut(listener: LiveAudioOutListener): () => void;
  subscribeAudioFlush(listener: LiveAudioFlushListener): () => void;
  subscribeVoiceHint(listener: LiveVoiceHintListener): () => void;
  getOverlayFrame(): LiveOverlayFrame;

  attachLink(link: HostLink | undefined, options?: LiveAttachOptions): void;
  detach(): void;
  reset(): void;

  loadCapabilities(): Promise<LiveCapabilitiesResult | undefined>;
  loadProfiles(): Promise<void>;
  saveProfiles(profiles: LiveProfileConfig[], defaultProfileId?: string): Promise<boolean>;
  setSecret(profileId: string, apiKey: string): Promise<{ ok: boolean; configured: boolean; hint?: string }>;
  selectProfile(profileId: string): void;
  setBudgetUsd(budgetUsd: number): void;

  start(options?: LiveStartOptions): Promise<boolean>;
  stop(): Promise<void>;
  setMode(mode: LiveMode): Promise<void>;
  steer(text: string): Promise<boolean>;
  bargeIn(reason: LiveBargeInReason): Promise<void>;
  emergencyStop(): Promise<void>;
  speechEnd(): Promise<void>;
  confirm(actionId: string, allow: boolean, rememberForSession?: boolean): Promise<void>;
  sendAudioFrame(pcm16Base64: string, sampleRate: number, speechEnd?: boolean): Promise<void>;

  setVoiceMode(mode: LiveVoiceMode): void;
  setMicMuted(muted: boolean): void;
  setPttPressed(pressed: boolean): void;

  loadMemory(): Promise<LiveMemorySnapshot | undefined>;
  scanMemory(options?: { includeBookmarks?: boolean; background?: boolean }): Promise<LiveMemorySnapshot | undefined>;
  saveMemory(markdown: string, includeBookmarks?: boolean): Promise<boolean>;
  dismissMemoryPrompt(): Promise<boolean>;
  clearMemory(): Promise<boolean>;

  /** Ingest an overlay notification arriving over native `PKT_CONTROL` instead of RPC. */
  ingestExternalOverlay(frame: { epoch: number; seq: number; items: LiveOverlayItem[] }): void;
  /** Ingest an audio flush arriving over native `PKT_CONTROL`. */
  ingestExternalAudioFlush(audioEpoch: number): void;
}

export function createLiveController(): LiveController {
  const store = createStore<LiveStoreState>(() => ({ ...INITIAL_LIVE_STATE }));
  const overlayListeners = new Set<LiveOverlayListener>();
  const audioOutListeners = new Set<LiveAudioOutListener>();
  const audioFlushListeners = new Set<LiveAudioFlushListener>();
  const voiceHintListeners = new Set<LiveVoiceHintListener>();

  let link: HostLink | undefined;
  let unsubscribers: Array<() => void> = [];
  let nativeAudioChannel = false;
  let latestOverlay: LiveOverlayFrame = { epoch: 0, seq: 0, items: [], dimmed: false };

  const emitOverlay = (frame: LiveOverlayFrame) => {
    latestOverlay = frame;
    for (const listener of overlayListeners) {
      listener(frame);
    }
  };

  const emitAudioFlush = (flush: LiveAudioFlushNotification) => {
    for (const listener of audioFlushListeners) {
      listener(flush);
    }
  };

  const emitVoiceHint = () => {
    const s = store.getState();
    const active = isLiveSessionActive(s.state) && s.voiceEnabled && !s.micMuted;
    const talking = active && (s.voiceMode === "handsfree" || s.pttPressed);
    for (const listener of voiceHintListeners) {
      listener({ active, mode: s.voiceMode, talking });
    }
  };

  const handleStateNotification = (note: {
    liveId: string;
    state: LiveState;
    activity?: DiveActivity;
    mode: LiveMode;
    epoch: number;
    displayId: string;
    privacyReason?: LivePrivacyReason;
    error?: string;
    provider?: LiveProvider;
    model?: string;
  }) => {
    const prev = store.getState();
    if (
      prev.liveId &&
      note.liveId !== prev.liveId &&
      isLiveSessionActive(prev.state) &&
      note.state !== "connecting"
    ) {
      return;
    }
    const ending = note.state === "idle" || note.state === "emergency_stop";
    const nextMinEpoch = Math.max(prev.minAcceptedEpoch, note.epoch);
    const sameSession = prev.liveId === note.liveId;
    const nextActivity: DiveActivity | undefined =
      note.activity ??
      (ending ||
      note.state === "error" ||
      note.state === "human_override" ||
      note.state === "paused_privacy"
        ? undefined
        : note.state === "active" || note.state === "tutor"
          ? (sameSession && prev.activity && prev.activity !== "idle" ? prev.activity : "listening")
          : prev.activity);
    const patch: Partial<LiveStoreState> = {
      liveId: ending ? undefined : note.liveId,
      displayId: note.displayId || prev.displayId,
      state: note.state,
      activity: nextActivity,
      mode: note.mode,
      epoch: Math.max(prev.epoch, note.epoch),
      minAcceptedEpoch: note.state === "human_override" ? nextMinEpoch : prev.minAcceptedEpoch,
      provider: note.provider ?? prev.provider,
      model: note.model ?? prev.model,
      privacyReason: note.state === "paused_privacy" ? note.privacyReason : undefined,
      error: note.state === "error" ? (note.error ?? prev.error) : undefined,
      humanOverride: note.state === "human_override",
      busy: false,
    };
    if (ending) {
      patch.pendingConfirm = undefined;
      patch.pttPressed = false;
      patch.overlayItems = [];
      patch.overlayEpoch = Math.max(prev.overlayEpoch, note.epoch);
      patch.overlaySeq = 0;
      patch.minAcceptedEpoch = Math.max(prev.minAcceptedEpoch, note.epoch);
    } else if (note.state !== "awaiting_confirm") {
      patch.pendingConfirm = undefined;
    }
    store.setState(patch);
    if (ending) {
      emitOverlay({ epoch: Math.max(prev.overlayEpoch, note.epoch), seq: 0, items: [], dimmed: false });
    } else if (note.state === "human_override") {
      emitOverlay({ ...latestOverlay, dimmed: true });
    } else if (latestOverlay.dimmed && (note.state === "active" || note.state === "tutor")) {
      emitOverlay({ ...latestOverlay, dimmed: false });
    }
    emitVoiceHint();
  };

  const applyOverlay = (incoming: { epoch: number; seq: number; items: LiveOverlayItem[] }) => {
    const s = store.getState();
    if (!shouldAcceptOverlayFrame(s, incoming)) return;
    const dimmed = s.humanOverride || s.state === "paused_privacy";
    store.setState({
      overlayEpoch: incoming.epoch,
      overlaySeq: incoming.seq,
      overlayItems: incoming.items,
      epoch: Math.max(s.epoch, incoming.epoch),
    });
    emitOverlay({
      epoch: incoming.epoch,
      seq: incoming.seq,
      items: incoming.items,
      dimmed,
    });
  };

  const handleOverlayNotification = (note: LiveOverlayNotification) => {
    const s = store.getState();
    if (s.liveId && note.liveId !== s.liveId) return;
    applyOverlay(note);
  };

  const handleTranscriptNotification = (note: LiveTranscriptNotification) => {
    const s = store.getState();
    if (s.liveId && note.liveId !== s.liveId) return;
    store.setState({ transcripts: mergeTranscript(s.transcripts, note) });
  };

  const handleConfirmRequired = (note: LiveConfirmRequiredNotification) => {
    const s = store.getState();
    if (s.liveId && note.liveId !== s.liveId) return;
    store.setState({
      pendingConfirm: note,
      state: "awaiting_confirm",
    });
  };

  const handleUsageNotification = (note: LiveUsageNotification) => {
    const s = store.getState();
    if (s.liveId && note.liveId !== s.liveId) return;
    store.setState({
      usage: {
        inputTokens: note.inputTokens,
        outputTokens: note.outputTokens,
        framesSent: note.framesSent,
        estimatedUsd: note.estimatedUsd,
        budgetUsd: note.budgetUsd,
        elapsedSec: note.elapsedSec,
      },
    });
  };

  const handleAudioOut = (note: LiveAudioOutNotification) => {
    const s = store.getState();
    if (s.liveId && note.liveId !== s.liveId) return;
    if (note.audioEpoch < s.lastAudioEpoch) return;
    for (const listener of audioOutListeners) {
      listener(note);
    }
  };

  const handleAudioFlush = (note: LiveAudioFlushNotification) => {
    const s = store.getState();
    if (s.liveId && note.liveId !== s.liveId) return;
    if (note.audioEpoch < s.lastAudioEpoch) return;
    store.setState({ lastAudioEpoch: note.audioEpoch });
    emitAudioFlush(note);
  };

  const handleMemoryNotification = (note: LiveMemoryNotification) => {
    store.setState({
      memory: { ...note, counts: { ...note.counts } },
      memoryLoading: false,
      memoryError: note.error,
    });
  };

  const clearSubscriptions = () => {
    for (const unsub of unsubscribers) {
      try {
        unsub();
      } catch {
        // Ignore teardown failures on stale listeners.
      }
    }
    unsubscribers = [];
  };

  const applyCapabilities = (caps: LiveCapabilitiesResult) => {
    const prev = store.getState();
    const resolvedProfiles = resolveDisplayProfiles(caps.profiles);
    const defaultProfileId = caps.defaultProfileId ?? prev.defaultProfileId ?? resolvedProfiles[0]?.id;
    const selectedProfileId =
      prev.selectedProfileId && resolvedProfiles.some((p) => p.id === prev.selectedProfileId)
        ? prev.selectedProfileId
        : defaultProfileId;
    const patch: Partial<LiveStoreState> = {
      supported: caps.supported,
      capabilitiesLoaded: true,
      axTrusted: caps.axTrusted,
      recording: caps.recording,
      profiles: caps.profiles,
      defaultProfileId,
      selectedProfileId,
    };
    if (caps.activeLiveId && caps.activeState && isLiveSessionActive(caps.activeState)) {
      patch.liveId = caps.activeLiveId;
      patch.state = caps.activeState;
      patch.activity =
        caps.activeActivity ??
        (caps.activeState === "active" || caps.activeState === "tutor" ? "listening" : undefined);
      patch.mode = caps.activeMode ?? prev.mode;
    } else if (prev.liveId && prev.state !== "connecting") {
      patch.liveId = undefined;
      patch.state = "idle";
      patch.activity = undefined;
      patch.humanOverride = false;
      patch.pendingConfirm = undefined;
      patch.privacyReason = undefined;
      patch.overlayItems = [];
      patch.overlaySeq = 0;
    }
    store.setState(patch);
    if (!caps.activeLiveId && prev.liveId && prev.state !== "connecting") {
      emitOverlay({ epoch: prev.overlayEpoch, seq: 0, items: [], dimmed: false });
    }
    emitVoiceHint();
  };

  const controller: LiveController = {
    store,
    getState: () => store.getState(),
    subscribe: (listener) => store.subscribe(listener),
    subscribeOverlay: (listener) => {
      overlayListeners.add(listener);
      return () => {
        overlayListeners.delete(listener);
      };
    },
    subscribeAudioOut: (listener) => {
      audioOutListeners.add(listener);
      return () => {
        audioOutListeners.delete(listener);
      };
    },
    subscribeAudioFlush: (listener) => {
      audioFlushListeners.add(listener);
      return () => {
        audioFlushListeners.delete(listener);
      };
    },
    subscribeVoiceHint: (listener) => {
      voiceHintListeners.add(listener);
      return () => {
        voiceHintListeners.delete(listener);
      };
    },
    getOverlayFrame: () => latestOverlay,

    attachLink(nextLink, options) {
      if (link === nextLink) {
        if (options?.nativeAudioChannel !== undefined) {
          nativeAudioChannel = options.nativeAudioChannel;
        }
        return;
      }
      clearSubscriptions();
      link = nextLink;
      nativeAudioChannel = Boolean(options?.nativeAudioChannel);
      if (!nextLink) {
        store.setState({ ...INITIAL_LIVE_STATE });
        emitOverlay({ epoch: 0, seq: 0, items: [], dimmed: false });
        emitVoiceHint();
        return;
      }
      if (options?.onOverlay) overlayListeners.add(options.onOverlay);
      if (options?.onAudioOut) audioOutListeners.add(options.onAudioOut);
      if (options?.onAudioFlush) audioFlushListeners.add(options.onAudioFlush);
      unsubscribers =
        typeof nextLink.on === "function"
          ? [
              nextLink.on("live.state", handleStateNotification),
              nextLink.on("live.overlay", handleOverlayNotification),
              nextLink.on("live.transcript", handleTranscriptNotification),
              nextLink.on("live.confirmRequired", handleConfirmRequired),
              nextLink.on("live.usage", handleUsageNotification),
              nextLink.on("live.audioOut", handleAudioOut),
              nextLink.on("live.audioFlush", handleAudioFlush),
              nextLink.on("live.memory", handleMemoryNotification),
            ]
          : [];
    },

    detach() {
      clearSubscriptions();
      link = undefined;
    },

    reset() {
      const prevEpoch = store.getState().overlayEpoch;
      store.setState({
        ...INITIAL_LIVE_STATE,
        minAcceptedEpoch: prevEpoch + 1,
      });
      emitOverlay({ epoch: prevEpoch + 1, seq: 0, items: [], dimmed: false });
      emitVoiceHint();
    },

    async loadCapabilities() {
      if (!link) return undefined;
      try {
        const res = await link.call("live.capabilities", {});
        applyCapabilities(res);
        if (res.supported) {
          void controller.loadMemory();
        }
        return res;
      } catch {
        store.setState({ supported: false, capabilitiesLoaded: true });
        return undefined;
      }
    },

    async loadProfiles() {
      if (!link) return;
      try {
        const res = await link.call("live.profiles.get", {});
        const prev = store.getState();
        const defaultProfileId = res.defaultProfileId ?? prev.defaultProfileId ?? res.profiles[0]?.id;
        store.setState({
          profiles: res.profiles,
          defaultProfileId,
          selectedProfileId: prev.selectedProfileId ?? defaultProfileId,
        });
      } catch {
        // Keep existing profiles on transient fetch errors.
      }
    },

    async saveProfiles(profiles, defaultProfileId) {
      if (!link) return false;
      try {
        await link.call("live.profiles.set", { profiles, defaultProfileId });
        await controller.loadProfiles();
        return true;
      } catch (err) {
        store.setState({ secretError: errorText(err) });
        return false;
      }
    },

    async setSecret(profileId, apiKey) {
      if (!link) {
        return { ok: false, configured: false };
      }
      store.setState({ secretSaving: true, secretError: undefined });
      try {
        const res = await link.call("live.secret.set", { profileId, apiKey });
        const prev = store.getState();
        const nextProfiles = prev.profiles.map((p) =>
          p.id === profileId
            ? {
                ...p,
                configured: res.configured,
                keySource: res.configured ? ("keychain" as const) : ("missing" as const),
                hint: res.hint,
              }
            : p,
        );
        store.setState({
          secretSaving: false,
          profiles: nextProfiles,
          secretError: undefined,
        });
        // Re-fetch redacted profile projection so server-side hints stay authoritative.
        void controller.loadProfiles();
        return { ok: true, configured: res.configured, hint: res.hint };
      } catch (err) {
        store.setState({ secretSaving: false, secretError: errorText(err) });
        return { ok: false, configured: false };
      }
    },

    selectProfile(profileId) {
      store.setState({ selectedProfileId: profileId });
    },

    setBudgetUsd(budgetUsd) {
      if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) return;
      store.setState({ budgetUsd: Math.min(100, Math.max(0.1, budgetUsd)) });
    },

    async start(options = {}) {
      if (!link) return false;
      const prev = store.getState();
      const mode = options.mode ?? prev.mode;
      const voiceMode = options.voiceMode ?? prev.voiceMode;
      const voiceEnabled = options.voiceEnabled ?? prev.voiceEnabled;
      const profileId = options.profileId ?? prev.selectedProfileId ?? prev.defaultProfileId;
      const budgetUsd = options.budgetUsd ?? prev.budgetUsd;
      const useNativeAudio = options.nativeAudioChannel ?? nativeAudioChannel;

      store.setState({
        busy: true,
        state: "connecting",
        mode,
        voiceMode,
        voiceEnabled,
        error: undefined,
        privacyReason: undefined,
        pendingConfirm: undefined,
        transcripts: [],
        usage: undefined,
        humanOverride: false,
        overlayItems: [],
        overlaySeq: 0,
      });
      emitOverlay({ epoch: prev.overlayEpoch, seq: 0, items: [], dimmed: false });

      try {
        const res = await link.call("live.start", {
          ...(options.display ? { display: options.display } : {}),
          mode,
          ...(options.fence ? { fence: options.fence } : {}),
          ...(profileId ? { profileId } : {}),
          voiceEnabled,
          voiceMode,
          budgetUsd,
          nativeAudioChannel: useNativeAudio,
        });
        store.setState({
          busy: false,
          liveId: res.liveId,
          displayId: res.displayId,
          state: res.state,
          activity: res.state === "active" || res.state === "tutor" ? "listening" : undefined,
          mode: res.mode,
          epoch: res.epoch,
          minAcceptedEpoch: res.epoch,
          overlayEpoch: res.epoch,
          overlaySeq: 0,
          provider: res.provider,
          model: res.model,
        });
        emitVoiceHint();
        if (!store.getState().memory) {
          void controller.loadMemory();
        }
        return true;
      } catch (err) {
        store.setState({
          busy: false,
          state: "error",
          error: errorText(err),
          liveId: undefined,
        });
        emitVoiceHint();
        return false;
      }
    },

    async stop() {
      const s = store.getState();
      const liveId = s.liveId;
      const nextEpoch = Math.max(s.minAcceptedEpoch, s.overlayEpoch, s.epoch) + 1;
      store.setState({
        liveId: undefined,
        state: "idle",
        activity: undefined,
        pendingConfirm: undefined,
        pttPressed: false,
        humanOverride: false,
        privacyReason: undefined,
        overlayItems: [],
        overlayEpoch: nextEpoch,
        overlaySeq: 0,
        minAcceptedEpoch: nextEpoch,
        busy: false,
      });
      emitOverlay({ epoch: nextEpoch, seq: 0, items: [], dimmed: false });
      emitAudioFlush({ liveId: liveId ?? "local", audioEpoch: s.lastAudioEpoch + 1 });
      emitVoiceHint();
      if (link && liveId) {
        try {
          await link.call("live.stop", { liveId });
        } catch {
          // Session is already stopped locally.
        }
      }
    },

    async setMode(mode) {
      const s = store.getState();
      store.setState({ mode });
      if (!link || !s.liveId) return;
      try {
        const res = await link.call("live.mode", { liveId: s.liveId, mode });
        store.setState({ mode: res.mode, state: res.state });
        emitVoiceHint();
      } catch (err) {
        store.setState({ error: errorText(err) });
      }
    },

    async steer(text) {
      const trimmed = text.trim();
      const s = store.getState();
      if (!trimmed || !link || !s.liveId) return false;
      try {
        await link.call("live.steer", { liveId: s.liveId, text: trimmed });
        return true;
      } catch (err) {
        store.setState({ error: errorText(err) });
        return false;
      }
    },

    async bargeIn(reason) {
      const s = store.getState();
      const nextAudioEpoch = s.lastAudioEpoch + 1;

      // Casual voice overlap only flushes AI speech without disrupting overlays, tools, or entering human_override.
      if (reason === "voice") {
        store.setState({
          lastAudioEpoch: nextAudioEpoch,
          activity: s.activity === "speaking" ? "listening" : s.activity,
        });
        emitAudioFlush({ liveId: s.liveId ?? "local", audioEpoch: nextAudioEpoch });
        if (!link || !s.liveId) return;
        try {
          await link.call("live.bargeIn", { liveId: s.liveId, reason });
        } catch {
          // Ignore transient voice barge-in RPC failure.
        }
        return;
      }

      const nextEpoch = Math.max(s.minAcceptedEpoch, s.overlayEpoch, s.epoch) + 1;
      const isStop = reason === "stop";

      // 0ms optimistic local preemption: bump epoch floor, dim/clear overlay, flush AI audio.
      store.setState({
        minAcceptedEpoch: nextEpoch,
        overlayEpoch: nextEpoch,
        overlaySeq: 0,
        lastAudioEpoch: nextAudioEpoch,
        humanOverride: !isStop,
        state: isStop ? "emergency_stop" : "human_override",
        activity: undefined,
        ...(isStop ? { overlayItems: [], pendingConfirm: undefined, pttPressed: false } : {}),
      });
      emitOverlay({
        epoch: nextEpoch,
        seq: 0,
        items: isStop ? [] : latestOverlay.items,
        dimmed: !isStop,
      });
      emitAudioFlush({ liveId: s.liveId ?? "local", audioEpoch: nextAudioEpoch });
      emitVoiceHint();

      if (!link || !s.liveId) return;
      try {
        const res = await link.call("live.bargeIn", { liveId: s.liveId, reason });
        const cur = store.getState();
        if (res.epoch > cur.epoch || res.epoch > cur.minAcceptedEpoch) {
          store.setState({
            epoch: Math.max(cur.epoch, res.epoch),
            minAcceptedEpoch: Math.max(cur.minAcceptedEpoch, res.epoch),
          });
        }
      } catch {
        // Keep optimistic local preemption even if the RPC fails.
      }
    },

    async emergencyStop() {
      const liveId = store.getState().liveId;
      await controller.bargeIn("stop");
      if (link && liveId) {
        try {
          await link.call("live.stop", { liveId });
        } catch {
          // Local emergency stop already took effect.
        }
      }
      store.setState({ liveId: undefined, state: "idle", activity: undefined, pttPressed: false, humanOverride: false });
      emitVoiceHint();
    },

    async speechEnd() {
      const s = store.getState();
      if (!link || !s.liveId) return;
      try {
        await link.call("live.speechEnd", { liveId: s.liveId });
      } catch {
        // Ignore transient speechEnd failures.
      }
    },

    async confirm(actionId, allow, rememberForSession) {
      const s = store.getState();
      const liveId = s.liveId;
      store.setState({
        pendingConfirm: undefined,
        state: s.state === "awaiting_confirm" ? (s.mode === "tutor" ? "tutor" : "active") : s.state,
      });
      if (!link || !liveId) return;
      try {
        await link.call("live.confirm", {
          liveId,
          actionId,
          allow,
          ...(rememberForSession !== undefined ? { rememberForSession } : {}),
        });
      } catch (err) {
        store.setState({ error: errorText(err) });
      }
    },

    async sendAudioFrame(pcm16Base64, sampleRate, speechEnd) {
      const s = store.getState();
      if (!link || !s.liveId || !isLiveSessionActive(s.state)) return;
      try {
        await link.call("live.audio", {
          liveId: s.liveId,
          pcm16Base64,
          sampleRate,
          ...(speechEnd ? { speechEnd: true } : {}),
        });
      } catch {
        // Drop failed audio frames silently to avoid UI spam.
      }
    },

    setVoiceMode(mode) {
      store.setState({ voiceMode: mode, pttPressed: false });
      emitVoiceHint();
    },

    setMicMuted(muted) {
      store.setState({ micMuted: muted, pttPressed: muted ? false : store.getState().pttPressed });
      emitVoiceHint();
    },

    setPttPressed(pressed) {
      const prev = store.getState();
      if (prev.pttPressed === pressed) return;
      store.setState({ pttPressed: pressed });
      emitVoiceHint();
      if (prev.pttPressed && !pressed && prev.voiceMode === "ptt") {
        void controller.speechEnd();
      }
    },

    async loadMemory() {
      if (!link) return undefined;
      store.setState({ memoryLoading: true, memoryError: undefined });
      try {
        const res = await link.call("live.memory.get", {});
        store.setState({
          memory: { ...res, counts: { ...res.counts } },
          memoryLoading: false,
          memoryError: res.error,
        });
        return res;
      } catch (err) {
        if (isLiveMemoryUnsupportedError(err)) {
          store.setState({ memory: undefined, memoryLoading: false, memoryError: undefined });
          return undefined;
        }
        store.setState({ memoryLoading: false });
        return undefined;
      }
    },

    async scanMemory(options = {}) {
      if (!link) return undefined;
      const previous = store.getState().memory;
      const background = options.background ?? true;
      if (previous) {
        store.setState({
          memory: {
            ...previous,
            needsPrompt: false,
            prompted: true,
            optedIn: true,
            includeBookmarks: options.includeBookmarks ?? previous.includeBookmarks,
            scanning: true,
            error: undefined,
          },
          memoryError: undefined,
        });
      } else {
        store.setState({ memoryError: undefined });
      }
      try {
        const res = await link.call(
          "live.memory.scan",
          {
            ...(options.includeBookmarks !== undefined ? { includeBookmarks: options.includeBookmarks } : {}),
            background,
          },
          background ? 30_000 : 90_000,
        );
        store.setState({
          memory: { ...res, counts: { ...res.counts } },
          memoryError: res.error,
        });
        return res;
      } catch (err) {
        if (isLiveMemoryUnsupportedError(err)) {
          store.setState({ memory: undefined, memoryError: undefined });
          return undefined;
        }
        store.setState({
          ...(previous ? { memory: { ...previous, scanning: false } } : {}),
          memoryError: errorText(err),
        });
        return undefined;
      }
    },

    async saveMemory(markdown, includeBookmarks) {
      if (!link) return false;
      store.setState({ memorySaving: true, memoryError: undefined });
      try {
        const res = await link.call("live.memory.set", {
          markdown,
          ...(includeBookmarks !== undefined ? { includeBookmarks } : {}),
        });
        store.setState({
          memory: { ...res, counts: { ...res.counts } },
          memorySaving: false,
          memoryError: res.error,
        });
        return true;
      } catch (err) {
        store.setState({ memorySaving: false, memoryError: errorText(err) });
        return false;
      }
    },

    async dismissMemoryPrompt() {
      if (!link) return false;
      const previous = store.getState().memory;
      if (previous) {
        store.setState({
          memory: {
            ...previous,
            needsPrompt: false,
            prompted: true,
            error: undefined,
          },
          memoryError: undefined,
        });
      }
      try {
        const res = await link.call("live.memory.set", { dismissed: true });
        store.setState({
          memory: { ...res, counts: { ...res.counts } },
          memoryError: res.error,
        });
        return true;
      } catch (err) {
        if (isLiveMemoryUnsupportedError(err)) {
          store.setState({ memory: undefined, memoryError: undefined });
          return false;
        }
        store.setState({
          ...(previous ? { memory: previous } : {}),
          memoryError: errorText(err),
        });
        return false;
      }
    },

    async clearMemory() {
      if (!link) return false;
      store.setState({ memorySaving: true, memoryError: undefined });
      try {
        const res = await link.call("live.memory.set", { clear: true });
        store.setState({
          memory: { ...res, counts: { ...res.counts } },
          memorySaving: false,
          memoryError: res.error,
        });
        return true;
      } catch (err) {
        store.setState({ memorySaving: false, memoryError: errorText(err) });
        return false;
      }
    },

    ingestExternalOverlay(frame) {
      applyOverlay(frame);
    },

    ingestExternalAudioFlush(audioEpoch) {
      const s = store.getState();
      if (audioEpoch < s.lastAudioEpoch) return;
      store.setState({ lastAudioEpoch: audioEpoch });
      emitAudioFlush({ liveId: s.liveId ?? "native", audioEpoch });
    },
  };

  return controller;
}

export const liveController = createLiveController();
