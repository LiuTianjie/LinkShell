import type { LiveMemoryCounts, LiveMemoryState, LiveTranscriptEntry } from "@linkshell/client-core";
import type { DiveActivity, LiveState, LiveVoiceMode } from "@linkshell/wire";
import brandColors from "@/theme/brand-colors.json";

export const LIVE_BUBBLE_FADE_MS = 10_000;
export const LIVE_MEMORY_TOAST_MS = 4_000;

// Screen viewer canvas is always dark (#000000), so HUD uses dark semantic tokens from brand-colors.json.
export const LIVE_HUD_PALETTE = {
  surface: "rgba(28,28,30,0.88)",
  surfaceRaised: "rgba(44,44,46,0.92)",
  border: "rgba(255,255,255,0.12)",
  text: brandColors.label[1],
  secondary: brandColors.secondaryLabel[1],
  accent: brandColors.accent[1],
  accentFill: brandColors.accentFill[1],
  accentSoft: brandColors.accentSoft[1],
  waiting: brandColors.waiting[1],
  waitingSoft: brandColors.waitingSoft[1],
  ok: brandColors.ok[1],
  okSoft: brandColors.okSoft[1],
  danger: brandColors.danger[1],
  dangerSoft: brandColors.dangerSoft[1],
} as const;

export function shouldShowLiveEntry(params: { supported: boolean; hasViewer: boolean; failed: boolean }): boolean {
  return params.supported && params.hasViewer && !params.failed;
}

export function formatLiveCost(estimatedUsd: number | undefined): string {
  if (estimatedUsd === undefined || !Number.isFinite(estimatedUsd) || estimatedUsd <= 0) return "$0.00";
  if (estimatedUsd < 0.01) return `$${estimatedUsd.toFixed(3)}`;
  return `$${estimatedUsd.toFixed(2)}`;
}

export function liveStateLabel(
  state: LiveState,
  privacyReason?: string,
  activity?: DiveActivity,
  opts?: { voiceMode?: LiveVoiceMode; talking?: boolean },
): string {
  switch (state) {
    case "connecting":
      return "连接中";
    case "awaiting_confirm":
      return "待确认";
    case "paused_privacy":
      return "隐私暂停";
    case "human_override":
      return "已接管";
    case "emergency_stop":
      return "已急停";
    case "error":
      return "异常";
    case "active":
    case "tutor":
      if (activity === "speaking") return "说话中";
      if (activity === "thinking") return "思考中";
      if (activity === "acting") return "执行中";
      if (opts?.voiceMode === "ptt" && !opts.talking) return "待命中";
      return "聆听中";
    default:
      return "未启动";
  }
}

export function isDivePulsing(
  state: LiveState,
  activity?: DiveActivity,
  opts?: { voiceMode?: LiveVoiceMode; talking?: boolean },
): boolean {
  if (state === "connecting" || state === "awaiting_confirm") return true;
  if (state === "active" || state === "tutor") {
    if (activity === "idle") return false;
    if (activity === "speaking" || activity === "thinking" || activity === "acting") return true;
    if (opts?.voiceMode === "ptt" && !opts.talking) return false;
    return true;
  }
  return false;
}

export function liveStateDotColor(state: LiveState, activity?: DiveActivity): string {
  switch (state) {
    case "active":
    case "tutor":
      if (activity === "speaking" || activity === "acting") return LIVE_HUD_PALETTE.ok;
      return LIVE_HUD_PALETTE.accent;
    case "connecting":
      return LIVE_HUD_PALETTE.accent;
    case "awaiting_confirm":
    case "paused_privacy":
    case "human_override":
      return LIVE_HUD_PALETTE.waiting;
    case "emergency_stop":
    case "error":
      return LIVE_HUD_PALETTE.danger;
    default:
      return LIVE_HUD_PALETTE.secondary;
  }
}

export function latestLiveSubtitle(transcript: readonly LiveTranscriptEntry[]): LiveTranscriptEntry | null {
  for (let i = transcript.length - 1; i >= 0; i--) {
    const entry = transcript[i];
    if (entry && entry.text.trim().length > 0 && entry.role !== "action") {
      return entry;
    }
  }
  return null;
}

/** Returns up to `maxCount` recent non-empty transcript entries (oldest -> newest) for the floating bubble stack. */
export function recentLiveBubbles(
  transcript: readonly LiveTranscriptEntry[],
  maxCount = 3,
): LiveTranscriptEntry[] {
  if (maxCount <= 0 || transcript.length === 0) return [];
  const collected: LiveTranscriptEntry[] = [];
  for (let i = transcript.length - 1; i >= 0 && collected.length < maxCount; i--) {
    const entry = transcript[i];
    if (entry && entry.text.trim().length > 0) {
      collected.push(entry);
    }
  }
  collected.reverse();
  return collected;
}

export function formatLiveBubbleText(entry: Pick<LiveTranscriptEntry, "role" | "text">): string {
  const text = entry.text.trim();
  if (entry.role === "user") return `你：${text}`;
  if (entry.role === "assistant") return `Dive：${text}`;
  return `⚡ ${text}`;
}

/** In normal active/tutor states the pulsing dot + Mac orb carry status, keeping the bottom pill uncluttered. */
export function shouldShowCompactPillStatus(state: LiveState): boolean {
  return state !== "active" && state !== "tutor";
}

export function shouldShowMemoryPrompt(memory: LiveMemoryState | undefined): boolean {
  return Boolean(memory && memory.needsPrompt && !memory.scanning);
}

export function formatMemoryScanDoneToast(counts: Pick<LiveMemoryCounts, "projects" | "apps">): string {
  return `已认识你的 ${counts.projects} 个项目与 ${counts.apps} 个常用软件`;
}

/**
 * Returns the completion toast copy once a background Dive Startup scan finishes,
 * without firing falsely on initial mount for an already-completed scan.
 */
export function detectMemoryScanCompleted(
  prev: LiveMemoryState | undefined,
  next: LiveMemoryState | undefined,
): string | null {
  if (!next || next.scanning || next.error) return null;
  if (prev?.scanning) {
    return formatMemoryScanDoneToast(next.counts);
  }
  if (
    prev !== undefined &&
    next.lastScanAt !== undefined &&
    (prev.lastScanAt === undefined || next.lastScanAt > prev.lastScanAt)
  ) {
    return formatMemoryScanDoneToast(next.counts);
  }
  return null;
}
