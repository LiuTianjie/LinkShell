import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

export const SOUND_CUE_STORAGE_KEY = "linkshell.desktop.soundCue";

export interface SoundCueState {
  enabled: boolean;
}

function readStoredSoundCue(): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    const raw = localStorage.getItem(SOUND_CUE_STORAGE_KEY);
    if (raw === null) return false;
    const normalized = raw.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
    return JSON.parse(raw) === true;
  } catch {
    return false;
  }
}

function writeStoredSoundCue(enabled: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(SOUND_CUE_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage failures in restricted or private browsing environments.
  }
}

export const soundCueStore = createStore<SoundCueState>(() => ({
  enabled: readStoredSoundCue(),
}));

export function useSoundCueEnabled(): boolean {
  return useStore(soundCueStore, (state) => state.enabled);
}

export function setSoundCueEnabled(enabled: boolean): void {
  const next = Boolean(enabled);
  writeStoredSoundCue(next);
  if (soundCueStore.getState().enabled !== next) {
    soundCueStore.setState({ enabled: next });
  }
}

type AudioContextCtor = typeof AudioContext;

let sharedAudioContext: AudioContext | undefined;

function resolveAudioContextCtor(): AudioContextCtor | undefined {
  if (typeof window === "undefined") return undefined;
  const win = window as Window & {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  const Ctor = win.AudioContext ?? win.webkitAudioContext;
  return typeof Ctor === "function" ? Ctor : undefined;
}

function getAudioContext(): AudioContext | undefined {
  const Ctor = resolveAudioContextCtor();
  if (!Ctor) return undefined;
  if (sharedAudioContext && sharedAudioContext.state !== "closed") {
    return sharedAudioContext;
  }
  try {
    sharedAudioContext = new Ctor();
    return sharedAudioContext;
  } catch {
    return undefined;
  }
}

function scheduleSineTone(
  ctx: AudioContext,
  frequency: number,
  startOffsetSec: number,
  durationSec: number,
  peakGain: number,
): void {
  const now = ctx.currentTime + startOffsetSec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(frequency, now);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.linearRampToValueAtTime(peakGain, now + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + durationSec + 0.01);
}

/**
 * Plays a gentle, zero-asset Web Audio sine harmonic chime when the user has opted into sound cues.
 * Safely no-ops when disabled or running in headless/JSDOM environments without Web Audio.
 */
export function playGentleAttentionChime(kind: "waiting" | "done"): void {
  if (!soundCueStore.getState().enabled) return;
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      void ctx.resume().catch(() => undefined);
    }
    if (kind === "waiting") {
      // Gentle ascending major third (C5 -> E5) for approval/question prompts.
      scheduleSineTone(ctx, 523.25, 0, 0.22, 0.055);
      scheduleSineTone(ctx, 659.25, 0.09, 0.26, 0.05);
    } else {
      // Soft single warm harmonic (D5 + subtle fifth overtone) for task completion.
      scheduleSineTone(ctx, 587.33, 0, 0.24, 0.05);
      scheduleSineTone(ctx, 880, 0, 0.2, 0.018);
    }
  } catch {
    // Never interrupt attention updates when audio playback is blocked by autoplay policy.
  }
}

export function resetSoundCueForTests(): void {
  if (sharedAudioContext && typeof sharedAudioContext.close === "function") {
    void sharedAudioContext.close().catch(() => undefined);
  }
  sharedAudioContext = undefined;
  soundCueStore.setState({ enabled: readStoredSoundCue() });
}
