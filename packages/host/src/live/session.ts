import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  liveAxSnapshotSchema,
  RpcError,
  type DiveActivity,
  type LiveAction,
  type LiveAudioFlushNotification,
  type LiveAudioOutNotification,
  type LiveBargeInReason,
  type LiveCapabilitiesResult,
  type LiveConfirmRequiredNotification,
  type LiveFence,
  type LiveMemoryGetResult,
  type LiveMemoryNotification,
  type LiveMemoryScanParams,
  type LiveMemoryScanResult,
  type LiveMemorySetParams,
  type LiveMemorySetResult,
  type LiveMode,
  type LiveOverlayItem,
  type LiveOverlayNotification,
  type LivePrivacyReason,
  type LiveProfileConfig,
  type LiveStartParams,
  type LiveStartResult,
  type LiveState,
  type LiveStateNotification,
  type LiveTranscriptNotification,
  type LiveUsageNotification,
} from "@linkshell/wire";
import type { SessionHub } from "../hub.js";
import {
  buildEngineSystemInstruction,
  createAdapterForProfile,
  resolveLiveEnginePolicy,
  type LiveEnginePolicy,
} from "./adapters/engine-strategy.js";
import { GeminiLiveAdapter, redactLiveSecret } from "./adapters/gemini-live.js";
import {
  GeminiTranscribeStream,
  type GeminiTranscribeCallbacks,
  type GeminiTranscribeOptions,
} from "./adapters/gemini-transcribe.js";
import type { BrainToolCall, BrainToolResponse, RealtimeBrainAdapter, ToolScheduling, GenerateContentUsage } from "./adapters/types.js";
import { AxDeltaEncoder } from "./ax-delta.js";
import {
  decodeAudioMeta,
  LIVE_FRAME_AX_SNAPSHOT,
  LIVE_FRAME_MIC_UPLINK,
  LIVE_FRAME_VIDEO,
  LiveBinaryPipeServer,
  MIC_FLAG_SPEECH_END,
  MIC_FLAG_VOICE_ACTIVE,
  VIDEO_FLAG_IS_ROI,
  VIDEO_FLAG_IS_SETTLE_REFINE,
  type LivePipeFrame,
} from "./binary-pipe.js";
import type { BrowserActionParams, BrowserActionResult } from "./browser.js";
import { formatChromeProfileLabel, listChromeProfiles } from "./chrome-profiles.js";
import {
  extractMidSpeechFastCommands,
  matchesFastCommandDedup,
  type FastCommandDedupGroup,
} from "./fast-commands.js";
import { Grounder, type GroundingResult } from "./grounder.js";
import { OPERATOR_SETTLE_MS, runOperator } from "./operator.js";
import { LiveActionGuard, type GuardDecision } from "./guard.js";
import type { SystemSkillParams, SystemSkillResult } from "./system-skills.js";
import {
  LiveMemoryStore,
  type LiveL2ContextSnapshot,
  type LiveMemorySnapshot as StoreMemorySnapshot,
  type ReflectTranscriptTurn,
  type VerifiedActionRecord,
} from "./memory.js";
import { LiveSettingsStore } from "./settings.js";
import {
  ACTION_TOOLS,
  executeLiveTool,
  formatSafeToolArgs,
  type AppMenuResult,
  type CanvasCommandResult,
  type CanvasObjectMeta,
  type ClickTextResult,
  type ExecResult,
  type HitElementInfo,
  type PeekDisplayResult,
  type WebSearchResponse,
  type WindowAction,
  type WindowActionResult,
  type WorkspaceDisplayInfo,
  type WorkspaceResult,
  type WorkspaceWindowInfo,
} from "./tools.js";

/** Minimum spacing between normal change-gated frames when idle (1 FPS) vs active interaction (~2.2 FPS). */
const MIN_FRAME_INTERVAL_MS = 1000;
const ACTIVE_FRAME_INTERVAL_MS = 450;
const ACTIVE_CADENCE_WINDOW_MS = 3000;
const MIN_SETTLE_INTERVAL_MS = 350;
const VOICE_ONSET_CAPTURE_THROTTLE_MS = 700;
const WHEN_IDLE_CHAIN_WINDOW_MS = 150;
const CONFIRM_TIMEOUT_MS = 60_000;
const HUMAN_OVERRIDE_RECOVER_MS = 1500;
const SPEAKING_IDLE_MS = 520;
const THINKING_SAFETY_TIMEOUT_MS = 8500;
const SPEECH_END_DEDUP_WINDOW_MS = 350;
const SPEECH_END_STALE_FRAME_MS = 1200;
const DEFAULT_POST_ACTION_FRAME_WAIT_MS = 260;
const STEER_INLINE_FRAME_MAX_AGE_MS = 15_000;
const OWNER_DISCONNECT_STOP_GRACE_MS = 3_500;
const DEFAULT_ROI_WAIT_MS = 350;
const DEFAULT_WORKSPACE_WAIT_MS = 3000;
const DEFAULT_PEEK_WAIT_MS = 2500;
const DEFAULT_CANVAS_WAIT_MS = 3500;
const AUTO_STOP_DRAIN_MS = 900;
const AUTO_STOP_MAX_WAIT_MS = 4500;
const STARTUP_WORKSPACE_WAIT_MS = 220;
const DEFAULT_WINDOW_WAIT_MS = 5000;
const MAX_REFLECT_RECORDS = 200;
const TRACE_FILE_NAME = "live-trace.jsonl";
const TRACE_PREV_FILE_NAME = "live-trace.prev.jsonl";
const MAX_TRACE_FILE_BYTES = 2 * 1024 * 1024;
/** Empirically measured on `models/gemini-4-live` with `MEDIA_RESOLUTION_HIGH` (~548 tok/frame). */
const HIGH_RES_FRAME_TOKENS = 548;
const ROI_FRAME_TOKENS = 284;
/** Short 100ms silence tail (up to 800ms) teed into the shadow transcribe ear after mic packets pause. */
const SHADOW_EAR_SILENCE_INTERVAL_MS = 100;
const SHADOW_EAR_SILENCE_MAX_CHUNKS = 8;
/** Minimum dedup window preventing `shadowEar` & Gemini turn-ID ping-pong from double-firing identical fast commands. */
const FAST_CMD_COOLDOWN_MS = 4500;
/** How long a model-chosen app stays the default keyboard target without further GUI actions. */
const FOCUS_INTENT_TTL_MS = 45_000;

/** Tools whose effects depend on, or change, pointer position, keyboard focus, or the front window. */
const GUI_LANE_TOOLS = new Set([
  "click",
  "click_xy",
  "ax_click",
  "drag_xy",
  "hover_xy",
  "pointer_action",
  "gui_batch",
  "scroll",
  "press_key",
  "type_text",
  "window",
  "open_app",
  "manage_window",
  "app_menu",
  "browser",
  "browser_action",
  "open_url",
  "run_in_terminal",
  "operate",
]);

function isGuiLaneTool(rawName: string): boolean {
  const name = rawName.replace(/^(?:thinker|default_api|functions|tools)[:.]/i, "").trim();
  return GUI_LANE_TOOLS.has(name);
}

const shadowZeroPcmCache = new Map<number, Buffer>();
function getShadowZeroPcmChunk(sampleRate: number): Buffer {
  const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(sampleRate) : 16_000;
  let buf = shadowZeroPcmCache.get(rate);
  if (!buf) {
    const bytes = Math.max(2, Math.round((rate * SHADOW_EAR_SILENCE_INTERVAL_MS) / 1000) * 2);
    buf = Buffer.alloc(bytes);
    shadowZeroPcmCache.set(rate, buf);
  }
  return buf;
}

/** Narrow interface over `GeminiTranscribeStream` so unit tests can inject a deterministic shadow ear. */
export interface LiveShadowEar {
  readonly isReady: boolean;
  connect(options: GeminiTranscribeOptions, callbacks: GeminiTranscribeCallbacks): Promise<void>;
  sendAudio(pcm16: Buffer, sampleRate?: number): void;
  sendAudioStreamEnd(): void;
  close(): void;
}

const VISUAL_MUTATING_TOOLS = new Set([
  "operate",
  "app_menu",
  "click",
  "click_xy",
  "ax_click",
  "drag_xy",
  "pointer_action",
  "gui_batch",
  "press_key",
  "type_text",
  "scroll",
  "window",
  "open_app",
  "open_url",
  "manage_window",
  "browser",
  "browser_action",
  "shell",
  "run_in_terminal",
  "canvas",
  "desktop_canvas",
  "system",
]);

interface CachedVideoFrame {
  payload: Buffer;
  w?: number;
  h?: number;
  seq?: number;
  displayGen?: number;
  captureTsMs?: number;
  receivedAt: number;
}

export interface LiveTurnToolTrace {
  id: string;
  name: string;
  args: string;
  latencyMs?: number;
  ok?: boolean;
  scheduling?: string;
  error?: string;
  abortedReason?: string;
  hitElement?: HitElementInfo;
  clickedPoint?: [number, number];
  onActiveDisplay?: boolean;
  closestApps?: string[];
  visualChanged?: boolean;
  visualDiff?: number;
  matchedBy?: string;
  matchedText?: string;
  launched?: boolean;
  app?: string;
  repeatDetected?: boolean;
  missedTarget?: boolean;
  refocusedApp?: string;
  typedInto?: string;
  /** The click point came from the screen grounder. */
  grounded?: boolean;
  /** Nothing was clicked: the described control was not on screen. */
  notVisible?: boolean;
  /** Actions an `operate` job ran, and what it reported. */
  steps?: number;
  summary?: string;
  /** App and control count of the `ui` digest the model received. */
  ui?: string;
  readouts?: string[];
}

export interface LiveTurnTraceRecord {
  ts: string;
  liveId: string;
  turnId: number;
  model: string;
  displayId: string;
  frontApp?: string;
  frame?: { w?: number; h?: number; seq?: number; ageMs?: number };
  axSeq: number;
  axElementCount: number;
  inputSource: "voice" | "steer" | "system";
  inputText: string;
  ttfaMs?: number;
  firstToolMs?: number;
  frameAgeAtActionMs?: number;
  readyAtSpeech?: boolean;
  connectMs?: number;
  firstFrameMs?: number;
  staleRejectedCount?: number;
  durationMs: number;
  toolCalls: LiveTurnToolTrace[];
  outputText: string;
}

interface ActiveTurnTrace {
  turnId: number;
  startedAt: number;
  inputSource: "voice" | "steer" | "system";
  inputText: string;
  outputText: string;
  displayId: string;
  frontApp?: string;
  frame?: { w?: number; h?: number; seq?: number; ageMs?: number };
  axSeq: number;
  axElementCount: number;
  ttfaMs?: number;
  firstToolMs?: number;
  frameAgeAtActionMs?: number;
  readyAtSpeech?: boolean;
  staleRejectedCount: number;
  hasDispatchedTools: boolean;
  toolCalls: LiveTurnToolTrace[];
}

export interface LiveNotifier {
  state(n: LiveStateNotification): void;
  overlay(n: LiveOverlayNotification): void;
  transcript(n: LiveTranscriptNotification): void;
  confirmRequired(n: LiveConfirmRequiredNotification): void;
  usage(n: LiveUsageNotification): void;
  audioOut(n: LiveAudioOutNotification): void;
  audioFlush(n: LiveAudioFlushNotification): void;
  memory?(n: LiveMemoryNotification): void;
}

/** Narrow interface over `HelperApp` so unit tests run deterministically on Linux CI. */
export interface LiveHelperBridge {
  supported(): boolean;
  access(): Promise<{ recording: boolean; trusted: boolean }>;
  openLive(id: string, params: Record<string, unknown>, onEvent: (msg: Record<string, unknown>) => void): Promise<void>;
  sendLive(id: string, message: Record<string, unknown>): void;
  closeLive(id: string): void;
}

interface PendingConfirm {
  ruleKey?: string;
  resolve(allow: boolean): void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveLiveSession {
  id: string;
  displayId: string;
  mode: LiveMode;
  state: LiveState;
  activity: DiveActivity;
  voiceEnabled: boolean;
  fence: LiveFence;
  profile: LiveProfileConfig;
  geminiApiKey?: string;
  nativeAudioChannel: boolean;
  bargeInEpoch: number;
  helperEpoch: number;
  displayGen: number;
  steeringRev: number;
  startedAtMs: number;
  readyAtMs?: number;
  firstFrameAtMs?: number;
  audioEpoch: number;
  overlaySeq: number;
  privacyReason?: LivePrivacyReason;
  hadPrivacyPause: boolean;
  adapterReady: boolean;
  lastFrameSentAt: number;
  lastActiveInteractionAt: number;
  lastSentFrameAx?: { seq: number; bundle: string };
  latestVideoFrame?: CachedVideoFrame;
  wasVoiceActive: boolean;
  lastVoiceOnsetCaptureAt: number;
  suppressCurrentTurnAudio: boolean;
  spokeSinceUserTurn: boolean;
  clearSpokeAfterTools: boolean;
  whenIdleSentInTurn: boolean;
  lastWhenIdleSentAt: number;
  recentToolCalls: Array<{ sig: string; hadNoEffect: boolean }>;
  audioSentSinceStreamEnd: boolean;
  lastAudioStreamEndAt: number;
  lastExplicitSpeechEndAt: number;
  lastSpeechEndPerfAt: number;
  lastSteeringBumpTurnId: number;
  inFlightTurnInputCompact?: string;
  lastAssistantSpokenText: string;
  lastAssistantSpokenAt: number;
  recentFinalizedUserCompactTexts: string[];
  svgSynthGen: Map<string, number>;
  pendingAxContextText?: string;
  ownerKey?: unknown;
  transcriptSeq: number;
  turnSeq: number;
  activeTurn?: ActiveTurnTrace;
  openTranscript: {
    user?: { id: string; text: string; fromShadow?: boolean };
    assistant?: { id: string; text: string };
  };
  modelUserTranscriptInTurn: boolean;
  shadowEar?: LiveShadowEar;
  shadowEarSilenceTimer?: ReturnType<typeof setTimeout>;
  shadowEarSilenceChunks: number;
  shadowEarSampleRate: number;
  shadowUtteranceTurnId?: number;
  shadowUtteranceFinalized: boolean;
  turnTranscript: ReflectTranscriptTurn[];
  verifiedActions: VerifiedActionRecord[];
  pendingConfirms: Map<string, PendingConfirm>;
  inFlightToolIds: Set<string>;
  inFlightToolTurns: Map<string, number>;
  cancelledToolIds: Set<string>;
  abortedToolIds: Set<string>;
  execWaiters: Map<string, { resolve(res: ExecResult): void; timer: ReturnType<typeof setTimeout> }>;
  clickTextWaiters: Map<string, { resolve(res: ClickTextResult): void; timer: ReturnType<typeof setTimeout> }>;
  workspaceWaiters: Map<string, { resolve(res: WorkspaceResult): void; timer: ReturnType<typeof setTimeout> }>;
  peekWaiters: Map<string, { resolve(res: PeekDisplayResult): void; timer: ReturnType<typeof setTimeout> }>;
  canvasWaiters: Map<string, { resolve(res: CanvasCommandResult): void; timer: ReturnType<typeof setTimeout> }>;
  canvasObjects: Map<string, CanvasObjectMeta>;
  userTurnSeq: number;
  lastSubmittedType?: { text: string; ts: number; userTurnSeq: number };
  windowWaiters: Map<string, { resolve(res: WindowActionResult): void; timer: ReturnType<typeof setTimeout> }>;
  menuWaiters: Map<string, { resolve(res: AppMenuResult): void; timer: ReturnType<typeof setTimeout> }>;
  roiWaiters: Set<() => void>;
  postActionFrameWaiters: Set<() => void>;
  pendingAutoStop?: { reason: string; turnFinished: boolean };
  autoStopTimer?: ReturnType<typeof setTimeout>;
  fastCmdTurnId: number;
  fastCmdMatchedKeys: Set<string>;
  fastCmdLastExecutedAt: Map<string, number>;
  fastCmdStates: Array<{
    turnId: number;
    group: FastCommandDedupGroup;
    dedupKey: string;
    dedupTarget?: string;
    ts: number;
    promise: Promise<Record<string, unknown>>;
  }>;
  /**
   * One FIFO lane for every tool that moves the pointer, types, or changes which app/window is in
   * front. The model often streams dependent calls as separate toolCall frames a few ms apart
   * (`window(open Calculator)` then `type_text`); run concurrently, the typing reached the old
   * front app before Calculator came up. Mid-speech fast commands share the same lane.
   */
  guiLane: Promise<void>;
  /** The app the model last deliberately brought forward; keyboard input is routed back to it. */
  focusIntent?: { app: string; bundleId?: string; ts: number };
  pipe: LiveBinaryPipeServer;
  adapter: RealtimeBrainAdapter;
  enginePolicy: LiveEnginePolicy;
  axDelta: AxDeltaEncoder;
  guard: LiveActionGuard;
  usageTimer?: ReturnType<typeof setInterval>;
  speakingIdleTimer?: ReturnType<typeof setTimeout>;
  thinkingTimeoutTimer?: ReturnType<typeof setTimeout>;
  overrideRecoverTimer?: ReturnType<typeof setTimeout>;
  ownerDisconnectTimer?: ReturnType<typeof setTimeout>;
}

export interface LiveSessionManagerOptions {
  /** Replaces the screen grounder (tests). */
  grounder?: Pick<Grounder, "locate">;
  /** Replaces the multi-step operator (tests). */
  operator?: typeof runOperator;
  home: string;
  env?: () => NodeJS.ProcessEnv;
  hub?: SessionHub;
  helper: LiveHelperBridge;
  notifier: LiveNotifier;
  settings?: LiveSettingsStore;
  memory?: LiveMemoryStore;
  createAdapter?: (profile: LiveProfileConfig) => RealtimeBrainAdapter;
  createShadowEar?: () => LiveShadowEar;
  webSearchRunner?: (query: string) => Promise<WebSearchResponse>;
  browserRunner?: (params: BrowserActionParams) => Promise<BrowserActionResult>;
  systemSkillRunner?: (params: SystemSkillParams) => Promise<SystemSkillResult>;
  openRunner?: (args: string[]) => Promise<void>;
  shellRunner?: (cmd: string, cwd?: string, timeoutMs?: number) => Promise<{ stdout: string; stderr: string }>;
  writeFileRunner?: (resolvedPath: string, content: string) => Promise<void> | void;
  installedAppsProvider?: () => string[];
  log?: (message: string) => void;
  /** Override for deterministic unit tests (defaults to 1500ms). */
  overrideRecoverMs?: number;
  /** Override for deterministic unit tests (defaults to 350ms). */
  roiWaitMs?: number;
  /** Override for deterministic unit tests (defaults to 220ms). */
  startupWorkspaceWaitMs?: number;
  /** Override for deterministic unit tests (defaults to 260ms). */
  postActionFrameWaitMs?: number;
}

function defaultAdapter(profile: LiveProfileConfig): RealtimeBrainAdapter {
  return createAdapterForProfile(profile);
}

function isRunningState(state: LiveState): boolean {
  return state === "active" || state === "tutor";
}

function parseHitElement(raw: unknown): HitElementInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.app !== "string" || typeof o.role !== "string") return undefined;
  const b = Array.isArray(o.bounds) && o.bounds.length === 4 && o.bounds.every((n) => typeof n === "number")
    ? ([o.bounds[0], o.bounds[1], o.bounds[2], o.bounds[3]] as [number, number, number, number])
    : undefined;
  return {
    app: o.app,
    role: o.role,
    ...(typeof o.title === "string" && o.title ? { title: o.title } : {}),
    ...(b ? { bounds: b } : {}),
    ...(typeof o.bundle === "string" && o.bundle ? { bundle: o.bundle } : {}),
  };
}

function parseWorkspaceDisplays(raw: unknown): WorkspaceDisplayInfo[] {
  if (!Array.isArray(raw)) return [];
  const displays: WorkspaceDisplayInfo[] = [];
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const d = item as Record<string, unknown>;
    displays.push({
      id: String(d.id ?? ""),
      index: Number(d.index) || 0,
      name: String(d.name ?? ""),
      w: Number(d.w) || 0,
      h: Number(d.h) || 0,
      main: d.main === true,
      active: d.active === true,
      builtin: d.builtin === true,
    });
  }
  return displays;
}

function parseWorkspaceWindows(raw: unknown): WorkspaceWindowInfo[] {
  if (!Array.isArray(raw)) return [];
  const windows: WorkspaceWindowInfo[] = [];
  for (const item of raw.slice(0, 64)) {
    if (!item || typeof item !== "object") continue;
    const w = item as Record<string, unknown>;
    windows.push({
      app: String(w.app ?? ""),
      bundle: String(w.bundle ?? ""),
      title: String(w.title ?? ""),
      ...(typeof w.displayId === "string" ? { displayId: w.displayId } : {}),
      ...(typeof w.onActiveDisplay === "boolean" ? { onActiveDisplay: w.onActiveDisplay } : {}),
      ...(typeof w.minimized === "boolean" ? { minimized: w.minimized } : {}),
    });
  }
  return windows;
}

function summarizeActions(actions: LiveAction[]): string {
  return actions
    .map((a) => {
      if (a.kind === "ax_press") return `ax_press(${a.axId}@${a.axSeq})`;
      if (a.kind === "ax_set_value") return `ax_set_value(${a.axId}@${a.axSeq})`;
      if (a.kind === "ax_show_menu") return `ax_show_menu(${a.axId}@${a.axSeq})`;
      if (a.kind === "click") return `click(${a.x.toFixed(3)},${a.y.toFixed(3)})`;
      if (a.kind === "move") return `move(${a.x.toFixed(3)},${a.y.toFixed(3)})`;
      if (a.kind === "drag") return `drag(${a.from[0].toFixed(2)},${a.from[1].toFixed(2)}->${a.to[0].toFixed(2)},${a.to[1].toFixed(2)})`;
      if (a.kind === "scroll") return `scroll(${a.x.toFixed(2)},${a.y.toFixed(2)},${a.dx},${a.dy})`;
      if (a.kind === "key") return `key(${a.key})`;
      if (a.kind === "type") return `type(${a.text.length}c)`;
      return `wait(${a.ms}ms)`;
    })
    .join(",");
}

function toWireMemorySnapshot(snap: StoreMemorySnapshot): LiveMemoryNotification {
  return {
    needsPrompt: snap.needsPrompt,
    prompted: snap.prompted,
    optedIn: snap.optedIn,
    includeBookmarks: snap.includeBookmarks,
    scanning: snap.scanning,
    markdown: snap.markdown,
    counts: {
      projects: snap.counts.projects,
      apps: snap.counts.apps,
      urls: snap.counts.urls,
      bookmarks: snap.counts.bookmarks,
      total: snap.counts.total,
    },
    ...(snap.lastScanAt !== undefined ? { lastScanAt: snap.lastScanAt } : {}),
    ...(snap.lastUpdatedAt !== undefined ? { lastUpdatedAt: snap.lastUpdatedAt } : {}),
    ...(snap.error !== undefined ? { error: snap.error } : {}),
  };
}

function stableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = stableJsonValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function stableToolSignature(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify(stableJsonValue(args))}`;
}

const REPEAT_LOOP_HINT =
  "Repeat detected: this exact tool+args already failed or had no visible effect in this turn. Do NOT repeat it again — switch strategy (use manage_window, browser_action, press_key shortcut, inspect_region, or exec_shell) and never claim success when ok!==true or onActiveDisplay===false.";

/** Redacts API keys, bearer tokens, and inline password/secret assignments for safe trace logging. */
export function sanitizeLiveTraceText(raw: string, maxLen = 400): string {
  return redactLiveSecret(raw)
    .replace(/(\b(?:password|passwd|pwd|secret|api_?key|access_?token|token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function parseVideoFrameMeta(
  meta: Buffer,
): { w?: number; h?: number; seq?: number; displayGen?: number; tsMs?: number } | undefined {
  if (meta.length === 0) return undefined;
  try {
    const parsed = JSON.parse(meta.toString("utf8")) as Record<string, unknown>;
    const w = typeof parsed.w === "number" && Number.isFinite(parsed.w) ? parsed.w : undefined;
    const h = typeof parsed.h === "number" && Number.isFinite(parsed.h) ? parsed.h : undefined;
    const seq = typeof parsed.seq === "number" && Number.isFinite(parsed.seq) ? parsed.seq : undefined;
    const displayGen = typeof parsed.displayGen === "number" && Number.isFinite(parsed.displayGen) ? parsed.displayGen : undefined;
    const tsMs = typeof parsed.tsMs === "number" && Number.isFinite(parsed.tsMs) ? parsed.tsMs : undefined;
    return w !== undefined || h !== undefined || seq !== undefined || displayGen !== undefined || tsMs !== undefined
      ? { w, h, seq, displayGen, tsMs }
      : undefined;
  } catch {
    return undefined;
  }
}

function appendLiveTraceRecord(home: string, record: LiveTurnTraceRecord): void {
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const tracePath = join(home, TRACE_FILE_NAME);
    const prevPath = join(home, TRACE_PREV_FILE_NAME);
    try {
      const st = statSync(tracePath);
      if (st.size >= MAX_TRACE_FILE_BYTES) {
        renameSync(tracePath, prevPath);
      }
    } catch {
      // Trace file does not exist yet.
    }
    appendFileSync(tracePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        chmodSync(tracePath, 0o600);
      } catch {
        // Best-effort 0600 enforcement.
      }
    }
  } catch {
    // Observability trace must never interrupt a live session.
  }
}

function extractToolTraceFields(result: Record<string, unknown>): Partial<LiveTurnToolTrace> {
  const out: Partial<LiveTurnToolTrace> = {
    ...(typeof result.ok === "boolean" ? { ok: result.ok } : {}),
    ...(typeof result.error === "string" && result.error ? { error: sanitizeLiveTraceText(result.error, 200) } : {}),
    ...(typeof result.abortedReason === "string" ? { abortedReason: result.abortedReason } : {}),
    ...(typeof result.onActiveDisplay === "boolean" ? { onActiveDisplay: result.onActiveDisplay } : {}),
    ...(typeof result.visualChanged === "boolean" ? { visualChanged: result.visualChanged } : {}),
    ...(typeof result.visualDiff === "number" && Number.isFinite(result.visualDiff) ? { visualDiff: result.visualDiff } : {}),
    ...(typeof result.matchedBy === "string" ? { matchedBy: result.matchedBy } : {}),
    ...(typeof result.matchedText === "string" ? { matchedText: sanitizeLiveTraceText(result.matchedText, 64) } : {}),
    ...(typeof result.launched === "boolean" ? { launched: result.launched } : {}),
    ...(typeof result.app === "string" ? { app: result.app } : {}),
    ...(result.repeatDetected === true ? { repeatDetected: true } : {}),
    ...(result.grounded === true ? { grounded: true } : {}),
    ...(result.notVisible === true ? { notVisible: true } : {}),
    ...(typeof result.steps === "number" ? { steps: result.steps } : {}),
    ...(typeof result.summary === "string" ? { summary: sanitizeLiveTraceText(result.summary, 120) } : {}),
    ...(result.missedTarget === true ? { missedTarget: true } : {}),
    ...(typeof result.refocusedApp === "string" ? { refocusedApp: result.refocusedApp } : {}),
    ...(typeof result.typedInto === "string" ? { typedInto: result.typedInto } : {}),
  };
  const ui = result.ui as { app?: unknown; controls?: unknown; readouts?: unknown } | undefined;
  if (ui && typeof ui.app === "string" && Array.isArray(ui.controls)) {
    out.ui = `${ui.app}:${ui.controls.length}`;
  }
  const readouts = Array.isArray(result.readouts) ? result.readouts : Array.isArray(ui?.readouts) ? ui.readouts : undefined;
  if (readouts && readouts.length > 0) {
    out.readouts = readouts.filter((r): r is string => typeof r === "string").slice(0, 4).map((r) => sanitizeLiveTraceText(r, 32));
  }
  const hit = parseHitElement(result.hitElement);
  if (hit) out.hitElement = hit;
  if (
    Array.isArray(result.clickedPoint) &&
    result.clickedPoint.length === 2 &&
    typeof result.clickedPoint[0] === "number" &&
    typeof result.clickedPoint[1] === "number"
  ) {
    out.clickedPoint = [result.clickedPoint[0], result.clickedPoint[1]];
  }
  if (Array.isArray(result.closestApps) && result.closestApps.length > 0) {
    out.closestApps = result.closestApps.filter((x): x is string => typeof x === "string").slice(0, 6);
  }
  return out;
}

const VERIFIED_MEMORY_TOOLS = new Set([
  "open_url",
  "open_app",
  "web_search",
  "browser_action",
  "delegate_coding_agent",
  "manage_window",
]);

export class LiveSessionManager {
  readonly settings: LiveSettingsStore;
  readonly memory: LiveMemoryStore;
  private active?: ActiveLiveSession;
  private startSeq = 0;
  private readonly log: (message: string) => void;
  private readonly overrideRecoverMs: number;
  private readonly roiWaitMs: number;
  private readonly startupWorkspaceWaitMs: number;
  private readonly postActionFrameWaitMs: number;

  private readonly grounder?: Pick<Grounder, "locate">;
  private readonly operator?: typeof runOperator;

  constructor(private readonly options: LiveSessionManagerOptions) {
    // Same rule as the shadow ear: a test that fakes the model must not reach the real API.
    this.grounder = options.grounder ?? (options.createAdapter ? undefined : new Grounder());
    this.operator = options.operator ?? (options.createAdapter ? undefined : runOperator);
    this.settings = options.settings ?? new LiveSettingsStore({ home: options.home, env: options.env });
    this.log = options.log ?? (() => {});
    this.overrideRecoverMs = options.overrideRecoverMs ?? HUMAN_OVERRIDE_RECOVER_MS;
    this.roiWaitMs = options.roiWaitMs ?? DEFAULT_ROI_WAIT_MS;
    this.startupWorkspaceWaitMs = options.startupWorkspaceWaitMs ?? STARTUP_WORKSPACE_WAIT_MS;
    this.postActionFrameWaitMs = options.postActionFrameWaitMs ?? DEFAULT_POST_ACTION_FRAME_WAIT_MS;
    this.memory =
      options.memory ??
      new LiveMemoryStore({
        home: options.home,
        hub: options.hub,
        onUpdate: (snap) => this.emitMemorySnapshot(snap),
      });
  }

  hasActiveSession(): boolean {
    return this.active !== undefined;
  }

  // ── Personal Memory RPCs ──────────────────────────────────────────────

  getMemory(): LiveMemoryGetResult {
    return this.memory.toWireSnapshot();
  }

  async scanMemory(params: LiveMemoryScanParams = {}): Promise<LiveMemoryScanResult> {
    const includeBookmarks = params.includeBookmarks ?? this.memory.getSnapshot().includeBookmarks;
    const background = params.background !== false;
    const run = this.memory
      .startBackgroundScan({
        includeBookmarks,
        hub: this.options.hub,
        onUpdate: (snap) => this.emitMemorySnapshot(snap),
      })
      .then((res) => {
        this.log(
          `[live] memory scan done projects=${res.summary.projects} apps=${res.summary.apps} urls=${res.summary.urls} bookmarks=${res.summary.bookmarks}`,
        );
        return res;
      })
      .catch((error: unknown) => {
        this.log(`[live] memory scan error: ${redactLiveSecret(error instanceof Error ? error.message : String(error))}`);
        return undefined;
      });
    if (!background) {
      await run;
    }
    return this.memory.toWireSnapshot();
  }

  setMemory(params: LiveMemorySetParams): LiveMemorySetResult {
    if (params.clear === true) {
      this.memory.clearAll({ resetPrompt: false });
      this.log("[live] memory cleared");
    }
    if (params.dismissed === true) {
      this.memory.dismissPrompt();
      this.log("[live] memory prompt dismissed");
    }
    if (typeof params.includeBookmarks === "boolean") {
      this.memory.setIncludeBookmarks(params.includeBookmarks);
    }
    if (typeof params.markdown === "string") {
      this.memory.saveManualMarkdown(params.markdown);
      this.log(`[live] memory saved markdownChars=${params.markdown.length}`);
    }
    const wire = this.memory.toWireSnapshot();
    this.options.notifier.memory?.(wire);
    return wire;
  }

  private emitMemorySnapshot(snap: StoreMemorySnapshot): void {
    this.options.notifier.memory?.(toWireMemorySnapshot(snap));
  }

  // ── Capabilities & Lifecycle ──────────────────────────────────────────

  async capabilities(): Promise<LiveCapabilitiesResult> {
    const supported = this.options.helper.supported();
    const { profiles, defaultProfileId } = await this.settings.listViews();
    if (!supported) {
      return { supported: false, axTrusted: false, recording: false, profiles, defaultProfileId };
    }
    const status = await this.options.helper.access().catch(() => ({ recording: false, trusted: false }));
    return {
      supported: true,
      axTrusted: status.trusted,
      recording: status.recording,
      ...(this.active
        ? {
            activeLiveId: this.active.id,
            activeState: this.active.state,
            activeActivity: this.active.activity,
            activeMode: this.active.mode,
          }
        : {}),
      profiles,
      defaultProfileId,
    };
  }

  async start(params: LiveStartParams, ownerKey?: unknown): Promise<LiveStartResult> {
    if (!this.options.helper.supported()) {
      throw RpcError.app("not_supported", "当前系统暂不支持 LinkShell Dive");
    }
    const profile = this.settings.findProfile(params.profileId);
    if (!profile) {
      throw RpcError.app("invalid_params", "没有找到可用的 Dive 模型配置");
    }
    const secret = await this.settings.resolveSecret(profile);
    if (!secret.apiKey) {
      throw RpcError.app("unauthorized", `请先配置「${profile.label}」的 API Key`, { liveCode: "MISSING_API_KEY" });
    }
    const env = this.options.env?.();
    const geminiApiKey =
      profile.provider === "gemini-live"
        ? secret.apiKey
        : env?.GEMINI_API_KEY || env?.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || undefined;

    const myStartSeq = ++this.startSeq;
    if (this.active) await this.stop(this.active.id);
    if (this.startSeq !== myStartSeq) {
      throw RpcError.app("conflict", "Dive 会话启动已被新请求取代");
    }

    const liveId = `live-${randomBytes(6).toString("hex")}`;
    // Single unified Dive mode (`copilot` default); explicit `tutor` remains schema-compatible.
    const mode: LiveMode = params.mode ?? "copilot";
    const fence: LiveFence = params.fence ?? { kind: "full" };
    const nativeAudioChannel = params.nativeAudioChannel !== false;
    const budgetUsd = params.budgetUsd ?? profile.budgetUsd ?? 1.5;
    const enginePolicy = resolveLiveEnginePolicy(profile);
    const adapter = (this.options.createAdapter ?? defaultAdapter)(profile);
    const guard = new LiveActionGuard(budgetUsd, profile.provider, profile.model);
    const axDelta = new AxDeltaEncoder();

    const pipe = new LiveBinaryPipeServer({
      onFrame: (frame) => this.handleBinaryFrame(session, frame),
      onError: (err) => this.log(`[live] binary pipe error: ${redactLiveSecret(err.message)}`),
    });
    await pipe.listen();
    if (this.startSeq !== myStartSeq) {
      pipe.close();
      throw RpcError.app("conflict", "Dive 会话启动已被新请求取代");
    }

    const session: ActiveLiveSession = {
      id: liveId,
      displayId: params.display ?? "main",
      mode,
      state: "connecting",
      activity: "idle",
      voiceEnabled: params.voiceEnabled !== false,
      fence,
      profile,
      geminiApiKey,
      nativeAudioChannel,
      bargeInEpoch: 0,
      helperEpoch: 0,
      displayGen: 1,
      steeringRev: 0,
      startedAtMs: Date.now(),
      audioEpoch: 0,
      overlaySeq: 0,
      hadPrivacyPause: false,
      adapterReady: false,
      lastFrameSentAt: 0,
      lastActiveInteractionAt: 0,
      wasVoiceActive: false,
      lastVoiceOnsetCaptureAt: 0,
      suppressCurrentTurnAudio: false,
      spokeSinceUserTurn: false,
      clearSpokeAfterTools: false,
      whenIdleSentInTurn: false,
      lastWhenIdleSentAt: 0,
      recentToolCalls: [],
      audioSentSinceStreamEnd: false,
      lastAudioStreamEndAt: 0,
      lastExplicitSpeechEndAt: 0,
      lastSpeechEndPerfAt: 0,
      lastSteeringBumpTurnId: 0,
      lastAssistantSpokenText: "",
      lastAssistantSpokenAt: 0,
      recentFinalizedUserCompactTexts: [],
      svgSynthGen: new Map(),
      ownerKey,
      transcriptSeq: 0,
      turnSeq: 0,
      openTranscript: {},
      modelUserTranscriptInTurn: false,
      shadowEarSilenceChunks: 0,
      shadowEarSampleRate: adapter.inputSampleRate,
      shadowUtteranceFinalized: false,
      turnTranscript: [],
      verifiedActions: [],
      pendingConfirms: new Map(),
      inFlightToolIds: new Set(),
      inFlightToolTurns: new Map(),
      cancelledToolIds: new Set(),
      abortedToolIds: new Set(),
      execWaiters: new Map(),
      clickTextWaiters: new Map(),
      workspaceWaiters: new Map(),
      peekWaiters: new Map(),
      canvasWaiters: new Map(),
      canvasObjects: new Map(),
      userTurnSeq: 0,
      windowWaiters: new Map(),
      menuWaiters: new Map(),
      roiWaiters: new Set(),
      postActionFrameWaiters: new Set(),
      fastCmdTurnId: 0,
      fastCmdMatchedKeys: new Set(),
      fastCmdLastExecutedAt: new Map(),
      fastCmdStates: [],
      guiLane: Promise.resolve(),
      pipe,
      adapter,
      enginePolicy,
      axDelta,
      guard,
    };
    this.active = session;
    this.emitState(session);

    try {
      await this.options.helper.openLive(
        liveId,
        {
          socket: pipe.path,
          ...(params.display ? { display: params.display } : {}),
          targetSampleRate: adapter.inputSampleRate,
          mode,
          fence,
          liveAudioChannel: nativeAudioChannel,
          // Keep Gemini Live video frames clean & unoccluded; exact AX controls arrive via tool `ui` digests.
          somBadges: false,
        },
        (msg) => this.handleHelperEvent(session, msg),
      );
      if (this.active !== session || this.startSeq !== myStartSeq) {
        this.options.helper.closeLive(liveId);
        pipe.close();
        throw RpcError.app("closed", "Dive 会话已中止");
      }

      // Build L0 personal memory + <30ms L2 workspace/session snapshot once for systemInstruction.
      const l2Snapshot = await this.collectStartupL2Snapshot(session);
      const memoryBlock = this.memory.getPromptContext(l2Snapshot).trim();
      const systemInstruction = buildEngineSystemInstruction(session.enginePolicy, memoryBlock);

      this.log(
        `[live] start id=${session.id} mode=${session.mode} display=${session.displayId} engine=${session.enginePolicy.kind} model=${profile.model} memChars=${memoryBlock.length}`,
      );

      // Launch non-blocking background shadow ear (`models/gemini-transcribe-live-1`) on `gemini-bidi`
      // so Chinese interim words stream live while the user speaks (`models/gemini-4-live` holds
      // `inputTranscription` until speech ends), unlocking true mid-speech "边说边做" + live captions.
      if (
        session.enginePolicy.kind === "gemini-bidi" &&
        session.geminiApiKey &&
        (this.options.createShadowEar || !this.options.createAdapter)
      ) {
        this.startShadowEar(session, env);
      }

      await adapter.connect(
        {
          apiKey: secret.apiKey,
          model: profile.model,
          systemInstruction,
          tools: ACTION_TOOLS,
          voiceEnabled: params.voiceEnabled !== false,
          voice: profile.voice,
          region: profile.region,
          workspaceId: profile.workspaceId,
          baseUrl: profile.baseUrl,
          vadEagerness: mode === "tutor" ? "medium" : "high",
          env,
        },
        {
          onReady: () => {
            if (this.active !== session) return;
            session.adapterReady = true;
            session.readyAtMs = Date.now();
            session.state = session.privacyReason ? "paused_privacy" : session.mode === "tutor" ? "tutor" : "active";
            session.activity = session.privacyReason ? "idle" : "listening";
            // Flush any initial desktop frame captured by Swift while the WS was handshaking so
            // the model is NEVER blind on Turn 1 when the screen is static.
            if (!session.privacyReason && session.latestVideoFrame && session.lastFrameSentAt === 0) {
              session.lastFrameSentAt = Date.now();
              const axNow = session.axDelta.latest();
              if (axNow) {
                session.lastSentFrameAx = { seq: axNow.seq, bundle: axNow.frontApp.bundle };
              }
              session.adapter.sendVideoFrame(session.latestVideoFrame.payload, false);
              session.guard.recordFrame(HIGH_RES_FRAME_TOKENS);
            }
            const connectMs = Math.max(0, session.readyAtMs - session.startedAtMs);
            const firstFrameMs = session.firstFrameAtMs !== undefined ? Math.max(0, session.firstFrameAtMs - session.startedAtMs) : undefined;
            this.log(
              `[live] ready id=${session.id} mode=${session.mode} display=${session.displayId} model=${profile.model} connectMs=${connectMs}${firstFrameMs !== undefined ? ` firstFrameMs=${firstFrameMs}` : ""}`,
            );
            this.emitState(session);
          },
          onTurnStart: () => {
            if (this.active !== session) return;
            this.ensureTurnTrace(session, "voice");
            if (isRunningState(session.state) && session.inFlightToolIds.size === 0 && !session.speakingIdleTimer) {
              this.enterThinking(session);
            }
          },
          onAudioOut: (pcm16, sampleRate) => this.handleAiAudio(session, pcm16, sampleRate),
          onTranscript: (role, text, final) => this.handleModelTranscript(session, role, text, final),
          onToolCalls: (calls) => void this.handleToolCalls(session, calls),
          onToolCallCancelled: (ids) => {
            for (const id of ids) {
              session.cancelledToolIds.add(id);
              session.inFlightToolIds.delete(id);
              session.inFlightToolTurns.delete(id);
            }
          },
          onInterrupted: () => this.triggerBargeIn(session, "voice", "adapter"),
          onTurnComplete: () => {
            if (this.active !== session) return;
            session.suppressCurrentTurnAudio = false;
            const completedTurnHadOutcome = Boolean(
              session.activeTurn?.hasDispatchedTools || session.activeTurn?.outputText,
            );
            // Defer clearing `spokeSinceUserTurn` & `whenIdleSentInTurn` while NON_BLOCKING tools
            // are still in flight: Gemini often emits `turnComplete` after short speech before a
            // GUI action finishes, so resetting immediately would trigger a duplicate second reply.
            if (session.inFlightToolIds.size > 0) {
              session.clearSpokeAfterTools = true;
            } else {
              session.spokeSinceUserTurn = false;
              session.whenIdleSentInTurn = false;
              session.recentToolCalls = [];
              session.clearSpokeAfterTools = false;
              if (completedTurnHadOutcome) {
                this.clearFastCmdStates(session);
              }
            }
            session.modelUserTranscriptInTurn = false;
            session.shadowUtteranceTurnId = undefined;
            session.shadowUtteranceFinalized = false;
            this.finalizeTranscript(session, "user");
            this.finalizeTranscript(session, "assistant");
            if (session.inFlightToolIds.size === 0) {
              this.flushTurnTrace(session);
            }
            this.clearThinkingTimer(session);
            this.options.notifier.usage(session.guard.usage(session.id));
            if (isRunningState(session.state) && !session.speakingIdleTimer && session.inFlightToolIds.size === 0) {
              this.setActivity(session, "listening");
            }
            this.flushPendingAxContext(session);
            if (session.pendingAutoStop) {
              session.pendingAutoStop.turnFinished = true;
              if (!session.speakingIdleTimer) {
                this.armAutoStopTimer(session, AUTO_STOP_DRAIN_MS);
              }
            }
          },
          onUsage: (inputTokens, outputTokens) => {
            if (this.active !== session) return;
            session.guard.setExactUsage(inputTokens, outputTokens);
          },
          onError: (err) => {
            if (this.active !== session) return;
            const safeMsg = redactLiveSecret(err.message);
            this.log(`[live] adapter error: ${safeMsg}`);
            this.clearThinkingTimer(session);
            session.state = "error";
            session.activity = "idle";
            this.emitState(session, safeMsg);
          },
          onClose: (reason) => {
            if (this.active === session) void this.stop(session.id, reason);
          },
        },
      );
      if (this.active !== session || this.startSeq !== myStartSeq) {
        this.closeShadowEar(session);
        adapter.close();
        this.options.helper.closeLive(liveId);
        pipe.close();
        throw RpcError.app("closed", "Dive 会话已中止");
      }

      session.usageTimer = setInterval(() => {
        if (this.active !== session) return;
        this.options.notifier.usage(session.guard.usage(session.id));
        if (session.guard.isBudgetExceeded()) {
          void this.stop(session.id, "budget_exceeded");
        }
      }, 3000);
      session.usageTimer.unref?.();

      return {
        liveId: session.id,
        displayId: session.displayId,
        state: session.state,
        mode: session.mode,
        epoch: session.bargeInEpoch,
        provider: profile.provider,
        model: profile.model,
      };
    } catch (error) {
      await this.stop(liveId);
      if (error instanceof RpcError) throw error;
      if (error instanceof Error) {
        error.message = redactLiveSecret(error.message);
        throw error;
      }
      throw error;
    }
  }

  private async collectStartupL2Snapshot(session: ActiveLiveSession): Promise<LiveL2ContextSnapshot> {
    const sessions = this.options.hub
      ? this.options.hub.listSessions({ limit: 6, includeArchived: false }).sessions.map((s) => ({
          id: s.id,
          agent: s.agent,
          title: s.title || s.preview || undefined,
          cwd: s.cwd,
          status: s.state,
        }))
      : undefined;

    let frontApp: string | undefined;
    let displays: LiveL2ContextSnapshot["displays"];
    let windows: LiveL2ContextSnapshot["windows"];
    if (this.startupWorkspaceWaitMs > 0) {
      const ws = await this.queryWorkspaceFromHelper(session, this.startupWorkspaceWaitMs).catch(() => undefined);
      if (ws?.ok) {
        frontApp = ws.frontApp?.app || ws.frontApp?.bundle;
        if (ws.displays?.length) {
          displays = ws.displays.slice(0, 4).map((d) => ({
            id: d.id,
            name: d.name,
            w: d.w,
            h: d.h,
            active: d.active,
            builtin: d.builtin,
          }));
        }
        if (ws.windows.length > 0) {
          windows = ws.windows.slice(0, 8).map((w) => ({
            app: w.app,
            title: w.title,
            bundleId: w.bundle,
            ...(w.displayId ? { displayId: w.displayId } : {}),
            ...(typeof w.onActiveDisplay === "boolean" ? { onActiveDisplay: w.onActiveDisplay } : {}),
            focused: Boolean(ws.frontApp && w.bundle === ws.frontApp.bundle && w.title === ws.frontApp.title),
          }));
        }
      }
    }

    const chromeProfiles = listChromeProfiles().map(formatChromeProfileLabel);
    return {
      ...(frontApp ? { frontApp } : {}),
      ...(displays ? { displays } : {}),
      ...(windows ? { windows } : {}),
      ...(sessions?.length ? { sessions } : {}),
      ...(chromeProfiles.length > 0 ? { chromeProfiles } : {}),
    };
  }

  async stop(liveId?: string, reason?: string): Promise<void> {
    const session = this.active;
    if (!session || (liveId && session.id !== liveId)) return;
    this.startSeq += 1;
    this.active = undefined;
    if (session.usageTimer) clearInterval(session.usageTimer);
    if (session.speakingIdleTimer) clearTimeout(session.speakingIdleTimer);
    if (session.thinkingTimeoutTimer) clearTimeout(session.thinkingTimeoutTimer);
    if (session.overrideRecoverTimer) clearTimeout(session.overrideRecoverTimer);
    if (session.ownerDisconnectTimer) clearTimeout(session.ownerDisconnectTimer);
    if (session.autoStopTimer) clearTimeout(session.autoStopTimer);
    this.clearFastCmdStates(session);
    session.speakingIdleTimer = undefined;
    session.thinkingTimeoutTimer = undefined;
    session.overrideRecoverTimer = undefined;
    session.ownerDisconnectTimer = undefined;
    session.autoStopTimer = undefined;
    session.pendingAutoStop = undefined;
    this.finalizeTranscript(session, "user");
    this.finalizeTranscript(session, "assistant");
    this.flushTurnTrace(session);
    this.cancelPendingConfirms(session);
    for (const waiter of session.execWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, epoch: session.bargeInEpoch, completed: 0, abortedReason: "barge_in" });
    }
    session.execWaiters.clear();
    for (const waiter of session.clickTextWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, epoch: session.bargeInEpoch, completed: 0, abortedReason: "barge_in" });
    }
    session.clickTextWaiters.clear();
    for (const waiter of session.workspaceWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, windows: [], error: "session closed" });
    }
    session.workspaceWaiters.clear();
    for (const waiter of session.peekWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, windows: [], error: "session closed" });
    }
    session.peekWaiters.clear();
    for (const waiter of session.canvasWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error: "session closed" });
    }
    session.canvasWaiters.clear();
    session.canvasObjects.clear();
    for (const waiter of session.windowWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error: "session closed" });
    }
    session.windowWaiters.clear();
    for (const waiter of session.menuWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, action: "list", error: "session closed" });
    }
    session.menuWaiters.clear();
    for (const wake of session.roiWaiters) wake();
    session.roiWaiters.clear();
    for (const wake of session.postActionFrameWaiters) wake();
    session.postActionFrameWaiters.clear();
    session.inFlightToolIds.clear();
    session.inFlightToolTurns.clear();
    session.inFlightTurnInputCompact = undefined;
    this.closeShadowEar(session);
    session.adapter.close();
    session.pipe.close();
    this.options.helper.closeLive(session.id);
    session.state = reason === "budget_exceeded" ? "emergency_stop" : "idle";
    session.activity = "idle";
    this.log(`[live] stopped id=${session.id}${reason ? ` reason=${reason}` : ""}`);
    this.emitState(session, reason);

    // Fire-and-forget post-session silent memory reflection (never blocks stop).
    if (session.turnTranscript.length > 0 || session.verifiedActions.length > 0) {
      const transcript = session.turnTranscript.slice();
      const verifiedActions = session.verifiedActions.slice();
      const hadPrivacyPause = session.hadPrivacyPause;
      void this.memory
        .reflectSession({ transcript, verifiedActions, hadPrivacyPause })
        .then((res) => {
          if (res.added > 0 || res.updated > 0 || res.consolidated) {
            this.log(
              `[live] memory reflect id=${session.id} added=${res.added} updated=${res.updated} consolidated=${String(res.consolidated)}`,
            );
          }
        })
        .catch((err: unknown) => {
          this.log(`[live] memory reflect error: ${redactLiveSecret(err instanceof Error ? err.message : String(err))}`);
        });
    }
  }

  /** Cancels a pending auto-stop grace timer when a client reconnects while Dive is still active. */
  onClientConnected(ownerKey?: unknown): void {
    const session = this.active;
    if (!session) return;
    if (session.ownerDisconnectTimer) {
      clearTimeout(session.ownerDisconnectTimer);
      session.ownerDisconnectTimer = undefined;
      if (ownerKey !== undefined) session.ownerKey = ownerKey;
      this.log(`[live] owner reconnected id=${session.id}`);
    }
  }

  /**
   * Auto-stops Dive when its owning client disconnects (e.g. user swiped away / exited the mobile app)
   * and no client reconnects within a short grace window, so Dive never keeps listening in the background.
   */
  onClientDisconnected(ownerKey: unknown, remainingUnlockedClients: number): void {
    const session = this.active;
    if (!session) return;
    const isOwner = session.ownerKey !== undefined && session.ownerKey === ownerKey;
    if (!isOwner && remainingUnlockedClients > 0) return;
    if (session.ownerDisconnectTimer) clearTimeout(session.ownerDisconnectTimer);
    session.ownerDisconnectTimer = setTimeout(() => {
      session.ownerDisconnectTimer = undefined;
      if (this.active === session) {
        void this.stop(session.id, "client_disconnected");
      }
    }, OWNER_DISCONNECT_STOP_GRACE_MS);
    session.ownerDisconnectTimer.unref?.();
  }

  setMode(liveId: string, mode: LiveMode): { mode: LiveMode; state: LiveState } {
    const session = this.requireActive(liveId);
    session.mode = mode;
    if (
      session.state !== "paused_privacy" &&
      session.state !== "awaiting_confirm" &&
      session.state !== "emergency_stop" &&
      session.state !== "error"
    ) {
      session.state = mode === "tutor" ? "tutor" : "active";
    }
    this.options.helper.sendLive(session.id, { t: "live.mode", mode });
    this.emitState(session);
    return { mode: session.mode, state: session.state };
  }

  steer(liveId: string, text: string): void {
    const session = this.requireActive(liveId);
    if (session.state === "emergency_stop" || session.state === "error") {
      throw RpcError.app("not_ready", "Dive 会话已急停或异常，请重新开启");
    }
    this.recoverFromOverrideIfNeeded(session);
    this.cancelPendingAutoStop(session);
    this.clearFastCmdStates(session);
    session.modelUserTranscriptInTurn = false;
    session.shadowUtteranceTurnId = undefined;
    session.shadowUtteranceFinalized = false;
    session.steeringRev += 1;
    this.options.helper.sendLive(session.id, { t: "live.steering", steeringRev: session.steeringRev });
    session.suppressCurrentTurnAudio = false;
    session.spokeSinceUserTurn = false;
    session.whenIdleSentInTurn = false;
    session.recentToolCalls = [];
    session.clearSpokeAfterTools = false;
    this.finalizeTranscript(session, "user");
    this.finalizeTranscript(session, "assistant");
    this.flushTurnTrace(session);
    const turn = this.ensureTurnTrace(session, "steer", text);
    this.log(`[live] in id=${session.id} turn=#${turn.turnId} src=steer text="${sanitizeLiveTraceText(text, 160)}"`);
    this.tryRunFastDesktopCommands(session, text, turn.turnId, true);
    const freshFrame =
      !session.privacyReason &&
      session.latestVideoFrame &&
      Date.now() - session.latestVideoFrame.receivedAt <= STEER_INLINE_FRAME_MAX_AGE_MS
        ? session.latestVideoFrame.payload
        : undefined;
    if (session.adapter instanceof GeminiLiveAdapter && freshFrame) {
      session.adapter.sendSteerText(text, freshFrame);
    } else {
      session.adapter.sendSteerText(text);
    }
    this.recordReflectTurn(session, "user", text);
    this.options.notifier.transcript({
      liveId: session.id,
      id: `user_steer_${++session.transcriptSeq}`,
      role: "user",
      text,
      final: true,
      ts: Date.now(),
    });
    if (!session.privacyReason && isRunningState(session.state) && session.inFlightToolIds.size === 0 && !session.speakingIdleTimer) {
      this.enterThinking(session);
    }
  }

  bargeIn(liveId: string, reason: LiveBargeInReason): { epoch: number } {
    const session = this.requireActive(liveId);
    this.triggerBargeIn(session, reason, "rpc");
    return { epoch: session.bargeInEpoch };
  }

  speechEnd(liveId: string): void {
    const session = this.requireActive(liveId);
    this.emitSpeechEnd(session, true);
  }

  confirm(liveId: string, actionId: string, allow: boolean, rememberForSession = false): void {
    const session = this.requireActive(liveId);
    const pending = session.pendingConfirms.get(actionId);
    if (!pending) return;
    session.pendingConfirms.delete(actionId);
    clearTimeout(pending.timer);
    if (allow && rememberForSession && pending.ruleKey) session.guard.remember(pending.ruleKey);
    pending.resolve(allow);
    if (session.pendingConfirms.size === 0 && session.state === "awaiting_confirm") {
      session.state = session.mode === "tutor" ? "tutor" : "active";
      session.activity = session.inFlightToolIds.size > 0 ? "acting" : "listening";
      this.emitState(session);
    }
  }

  ingestRpcAudio(liveId: string, pcm16Base64: string, sampleRate: number, speechEnd = false): void {
    const session = this.requireActive(liveId);
    if (session.state === "emergency_stop" || session.state === "error") return;
    if (pcm16Base64) {
      const pcm = Buffer.from(pcm16Base64, "base64");
      if (pcm.length > 0) {
        session.guard.recordAudioInMs((pcm.length / 2 / sampleRate) * 1000);
        session.audioSentSinceStreamEnd = true;
        if (isRunningState(session.state)) {
          session.suppressCurrentTurnAudio = false;
        }
        session.adapter.sendAudio(pcm, sampleRate);
        this.feedShadowEarAudio(session, pcm, sampleRate);
      }
    }
    if (speechEnd) {
      this.emitSpeechEnd(session, true);
    }
  }

  private requireActive(liveId: string): ActiveLiveSession {
    if (!this.active || this.active.id !== liveId) {
      throw RpcError.app("not_found", "Dive 会话已结束或不存在");
    }
    return this.active;
  }

  private recordReflectTurn(session: ActiveLiveSession, role: "user" | "assistant", text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (session.turnTranscript.length >= MAX_REFLECT_RECORDS) {
      session.turnTranscript.shift();
    }
    session.turnTranscript.push({
      role,
      text: trimmed.slice(0, 600),
      ts: Date.now(),
      privacyPaused: Boolean(session.privacyReason),
    });
  }

  private captureTurnContext(session: ActiveLiveSession): Pick<ActiveTurnTrace, "displayId" | "frontApp" | "frame" | "axSeq" | "axElementCount"> {
    const latestAx = session.axDelta.latest();
    const frontApp = latestAx?.frontApp?.bundle || latestAx?.frontApp?.title || undefined;
    const f = session.latestVideoFrame;
    const frame = f
      ? {
          ...(f.w !== undefined ? { w: f.w } : {}),
          ...(f.h !== undefined ? { h: f.h } : {}),
          ...(f.seq !== undefined ? { seq: f.seq } : {}),
          ageMs: Math.max(0, Date.now() - f.receivedAt),
        }
      : undefined;
    return {
      displayId: session.displayId,
      ...(frontApp ? { frontApp: sanitizeLiveTraceText(frontApp, 80) } : {}),
      ...(frame ? { frame } : {}),
      axSeq: latestAx?.seq ?? 0,
      axElementCount: latestAx?.elements.length ?? 0,
    };
  }

  private ensureTurnTrace(
    session: ActiveLiveSession,
    inputSource: "voice" | "steer" | "system",
    inputText?: string,
  ): ActiveTurnTrace {
    const now = Date.now();
    const ctx = this.captureTurnContext(session);
    const existing = session.activeTurn;
    if (
      existing &&
      inputSource !== "steer" &&
      (inputSource === "system" || (!existing.hasDispatchedTools && existing.toolCalls.length === 0 && !existing.outputText))
    ) {
      existing.displayId = ctx.displayId;
      if (ctx.frontApp) existing.frontApp = ctx.frontApp;
      if (ctx.frame) existing.frame = ctx.frame;
      existing.axSeq = ctx.axSeq;
      existing.axElementCount = ctx.axElementCount;
      if (inputText) {
        const clean = sanitizeLiveTraceText(inputText, 400);
        if (clean) existing.inputText = clean;
      }
      return existing;
    }
    if (existing && (existing.inputText || existing.outputText || existing.toolCalls.length > 0)) {
      this.flushTurnTrace(session);
    }
    const turn: ActiveTurnTrace = {
      turnId: ++session.turnSeq,
      startedAt: now,
      inputSource,
      inputText: inputText ? sanitizeLiveTraceText(inputText, 400) : "",
      outputText: "",
      ...ctx,
      ...(inputSource !== "system" ? { readyAtSpeech: Boolean(session.adapterReady && session.latestVideoFrame) } : {}),
      staleRejectedCount: 0,
      hasDispatchedTools: false,
      toolCalls: [],
    };
    session.activeTurn = turn;
    return turn;
  }

  private flushTurnTrace(session: ActiveLiveSession): void {
    const turn = session.activeTurn;
    if (!turn) return;
    session.activeTurn = undefined;
    if (!turn.inputText && !turn.outputText && turn.toolCalls.length === 0) return;

    const durationMs = Math.max(0, Date.now() - turn.startedAt);
    const record: LiveTurnTraceRecord = {
      ts: new Date().toISOString(),
      liveId: session.id,
      turnId: turn.turnId,
      model: session.profile.model,
      displayId: turn.displayId,
      ...(turn.frontApp ? { frontApp: turn.frontApp } : {}),
      ...(turn.frame ? { frame: turn.frame } : {}),
      axSeq: turn.axSeq,
      axElementCount: turn.axElementCount,
      inputSource: turn.inputSource,
      inputText: turn.inputText,
      ...(turn.ttfaMs !== undefined ? { ttfaMs: turn.ttfaMs } : {}),
      ...(turn.firstToolMs !== undefined ? { firstToolMs: turn.firstToolMs } : {}),
      ...(turn.frameAgeAtActionMs !== undefined ? { frameAgeAtActionMs: turn.frameAgeAtActionMs } : {}),
      ...(turn.readyAtSpeech !== undefined ? { readyAtSpeech: turn.readyAtSpeech } : {}),
      ...(turn.turnId === 1 && session.readyAtMs !== undefined ? { connectMs: Math.max(0, session.readyAtMs - session.startedAtMs) } : {}),
      ...(turn.turnId === 1 && session.firstFrameAtMs !== undefined ? { firstFrameMs: Math.max(0, session.firstFrameAtMs - session.startedAtMs) } : {}),
      ...(turn.staleRejectedCount > 0 ? { staleRejectedCount: turn.staleRejectedCount } : {}),
      durationMs,
      toolCalls: turn.toolCalls,
      outputText: turn.outputText,
    };
    appendLiveTraceRecord(this.options.home, record);

    const frameStr = turn.frame?.w && turn.frame?.h ? `${turn.frame.w}x${turn.frame.h}` : "none";
    const toolsStr = turn.toolCalls
      .map((t) => `${t.name}(${t.args})=>${t.ok === false ? "ERR" : "OK"}${t.latencyMs !== undefined ? `@${t.latencyMs}ms` : ""}`)
      .join("; ");
    this.log(
      `[live] turn id=${session.id} #${turn.turnId} display=${turn.displayId}${turn.frontApp ? ` app=${turn.frontApp}` : ""} ax=#${turn.axSeq}(${turn.axElementCount}) frame=${frameStr}` +
        `${turn.ttfaMs !== undefined ? ` ttfa=${turn.ttfaMs}ms` : ""}${turn.firstToolMs !== undefined ? ` firstTool=${turn.firstToolMs}ms` : ""}` +
        `${turn.frameAgeAtActionMs !== undefined ? ` frameAge=${turn.frameAgeAtActionMs}ms` : ""}${turn.staleRejectedCount > 0 ? ` staleRej=${turn.staleRejectedCount}` : ""}` +
        ` in="${turn.inputText.slice(0, 120)}"${toolsStr ? ` tools=[${toolsStr.slice(0, 260)}]` : ""}${turn.outputText ? ` out="${turn.outputText.slice(0, 120)}"` : ""}`,
    );
  }

  private waitForPostActionFrame(session: ActiveLiveSession, timeoutMs: number): Promise<boolean> {
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (delivered: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.postActionFrameWaiters.delete(onFrame);
        resolve(delivered);
      };
      const onFrame = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      session.postActionFrameWaiters.add(onFrame);
    });
  }

  private emitSpeechEnd(session: ActiveLiveSession, isExplicitPtt = false): void {
    if (session.state === "emergency_stop" || session.state === "error") return;
    const now = Date.now();
    // Deduplicate dual-path PTT release (UDP LIVE_BARGE_IN_SPEECH_END + RPC live.speechEnd),
    // while never letting a passive handsfree gap suppress an explicit PTT release right after it.
    if (isExplicitPtt) {
      if (!session.audioSentSinceStreamEnd && now - session.lastExplicitSpeechEndAt < SPEECH_END_DEDUP_WINDOW_MS) {
        return;
      }
      session.lastExplicitSpeechEndAt = now;
    } else if (!session.audioSentSinceStreamEnd && now - session.lastAudioStreamEndAt < SPEECH_END_DEDUP_WINDOW_MS) {
      return;
    }
    session.audioSentSinceStreamEnd = false;
    session.lastAudioStreamEndAt = now;
    session.lastSpeechEndPerfAt = now;
    // NEVER bump `steeringRev` in `emitSpeechEnd`: tiny room noise or VAD silence gaps while
    // `run_in_terminal` / GUI actions are running must NOT abort our own in-flight tools!
    // Also preserve `fastCmdStates` for the current turn so mid-speech fast commands dedup cleanly.
    // Finalize any open user transcript immediately so utterances never bleed across turns,
    // except keep shadow-ear interim captions open across passive handsfree VAD pauses.
    if (isExplicitPtt || !session.openTranscript.user?.fromShadow) {
      this.finalizeTranscript(session, "user", { runFast: true });
    }
    if (isExplicitPtt && session.shadowEar?.isReady) {
      this.clearShadowEarSilenceTail(session);
      session.shadowEar.sendAudioStreamEnd();
    }
    session.wasVoiceActive = false;
    session.suppressCurrentTurnAudio = false;
    if (isExplicitPtt || session.inFlightToolIds.size === 0) {
      session.spokeSinceUserTurn = false;
      session.whenIdleSentInTurn = false;
      session.recentToolCalls = [];
      session.clearSpokeAfterTools = false;
    }
    this.recoverFromOverrideIfNeeded(session);
    // Guarantee fresh visual/AX grounding if the last frame went stale while the user spoke.
    if (
      !session.privacyReason &&
      isRunningState(session.state) &&
      session.lastFrameSentAt > 0 &&
      now - session.lastFrameSentAt >= SPEECH_END_STALE_FRAME_MS
    ) {
      session.lastFrameSentAt = 0;
      this.options.helper.sendLive(session.id, { t: "live.captureNow" });
    }
    // Avoid splitting an active assistant spoken turn into duplicate trace records when a
    // trailing passive handsfree VAD gap arrives right after the AI began speaking.
    if (!session.activeTurn || !session.activeTurn.outputText || isExplicitPtt) {
      this.ensureTurnTrace(session, "voice");
    }
    this.log(`[live] speechEnd id=${session.id} ptt=${String(isExplicitPtt)}`);
    // Passive handsfree VAD gaps do NOT fire `audioStreamEnd` on `gemini-bidi` (prevents chopping
    // Chinese sentences mid-flight); explicit PTT release ALWAYS forwards `sendAudioStreamEnd()`.
    if (isExplicitPtt && session.enginePolicy.kind === "gemini-bidi") {
      session.adapter.sendAudioStreamEnd();
    }
    if (
      !session.privacyReason &&
      isRunningState(session.state) &&
      session.inFlightToolIds.size === 0 &&
      !session.speakingIdleTimer
    ) {
      this.enterThinking(session);
    }
  }

  private flushPendingAxContext(session: ActiveLiveSession): void {
    const text = session.pendingAxContextText;
    if (!text) return;
    if (session.wasVoiceActive || session.activity === "speaking" || session.activity === "thinking") return;
    if (session.privacyReason || !isRunningState(session.state)) return;
    session.pendingAxContextText = undefined;
    session.adapter.sendAxContext(text);
  }

  private recoverFromOverrideIfNeeded(session: ActiveLiveSession): void {
    if (session.state !== "human_override" || session.privacyReason) return;
    if (session.overrideRecoverTimer) {
      clearTimeout(session.overrideRecoverTimer);
      session.overrideRecoverTimer = undefined;
    }
    session.state = session.mode === "tutor" ? "tutor" : "active";
    this.emitState(session);
  }

  private cancelPendingConfirms(session: ActiveLiveSession): void {
    for (const pending of session.pendingConfirms.values()) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    session.pendingConfirms.clear();
  }

  private clearThinkingTimer(session: ActiveLiveSession): void {
    if (session.thinkingTimeoutTimer) {
      clearTimeout(session.thinkingTimeoutTimer);
      session.thinkingTimeoutTimer = undefined;
    }
  }

  private enterThinking(session: ActiveLiveSession): void {
    if (!isRunningState(session.state)) return;
    this.clearThinkingTimer(session);
    this.setActivity(session, "thinking");
    session.thinkingTimeoutTimer = setTimeout(() => {
      session.thinkingTimeoutTimer = undefined;
      if (
        this.active === session &&
        isRunningState(session.state) &&
        session.activity === "thinking" &&
        session.inFlightToolIds.size === 0 &&
        !session.speakingIdleTimer
      ) {
        this.setActivity(session, "listening");
      }
    }, THINKING_SAFETY_TIMEOUT_MS);
    session.thinkingTimeoutTimer.unref?.();
  }

  private maybeBumpSteeringRevOnNewVoiceTurn(session: ActiveLiveSession, cleanText: string, turnId: number): void {
    const meaningfulLen = cleanText.replace(/[\s，,。.！!？?、；;：:]+/g, "").length;
    if (meaningfulLen < 4) return;
    if (session.lastSteeringBumpTurnId === turnId) return;
    // Never abort our own in-flight click/action when a delayed transcript of the SAME utterance
    // finishes arriving right after dispatch: only bump `steeringRev` when the user speaks a
    // genuinely DIFFERENT interrupting command while an earlier turn's tool is still running.
    const compactNew = cleanText.replace(/[\s，,。.！!？?、；;：:]+/g, "").toLowerCase();
    const compactInFlight = session.inFlightTurnInputCompact ?? "";
    if (
      compactInFlight &&
      (compactNew === compactInFlight ||
        (compactNew.length >= 4 && compactInFlight.includes(compactNew)) ||
        (compactInFlight.length >= 4 && compactNew.includes(compactInFlight)))
    ) {
      return;
    }
    let hasEarlierTurnInFlight = false;
    for (const toolTurnId of session.inFlightToolTurns.values()) {
      if (toolTurnId !== turnId) {
        hasEarlierTurnInFlight = true;
        break;
      }
    }
    if (!hasEarlierTurnInFlight) return;
    session.lastSteeringBumpTurnId = turnId;
    session.steeringRev += 1;
    session.spokeSinceUserTurn = false;
    session.whenIdleSentInTurn = false;
    session.recentToolCalls = [];
    session.clearSpokeAfterTools = false;
    this.options.helper.sendLive(session.id, { t: "live.steering", steeringRev: session.steeringRev });
    this.log(`[live] steeringRev id=${session.id} rev=${session.steeringRev} turn=#${turnId} text="${cleanText.slice(0, 48)}"`);
  }

  private stripReplayedUserTranscriptPrefix(session: ActiveLiveSession, rawText: string): string {
    const trimmed = rawText.trim();
    if (!trimmed || session.recentFinalizedUserCompactTexts.length === 0) return rawText;
    // Build a space/punctuation-stripped view with index mapping back into `rawText`.
    const compactChars: string[] = [];
    const indexMap: number[] = [];
    for (let i = 0; i < rawText.length; i++) {
      const ch = rawText[i]!;
      if (!/[\s，,。.！!？?、；;：:]/.test(ch)) {
        compactChars.push(ch.toLowerCase());
        indexMap.push(i);
      }
    }
    const compact = compactChars.join("");
    if (compact.length < 12) return rawText;
    let cursor = 0;
    for (const prev of session.recentFinalizedUserCompactTexts) {
      if (prev.length >= 6 && compact.startsWith(prev, cursor)) {
        cursor += prev.length;
      }
    }
    if (cursor === 0 || cursor >= indexMap.length) return rawText;
    return rawText.slice(indexMap[cursor]!).replace(/^[\s，,。.！!？?、；;：:]+/, "");
  }

  private recordFinalizedUserCompactText(session: ActiveLiveSession, text: string): void {
    const compact = text.replace(/[\s，,。.！!？?、；;：:]+/g, "").toLowerCase();
    if (compact.length < 6) return;
    if (session.recentFinalizedUserCompactTexts.at(-1) === compact) return;
    session.recentFinalizedUserCompactTexts.push(compact);
    if (session.recentFinalizedUserCompactTexts.length > 8) {
      session.recentFinalizedUserCompactTexts.shift();
    }
  }

  private isRecentAssistantAcousticEcho(session: ActiveLiveSession, text: string): boolean {
    if (!session.lastAssistantSpokenText || Date.now() - session.lastAssistantSpokenAt > 3500) {
      return false;
    }
    const compactIn = text.replace(/[\s，,。.！!？?、；;：:]+/g, "").toLowerCase();
    if (!compactIn || compactIn.length > 8) return false;
    const compactOut = session.lastAssistantSpokenText.replace(/[\s，,。.！!？?、；;：:]+/g, "").toLowerCase();
    return compactOut.includes(compactIn);
  }

  private handleModelTranscript(session: ActiveLiveSession, role: "user" | "assistant", text: string, final: boolean): void {
    if (this.active !== session || !text) return;
    const effectiveText = role === "user" ? this.stripReplayedUserTranscriptPrefix(session, text) : text;
    if (!effectiveText.trim()) return;
    const otherRole: "user" | "assistant" = role === "user" ? "assistant" : "user";
    this.finalizeTranscript(session, otherRole);
    let activeUserTurn: ActiveTurnTrace | undefined;
    if (role === "assistant") {
      if (session.lastSpeechEndPerfAt > 0) {
        const ttfaMs = Date.now() - session.lastSpeechEndPerfAt;
        session.lastSpeechEndPerfAt = 0;
        if (session.activeTurn && session.activeTurn.ttfaMs === undefined) {
          session.activeTurn.ttfaMs = ttfaMs;
        }
        this.log(`[live] ttfa id=${session.id} ms=${ttfaMs}`);
      } else if (session.activeTurn && session.activeTurn.ttfaMs === undefined) {
        session.activeTurn.ttfaMs = Math.max(0, Date.now() - session.activeTurn.startedAt);
      }
      session.spokeSinceUserTurn = true;
      session.clearSpokeAfterTools = false;
      this.clearThinkingTimer(session);
    } else {
      if (session.inFlightToolIds.size === 0) {
        session.spokeSinceUserTurn = false;
        session.whenIdleSentInTurn = false;
        session.recentToolCalls = [];
        session.clearSpokeAfterTools = false;
      }
      activeUserTurn = this.ensureTurnTrace(session, "voice");
    }
    const open = session.openTranscript[role];
    if (role === "user") {
      session.modelUserTranscriptInTurn = true;
    }
    const replaceTranscript = role === "user" && session.openTranscript.user?.fromShadow === true;
    if (final) {
      const id = open?.id ?? `${role}_${++session.transcriptSeq}`;
      const merged = replaceTranscript
        ? effectiveText
        : open && !effectiveText.startsWith(open.text)
          ? `${open.text}${effectiveText}`
          : effectiveText;
      session.openTranscript[role] = undefined;
      const isEcho = role === "user" && this.isRecentAssistantAcousticEcho(session, merged);
      if (!isEcho) {
        this.recordReflectTurn(session, role, merged);
      }
      const turn = activeUserTurn ?? this.ensureTurnTrace(session, role === "user" ? "voice" : "system");
      const clean = sanitizeLiveTraceText(merged, 400);
      if (role === "user" && clean) {
        session.userTurnSeq += 1;
        turn.inputText = clean;
        this.recordFinalizedUserCompactText(session, clean);
        this.log(`[live] in id=${session.id} turn=#${turn.turnId} src=voice text="${clean.slice(0, 160)}"`);
        if (!isEcho) {
          this.maybeBumpSteeringRevOnNewVoiceTurn(session, clean, turn.turnId);
          this.tryResolvePendingConfirmByVoice(session, clean);
          this.tryRunFastDesktopCommands(session, clean, turn.turnId, true);
        }
      } else if (role === "assistant" && clean) {
        turn.outputText = turn.outputText ? `${turn.outputText} ${clean}`.slice(0, 400) : clean;
        session.lastAssistantSpokenText = clean;
        session.lastAssistantSpokenAt = Date.now();
        this.log(`[live] out id=${session.id} turn=#${turn.turnId} text="${clean.slice(0, 160)}"`);
      }
      this.options.notifier.transcript({
        liveId: session.id,
        id,
        role,
        text: merged,
        final: true,
        ts: Date.now(),
      });
      return;
    }
    const id = open?.id ?? `${role}_${++session.transcriptSeq}`;
    const accumulated = replaceTranscript ? effectiveText : open ? `${open.text}${effectiveText}` : effectiveText;
    session.openTranscript[role] = { id, text: accumulated };
    const turn = activeUserTurn ?? session.activeTurn;
    if (turn) {
      const cleanAcc = sanitizeLiveTraceText(accumulated, 400);
      if (role === "user" && cleanAcc) {
        turn.inputText = cleanAcc;
        if (!this.isRecentAssistantAcousticEcho(session, cleanAcc)) {
          this.maybeBumpSteeringRevOnNewVoiceTurn(session, cleanAcc, turn.turnId);
          this.tryResolvePendingConfirmByVoice(session, cleanAcc);
          // True "边说边做": speculatively execute completed lead clauses EVEN while user is still talking!
          this.tryRunFastDesktopCommands(session, cleanAcc, turn.turnId, false);
        }
      } else if (role === "assistant" && cleanAcc) {
        turn.outputText = cleanAcc;
        session.lastAssistantSpokenText = cleanAcc;
        session.lastAssistantSpokenAt = Date.now();
      }
    }
    this.options.notifier.transcript({
      liveId: session.id,
      id,
      role,
      text: accumulated,
      final: false,
      ts: Date.now(),
    });
  }

  private finalizeTranscript(
    session: ActiveLiveSession,
    role: "user" | "assistant",
    opts?: { runFast?: boolean },
  ): void {
    const open = session.openTranscript[role];
    if (!open) return;
    session.openTranscript[role] = undefined;
    const isEcho = role === "user" && this.isRecentAssistantAcousticEcho(session, open.text);
    if (!isEcho) {
      this.recordReflectTurn(session, role, open.text);
    }
    const clean = sanitizeLiveTraceText(open.text, 400);
    if (clean) {
      const turn = this.ensureTurnTrace(session, role === "user" ? "voice" : "system");
      if (role === "user") {
        session.userTurnSeq += 1;
        turn.inputText = clean;
        this.recordFinalizedUserCompactText(session, clean);
        this.log(`[live] in id=${session.id} turn=#${turn.turnId} src=voice text="${clean.slice(0, 160)}"`);
        if (opts?.runFast && !isEcho) {
          this.tryRunFastDesktopCommands(session, clean, turn.turnId, true);
        }
      } else {
        turn.outputText = clean;
        session.lastAssistantSpokenText = clean;
        session.lastAssistantSpokenAt = Date.now();
        this.log(`[live] out id=${session.id} turn=#${turn.turnId} text="${clean.slice(0, 160)}"`);
      }
    }
    this.options.notifier.transcript({
      liveId: session.id,
      id: open.id,
      role,
      text: open.text,
      final: true,
      ts: Date.now(),
    });
  }

  private triggerBargeIn(
    session: ActiveLiveSession,
    reason: LiveBargeInReason | string,
    source: "rpc" | "helper" | "adapter",
    quietMs?: number,
  ): void {
    // Casual voice overlap ("user keeps talking while Dive works") ONLY interrupts AI speech —
    // never kill in-flight tools, invalidate `bargeInEpoch`, or erase drawings. Hard human touch,
    // privacy pauses, and emergency stop still abort immediately.
    if (reason === "voice") {
      const wasActiveOutput =
        session.activity === "speaking" ||
        session.activity === "thinking" ||
        Boolean(session.speakingIdleTimer) ||
        Boolean(session.openTranscript.assistant) ||
        Boolean(session.pendingAutoStop) ||
        session.spokeSinceUserTurn;
      this.cancelPendingAutoStop(session);
      session.spokeSinceUserTurn = false;
      session.clearSpokeAfterTools = false;
      // Ignore spurious server-side `interrupted` while completely idle so we don't spam audioFlush.
      if (source === "adapter" && !wasActiveOutput) {
        return;
      }
      session.audioEpoch += 1;
      // Server-originated `interrupted` means Gemini already cut its old turn and next audio is new;
      // client RPC voice barge-in suppresses leftover chunks until next turn boundary.
      session.suppressCurrentTurnAudio = source === "rpc";
      session.adapter.cancelResponse();
      session.pipe.sendAudioFlush(session.audioEpoch, session.adapter.outputSampleRate);
      this.options.notifier.audioFlush({ liveId: session.id, audioEpoch: session.audioEpoch });
      if (session.speakingIdleTimer) {
        clearTimeout(session.speakingIdleTimer);
        session.speakingIdleTimer = undefined;
      }
      this.clearThinkingTimer(session);
      this.finalizeTranscript(session, "assistant");
      this.log(`[live] voiceInterrupt id=${session.id} source=${source} inFlight=${session.inFlightToolIds.size}`);
      if (isRunningState(session.state)) {
        this.setActivity(session, session.inFlightToolIds.size > 0 ? "acting" : "listening");
      }
      return;
    }

    const wasMidResponse =
      session.activity === "speaking" ||
      session.activity === "thinking" ||
      Boolean(session.speakingIdleTimer) ||
      session.spokeSinceUserTurn;
    const isHardStop = reason === "privacy" || reason === "stop" || reason === "emergency_stop";

    session.bargeInEpoch += 1;
    session.audioEpoch += 1;
    this.clearFastCmdStates(session);
    session.modelUserTranscriptInTurn = false;
    session.shadowUtteranceTurnId = undefined;
    session.shadowUtteranceFinalized = false;
    // Suppress leftover turn audio only when we actually interrupted an active model response
    // (or entered a hard stop), so touching the screen while Dive is idle never mutes the next turn.
    session.suppressCurrentTurnAudio = isHardStop || wasMidResponse;
    session.spokeSinceUserTurn = false;
    session.whenIdleSentInTurn = false;
    session.recentToolCalls = [];
    session.clearSpokeAfterTools = false;
    for (const toolId of session.inFlightToolIds) {
      session.abortedToolIds.add(toolId);
    }
    session.inFlightToolIds.clear();
    session.inFlightToolTurns.clear();
    session.inFlightTurnInputCompact = undefined;
    this.cancelPendingConfirms(session);
    session.adapter.cancelResponse();
    session.pipe.sendAudioFlush(session.audioEpoch, session.adapter.outputSampleRate);
    this.options.notifier.audioFlush({ liveId: session.id, audioEpoch: session.audioEpoch });
    this.finalizeTranscript(session, "assistant");

    // Sync RPC-originated hard barge-in to Mac helper so InputArbiter aborts in-flight
    // LiveActionExecutor actions AND advances its epoch (preventing stale-epoch deadlock).
    if (source === "rpc") {
      session.helperEpoch = session.bargeInEpoch;
      this.options.helper.sendLive(session.id, {
        t: "live.bargeIn",
        reason,
        epoch: session.bargeInEpoch,
      });
    } else if (source === "helper") {
      session.helperEpoch = Math.max(session.helperEpoch, session.bargeInEpoch);
    }

    this.log(`[live] bargeIn id=${session.id} source=${source} reason=${reason} epoch=${session.bargeInEpoch}`);
    // Preserve annotations on casual touch/mouse barge-ins; clear strictly on privacy/stop.
    if (reason === "privacy" || reason === "stop" || reason === "emergency_stop") {
      this.pushOverlay(session, []);
    }
    if (session.speakingIdleTimer) {
      clearTimeout(session.speakingIdleTimer);
      session.speakingIdleTimer = undefined;
    }
    this.clearThinkingTimer(session);
    if (session.overrideRecoverTimer) {
      clearTimeout(session.overrideRecoverTimer);
      session.overrideRecoverTimer = undefined;
    }
    session.activity = isHardStop ? "idle" : "listening";
    session.state =
      reason === "privacy"
        ? "paused_privacy"
        : reason === "stop" || reason === "emergency_stop"
          ? "emergency_stop"
          : "human_override";
    this.emitState(session, reason);

    // Auto-exit `human_override` back to active/listening using Skydive-style per-activity quiet
    // windows (350ms pointer nudge / 800ms click / 1200ms keyboard) instead of a fixed 1.5s lock.
    if (session.state === "human_override") {
      const recoverMs =
        typeof quietMs === "number" && Number.isFinite(quietMs) && quietMs >= 100
          ? Math.min(this.overrideRecoverMs, quietMs)
          : this.overrideRecoverMs;
      session.overrideRecoverTimer = setTimeout(() => {
        session.overrideRecoverTimer = undefined;
        if (this.active === session && session.state === "human_override" && !session.privacyReason) {
          session.state = session.mode === "tutor" ? "tutor" : "active";
          session.activity = session.inFlightToolIds.size > 0 ? "acting" : "listening";
          this.emitState(session);
        }
      }, recoverMs);
      session.overrideRecoverTimer.unref?.();
    }
  }

  private handleAiAudio(session: ActiveLiveSession, pcm16: Buffer, sampleRate: number): void {
    if (this.active !== session) return;
    session.guard.recordAudioOutMs((pcm16.length / 2 / sampleRate) * 1000);
    if (!session.voiceEnabled) return;
    // Never let stale in-flight audio packets break out of human_override, paused_privacy,
    // or emergency_stop, or leak after a hard barge-in until the next clean turn.
    if (!isRunningState(session.state) || session.suppressCurrentTurnAudio) return;

    if (session.lastSpeechEndPerfAt > 0) {
      const ttfaMs = Date.now() - session.lastSpeechEndPerfAt;
      session.lastSpeechEndPerfAt = 0;
      if (session.activeTurn && session.activeTurn.ttfaMs === undefined) {
        session.activeTurn.ttfaMs = ttfaMs;
      }
      this.log(`[live] ttfa id=${session.id} ms=${ttfaMs}`);
    } else if (session.activeTurn && session.activeTurn.ttfaMs === undefined) {
      session.activeTurn.ttfaMs = Math.max(0, Date.now() - session.activeTurn.startedAt);
    }
    session.spokeSinceUserTurn = true;
    session.lastAssistantSpokenAt = Date.now();
    session.clearSpokeAfterTools = false;
    this.clearThinkingTimer(session);
    this.setActivity(session, "speaking");
    if (session.speakingIdleTimer) clearTimeout(session.speakingIdleTimer);
    session.speakingIdleTimer = setTimeout(() => {
      session.speakingIdleTimer = undefined;
      if (this.active === session && isRunningState(session.state) && session.activity === "speaking") {
        this.setActivity(session, session.inFlightToolIds.size > 0 ? "acting" : "listening");
      }
      if (this.active === session && session.pendingAutoStop?.turnFinished) {
        this.armAutoStopTimer(session, AUTO_STOP_DRAIN_MS);
      }
    }, SPEAKING_IDLE_MS);
    session.speakingIdleTimer.unref?.();
    if (session.nativeAudioChannel) {
      session.pipe.sendAiAudio(pcm16, sampleRate, session.audioEpoch, true);
    } else {
      this.options.notifier.audioOut({
        liveId: session.id,
        audioEpoch: session.audioEpoch,
        pcm16Base64: pcm16.toString("base64"),
        sampleRate,
      });
    }
  }

  private setActivity(session: ActiveLiveSession, activity: DiveActivity): void {
    if (session.activity === activity) return;
    session.activity = activity;
    this.emitState(session);
  }

  private handleBinaryFrame(session: ActiveLiveSession, frame: LivePipeFrame): void {
    if (this.active !== session) return;
    if (frame.kind === LIVE_FRAME_VIDEO) {
      if (session.privacyReason || session.state === "emergency_stop" || session.state === "error") return;
      const isRoi = (frame.flags & VIDEO_FLAG_IS_ROI) !== 0;
      const isSettle = (frame.flags & VIDEO_FLAG_IS_SETTLE_REFINE) !== 0;
      const now = Date.now();
      if (!isRoi) {
        const meta = parseVideoFrameMeta(frame.meta);
        if (meta?.displayGen !== undefined && meta.displayGen > session.displayGen) {
          session.displayGen = meta.displayGen;
        }
        if (session.firstFrameAtMs === undefined) {
          session.firstFrameAtMs = now;
        }
        session.latestVideoFrame = {
          payload: frame.payload,
          ...(meta?.w !== undefined ? { w: meta.w } : {}),
          ...(meta?.h !== undefined ? { h: meta.h } : {}),
          ...(meta?.seq !== undefined ? { seq: meta.seq } : {}),
          ...(meta?.displayGen !== undefined ? { displayGen: meta.displayGen } : {}),
          ...(meta?.tsMs !== undefined ? { captureTsMs: meta.tsMs } : {}),
          receivedAt: now,
        };
        // Buffer frames captured while WS is still connecting; `onReady()` flushes the latest immediately.
        if (!session.adapterReady) return;
      }
      const isActiveWindow = session.wasVoiceActive || now - session.lastActiveInteractionAt <= ACTIVE_CADENCE_WINDOW_MS;
      const minGap = isRoi ? 0 : isSettle ? MIN_SETTLE_INTERVAL_MS : isActiveWindow ? ACTIVE_FRAME_INTERVAL_MS : MIN_FRAME_INTERVAL_MS;
      if (!isRoi && now - session.lastFrameSentAt < minGap) return;
      if (!isRoi) {
        session.lastFrameSentAt = now;
        const axNow = session.axDelta.latest();
        if (axNow) {
          session.lastSentFrameAx = { seq: axNow.seq, bundle: axNow.frontApp.bundle };
        }
      }
      session.adapter.sendVideoFrame(frame.payload, isRoi);
      session.guard.recordFrame(isRoi ? ROI_FRAME_TOKENS : HIGH_RES_FRAME_TOKENS);
      if (isRoi && session.roiWaiters.size > 0) {
        const waiters = [...session.roiWaiters];
        session.roiWaiters.clear();
        for (const wake of waiters) wake();
      } else if (!isRoi && session.postActionFrameWaiters.size > 0) {
        const waiters = [...session.postActionFrameWaiters];
        session.postActionFrameWaiters.clear();
        for (const wake of waiters) wake();
      }
    } else if (frame.kind === LIVE_FRAME_MIC_UPLINK) {
      if (session.state === "emergency_stop" || session.state === "error") return;
      const meta = decodeAudioMeta(frame.meta);
      const sampleRate = meta?.sampleRate ?? session.adapter.inputSampleRate;
      const voiceActive = (frame.flags & MIC_FLAG_VOICE_ACTIVE) !== 0;
      const speechEnd = (frame.flags & MIC_FLAG_SPEECH_END) !== 0;

      if (voiceActive) {
        session.lastActiveInteractionAt = Date.now();
        session.suppressCurrentTurnAudio = false;
        if (!session.wasVoiceActive) {
          if (session.shadowUtteranceFinalized || session.activeTurn?.hasDispatchedTools || session.activeTurn?.outputText) {
            session.shadowUtteranceTurnId = undefined;
            session.shadowUtteranceFinalized = false;
            session.modelUserTranscriptInTurn = false;
          }
        }
        // Voice-onset immediate refresh: grab a fresh JPEG AND keep Mac's local AX/SoM overlay
        // cache warm (`GeminiLiveAdapter.sendAxContext` stays a safe no-op so AAD never stalls).
        if (!session.wasVoiceActive && !session.privacyReason && isRunningState(session.state)) {
          const now = Date.now();
          if (now - session.lastVoiceOnsetCaptureAt >= VOICE_ONSET_CAPTURE_THROTTLE_MS) {
            session.lastVoiceOnsetCaptureAt = now;
            session.lastFrameSentAt = 0;
            this.options.helper.sendLive(session.id, { t: "live.captureNow" });
          }
        }
      }
      session.wasVoiceActive = voiceActive && !speechEnd;

      if (frame.payload.length > 0) {
        session.guard.recordAudioInMs((frame.payload.length / 2 / sampleRate) * 1000);
        session.audioSentSinceStreamEnd = true;
        session.adapter.sendAudio(frame.payload, sampleRate);
        this.feedShadowEarAudio(session, frame.payload, sampleRate);
      }
      if (speechEnd) {
        this.emitSpeechEnd(session, false);
      }
    } else if (frame.kind === LIVE_FRAME_AX_SNAPSHOT) {
      if (session.privacyReason || session.state === "emergency_stop" || session.state === "error") return;
      try {
        const parsed = liveAxSnapshotSchema.safeParse(JSON.parse(frame.payload.toString("utf8")));
        if (!parsed.success) return;
        const encoded = session.axDelta.encode(parsed.data);
        if (!encoded.unchanged && encoded.text) {
          // Immediately clear the video cadence throttle when AX changes so Swift's re-tagged SoM
          // JPEG (`updateAxOverlay` -> `requestFreshFrame`) is NEVER dropped by MIN_SETTLE_INTERVAL_MS
          // (preventing visual `[eN]` tags from lagging behind `axDelta.latest().seq`).
          session.lastFrameSentAt = 0;
          // Never interleave `clientContent(turnComplete: false)` while user/AI voice is active —
          // Gemini Live AAD stalls when text turns collide with live audio streams. Buffer until idle.
          if (session.wasVoiceActive || session.activity === "speaking" || session.activity === "thinking") {
            session.pendingAxContextText = encoded.text;
          } else {
            session.pendingAxContextText = undefined;
            session.adapter.sendAxContext(encoded.text);
          }
        }
      } catch {
        // Ignore malformed AX frame.
      }
    }
  }

  private handleHelperEvent(session: ActiveLiveSession, msg: Record<string, unknown>): void {
    if (this.active !== session) return;
    const type = String(msg.t ?? "");
    if (type === "live.ready") {
      const display = msg.display as { id?: string } | undefined;
      if (display?.id) session.displayId = display.id;
      if (typeof msg.bargeInEpoch === "number") {
        session.helperEpoch = msg.bargeInEpoch;
        session.bargeInEpoch = Math.max(session.bargeInEpoch, msg.bargeInEpoch);
      }
      if (typeof msg.displayGen === "number" && msg.displayGen > 0) {
        session.displayGen = Math.max(session.displayGen, msg.displayGen);
      }
      this.emitState(session);
    } else if (type === "live.displayChanged") {
      const display = msg.display as { id?: string; name?: string } | undefined;
      if (display?.id) {
        session.displayId = display.id;
        if (typeof msg.displayGen === "number" && msg.displayGen > 0) {
          session.displayGen = Math.max(session.displayGen, msg.displayGen);
        } else {
          session.displayGen += 1;
        }
        session.axDelta.reset();
        session.lastFrameSentAt = 0;
        this.log(`[live] displayChanged id=${session.id} display=${display.id} gen=${session.displayGen}${display.name ? ` name=${display.name}` : ""}`);
        this.emitState(session);
      }
    } else if (type === "live.bargeIn") {
      const reason = String(msg.reason ?? "local_input");
      if (reason === "speech_end") {
        this.emitSpeechEnd(session, true);
        return;
      }
      if (typeof msg.epoch === "number") {
        session.helperEpoch = msg.epoch;
        if (msg.epoch > session.bargeInEpoch) session.bargeInEpoch = msg.epoch - 1;
      }
      const quietMs = typeof msg.quietMs === "number" && Number.isFinite(msg.quietMs) ? msg.quietMs : undefined;
      // The human touched mouse/keyboard: whatever app they are in now is theirs to pick.
      session.focusIntent = undefined;
      this.triggerBargeIn(session, reason, "helper", quietMs);
    } else if (type === "live.privacy") {
      const paused = msg.paused === true;
      session.privacyReason = paused ? (String(msg.reason ?? "secure_field") as LivePrivacyReason) : undefined;
      if (paused) {
        session.hadPrivacyPause = true;
        this.triggerBargeIn(session, "privacy", "helper");
      } else if (session.state === "paused_privacy") {
        session.suppressCurrentTurnAudio = false;
        session.lastFrameSentAt = 0;
        session.state = session.mode === "tutor" ? "tutor" : "active";
        session.activity = "listening";
        this.emitState(session);
      }
    } else if (type === "live.exec.result") {
      const reqId = String(msg.reqId ?? "");
      const waiter = session.execWaiters.get(reqId);
      if (!waiter) return;
      session.execWaiters.delete(reqId);
      clearTimeout(waiter.timer);
      const resultEpoch = typeof msg.epoch === "number" ? msg.epoch : session.helperEpoch;
      session.helperEpoch = resultEpoch;
      const postAx = msg.postAx ? liveAxSnapshotSchema.safeParse(msg.postAx) : undefined;
      const hitElement = parseHitElement(msg.hitElement);
      waiter.resolve({
        ok: msg.ok === true,
        epoch: resultEpoch,
        completed: typeof msg.completed === "number" ? msg.completed : 0,
        ...(typeof msg.abortedReason === "string" ? { abortedReason: msg.abortedReason as ExecResult["abortedReason"] } : {}),
        ...(typeof msg.error === "string" ? { error: msg.error } : {}),
        ...(postAx?.success ? { postAx: postAx.data } : {}),
        ...(typeof msg.visualChanged === "boolean" ? { visualChanged: msg.visualChanged } : {}),
        ...(typeof msg.visualDiff === "number" && Number.isFinite(msg.visualDiff) ? { visualDiff: msg.visualDiff } : {}),
        ...(typeof msg.screenChanged === "boolean" ? { screenChanged: msg.screenChanged } : {}),
        ...(typeof msg.screenDiff === "number" && Number.isFinite(msg.screenDiff) ? { screenDiff: msg.screenDiff } : {}),
        ...(typeof msg.focusedRole === "string" ? { focusedRole: msg.focusedRole } : {}),
        ...(typeof msg.focusedEditable === "boolean" ? { focusedEditable: msg.focusedEditable } : {}),
        ...(typeof msg.isFullScreen === "boolean" ? { isFullScreen: msg.isFullScreen } : {}),
        ...(typeof msg.dispatched === "boolean" ? { dispatched: msg.dispatched } : {}),
        ...(typeof msg.effectObserved === "boolean" ? { effectObserved: msg.effectObserved } : {}),
        ...(typeof msg.execMs === "number" && Number.isFinite(msg.execMs) ? { execMs: msg.execMs } : {}),
        ...(typeof msg.displayGen === "number" && Number.isFinite(msg.displayGen) ? { displayGen: msg.displayGen } : {}),
        ...(Array.isArray(msg.clickedPoint) && msg.clickedPoint.length === 2 && typeof msg.clickedPoint[0] === "number" && typeof msg.clickedPoint[1] === "number"
          ? { clickedPoint: [msg.clickedPoint[0], msg.clickedPoint[1]] as [number, number] }
          : {}),
        ...(hitElement ? { hitElement } : {}),
      });
    } else if (type === "live.clickText.result") {
      const reqId = String(msg.reqId ?? "");
      const waiter = session.clickTextWaiters.get(reqId);
      if (!waiter) return;
      session.clickTextWaiters.delete(reqId);
      clearTimeout(waiter.timer);
      const resultEpoch = typeof msg.epoch === "number" ? msg.epoch : session.helperEpoch;
      session.helperEpoch = resultEpoch;
      const postAx = msg.postAx ? liveAxSnapshotSchema.safeParse(msg.postAx) : undefined;
      const hitElement = parseHitElement(msg.hitElement);
      const nearbyText: Array<{ text: string; x: number; y: number }> = [];
      if (Array.isArray(msg.nearbyText)) {
        for (const item of msg.nearbyText.slice(0, 8)) {
          if (!item || typeof item !== "object") continue;
          const o = item as Record<string, unknown>;
          if (typeof o.text === "string" && typeof o.x === "number" && typeof o.y === "number") {
            nearbyText.push({ text: o.text, x: o.x, y: o.y });
          }
        }
      }
      waiter.resolve({
        ok: msg.ok === true,
        epoch: resultEpoch,
        completed: typeof msg.completed === "number" ? msg.completed : 0,
        ...(typeof msg.abortedReason === "string" ? { abortedReason: msg.abortedReason as ExecResult["abortedReason"] } : {}),
        ...(typeof msg.error === "string" ? { error: msg.error } : {}),
        ...(postAx?.success ? { postAx: postAx.data } : {}),
        ...(typeof msg.visualChanged === "boolean" ? { visualChanged: msg.visualChanged } : {}),
        ...(typeof msg.visualDiff === "number" && Number.isFinite(msg.visualDiff) ? { visualDiff: msg.visualDiff } : {}),
        ...(typeof msg.screenChanged === "boolean" ? { screenChanged: msg.screenChanged } : {}),
        ...(typeof msg.screenDiff === "number" && Number.isFinite(msg.screenDiff) ? { screenDiff: msg.screenDiff } : {}),
        ...(typeof msg.focusedRole === "string" ? { focusedRole: msg.focusedRole } : {}),
        ...(typeof msg.focusedEditable === "boolean" ? { focusedEditable: msg.focusedEditable } : {}),
        ...(typeof msg.isFullScreen === "boolean" ? { isFullScreen: msg.isFullScreen } : {}),
        ...(typeof msg.dispatched === "boolean" ? { dispatched: msg.dispatched } : {}),
        ...(typeof msg.effectObserved === "boolean" ? { effectObserved: msg.effectObserved } : {}),
        ...(typeof msg.execMs === "number" && Number.isFinite(msg.execMs) ? { execMs: msg.execMs } : {}),
        ...(typeof msg.displayGen === "number" && Number.isFinite(msg.displayGen) ? { displayGen: msg.displayGen } : {}),
        ...(Array.isArray(msg.clickedPoint) && msg.clickedPoint.length === 2 && typeof msg.clickedPoint[0] === "number" && typeof msg.clickedPoint[1] === "number"
          ? { clickedPoint: [msg.clickedPoint[0], msg.clickedPoint[1]] as [number, number] }
          : {}),
        ...(hitElement ? { hitElement } : {}),
        ...(msg.matchedBy === "ax" || msg.matchedBy === "ocr" ? { matchedBy: msg.matchedBy } : {}),
        ...(typeof msg.matchedText === "string" ? { matchedText: msg.matchedText } : {}),
        ...(nearbyText.length > 0 ? { nearbyText } : {}),
      });
    } else if (type === "live.workspace.result") {
      const reqId = String(msg.reqId ?? "");
      const waiter = session.workspaceWaiters.get(reqId);
      if (!waiter) return;
      session.workspaceWaiters.delete(reqId);
      clearTimeout(waiter.timer);
      const rawFront = msg.frontApp && typeof msg.frontApp === "object" ? (msg.frontApp as Record<string, unknown>) : undefined;
      const frontApp = rawFront
        ? {
            ...(typeof rawFront.app === "string" ? { app: rawFront.app } : {}),
            bundle: String(rawFront.bundle ?? ""),
            title: String(rawFront.title ?? ""),
            ...(typeof rawFront.pid === "number" ? { pid: rawFront.pid } : {}),
          }
        : undefined;
      const displays = parseWorkspaceDisplays(msg.displays);
      const windows = parseWorkspaceWindows(msg.windows);
      waiter.resolve({
        ok: msg.ok !== false,
        ...(frontApp ? { frontApp } : {}),
        ...(displays.length > 0 ? { displays } : {}),
        windows,
        ...(typeof msg.error === "string" ? { error: msg.error } : {}),
      });
    } else if (type === "live.peekDisplay.result") {
      const reqId = String(msg.reqId ?? "");
      const waiter = session.peekWaiters.get(reqId);
      if (!waiter) return;
      session.peekWaiters.delete(reqId);
      clearTimeout(waiter.timer);
      const rawDisp = msg.display && typeof msg.display === "object" ? (msg.display as Record<string, unknown>) : undefined;
      const display = rawDisp
        ? {
            id: String(rawDisp.id ?? ""),
            name: String(rawDisp.name ?? ""),
            w: Number(rawDisp.w) || 0,
            h: Number(rawDisp.h) || 0,
            active: rawDisp.active === true,
            builtin: rawDisp.builtin === true,
          }
        : undefined;
      waiter.resolve({
        ok: msg.ok === true,
        ...(display ? { display } : {}),
        windows: parseWorkspaceWindows(msg.windows),
        ...(typeof msg.frameDelivered === "boolean" ? { frameDelivered: msg.frameDelivered } : {}),
        ...(typeof msg.error === "string" ? { error: msg.error } : {}),
      });
    } else if (type === "live.canvas.result") {
      const reqId = String(msg.reqId ?? "");
      const waiter = session.canvasWaiters.get(reqId);
      if (!waiter) return;
      session.canvasWaiters.delete(reqId);
      clearTimeout(waiter.timer);
      const rect = Array.isArray(msg.rect) && msg.rect.length === 4 && msg.rect.every((n) => typeof n === "number")
        ? ([msg.rect[0], msg.rect[1], msg.rect[2], msg.rect[3]] as [number, number, number, number])
        : undefined;
      const nearbyText: Array<{ text: string; x: number; y: number }> = [];
      if (Array.isArray(msg.nearbyText)) {
        for (const item of msg.nearbyText.slice(0, 8)) {
          if (!item || typeof item !== "object") continue;
          const o = item as Record<string, unknown>;
          if (typeof o.text === "string" && typeof o.x === "number" && typeof o.y === "number") {
            nearbyText.push({ text: o.text, x: o.x, y: o.y });
          }
        }
      }
      const elementSummary = Array.isArray(msg.elementSummary)
        ? msg.elementSummary.filter((s): s is string => typeof s === "string").slice(0, 32)
        : undefined;
      waiter.resolve({
        ok: msg.ok === true,
        ...(typeof msg.id === "string" ? { id: msg.id } : {}),
        ...(typeof msg.kind === "string" ? { kind: msg.kind } : {}),
        ...(typeof msg.interactive === "boolean" ? { interactive: msg.interactive } : {}),
        ...(typeof msg.cleared === "boolean" ? { cleared: msg.cleared } : {}),
        ...(typeof msg.removed === "boolean" ? { removed: msg.removed } : {}),
        ...(typeof msg.moved === "boolean" ? { moved: msg.moved } : {}),
        ...(typeof msg.patched === "boolean" ? { patched: msg.patched } : {}),
        ...(typeof msg.matchedCount === "number" && Number.isFinite(msg.matchedCount)
          ? { matchedCount: msg.matchedCount }
          : {}),
        ...(typeof msg.rawSvg === "string" ? { rawSvg: msg.rawSvg } : {}),
        ...(elementSummary && elementSummary.length > 0 ? { elementSummary } : {}),
        ...(typeof msg.matchedBy === "string" ? { matchedBy: msg.matchedBy } : {}),
        ...(typeof msg.matchedText === "string" ? { matchedText: msg.matchedText } : {}),
        ...(rect ? { rect } : {}),
        ...(nearbyText.length > 0 ? { nearbyText } : {}),
        ...(typeof msg.error === "string" ? { error: msg.error } : {}),
      });
    } else if (type === "live.canvas.dismissed") {
      const dismissedId = typeof msg.id === "string" ? msg.id : "";
      if (dismissedId) {
        session.canvasObjects.delete(dismissedId);
        this.log(`[live] canvas dismissed by user id=${session.id} obj=${dismissedId}`);
      }
    } else if (type === "live.window.result") {
      const reqId = String(msg.reqId ?? "");
      const waiter = session.windowWaiters.get(reqId);
      if (!waiter) return;
      session.windowWaiters.delete(reqId);
      clearTimeout(waiter.timer);
      waiter.resolve({
        ok: msg.ok === true,
        ...(typeof msg.app === "string" ? { app: msg.app } : {}),
        ...(typeof msg.frontApp === "string" ? { frontApp: msg.frontApp } : {}),
        ...(typeof msg.movedToDisplay === "string" ? { movedToDisplay: msg.movedToDisplay } : {}),
        ...(typeof msg.onActiveDisplay === "boolean" ? { onActiveDisplay: msg.onActiveDisplay } : {}),
        ...(typeof msg.isFullScreen === "boolean" ? { isFullScreen: msg.isFullScreen } : {}),
        ...(typeof msg.screenChanged === "boolean" ? { screenChanged: msg.screenChanged } : {}),
        ...(typeof msg.screenDiff === "number" && Number.isFinite(msg.screenDiff) ? { screenDiff: msg.screenDiff } : {}),
        ...(typeof msg.focusedRole === "string" ? { focusedRole: msg.focusedRole } : {}),
        ...(typeof msg.focusedEditable === "boolean" ? { focusedEditable: msg.focusedEditable } : {}),
        ...(typeof msg.error === "string" ? { error: msg.error } : {}),
      });
    } else if (type === "live.menu.result") {
      const reqId = String(msg.reqId ?? "");
      const waiter = session.menuWaiters.get(reqId);
      if (!waiter) return;
      session.menuWaiters.delete(reqId);
      clearTimeout(waiter.timer);
      const items = Array.isArray(msg.items)
        ? (msg.items as Array<Record<string, unknown>>)
            .filter((x) => typeof x.path === "string" && typeof x.title === "string")
            .map((x) => ({
              path: String(x.path),
              title: String(x.title),
              ...(typeof x.shortcut === "string" ? { shortcut: x.shortcut } : {}),
              ...(x.checked === true ? { checked: true } : {}),
            }))
        : undefined;
      const suggestions = Array.isArray(msg.suggestions)
        ? msg.suggestions.filter((s): s is string => typeof s === "string").slice(0, 8)
        : undefined;
      waiter.resolve({
        ok: msg.ok === true,
        action: msg.action === "trigger" ? "trigger" : "list",
        ...(typeof msg.app === "string" ? { app: msg.app } : {}),
        ...(typeof msg.bundle === "string" ? { bundle: msg.bundle } : {}),
        ...(items ? { items } : {}),
        ...(typeof msg.totalFound === "number" ? { totalFound: msg.totalFound } : {}),
        ...(typeof msg.matchedPath === "string" ? { matchedPath: msg.matchedPath } : {}),
        ...(typeof msg.shortcut === "string" ? { shortcut: msg.shortcut } : {}),
        ...(typeof msg.triggeredCount === "number" ? { triggeredCount: msg.triggeredCount } : {}),
        ...(suggestions?.length ? { suggestions } : {}),
        ...(typeof msg.screenChanged === "boolean" ? { screenChanged: msg.screenChanged } : {}),
        ...(typeof msg.screenDiff === "number" && Number.isFinite(msg.screenDiff) ? { screenDiff: msg.screenDiff } : {}),
        ...(typeof msg.focusedRole === "string" ? { focusedRole: msg.focusedRole } : {}),
        ...(typeof msg.focusedEditable === "boolean" ? { focusedEditable: msg.focusedEditable } : {}),
        ...(typeof msg.isFullScreen === "boolean" ? { isFullScreen: msg.isFullScreen } : {}),
        ...(typeof msg.error === "string" ? { error: msg.error } : {}),
      });
    } else if (type === "live.closed" || type === "gone") {
      void this.stop(session.id, String(msg.reason ?? type));
    }
  }

  private async handleToolCalls(session: ActiveLiveSession, calls: BrainToolCall[]): Promise<void> {
    if (this.active !== session || calls.length === 0) return;
    if (session.state === "emergency_stop" || session.state === "error") return;
    session.suppressCurrentTurnAudio = false;

    // Finalize any open user transcript immediately when a tool batch arrives so tool-only turns
    // (where the assistant never speaks) NEVER concatenate previous turns into a future turn.
    this.finalizeTranscript(session, "user");

    // If the model emitted a follow-up tool call after receiving an earlier WHEN_IDLE response
    // (e.g. `web_search` -> network RTT >= 150ms -> `open_url`) without speaking yet, start a fresh
    // reply budget for the follow-up step; rapid back-to-back WS frames (< 150ms) keep the same budget.
    if (
      session.whenIdleSentInTurn &&
      !session.spokeSinceUserTurn &&
      session.inFlightToolIds.size === 0 &&
      Date.now() - session.lastWhenIdleSentAt >= WHEN_IDLE_CHAIN_WINDOW_MS
    ) {
      session.whenIdleSentInTurn = false;
    }

    const callSummary = calls.map((c) => `${c.name}(${formatSafeToolArgs(c.name, c.args)})`).join("; ");
    const afterSpeechMs = session.lastSpeechEndPerfAt > 0 ? Date.now() - session.lastSpeechEndPerfAt : undefined;
    if (afterSpeechMs !== undefined) session.lastSpeechEndPerfAt = 0;
    const turn = this.ensureTurnTrace(session, "system");
    session.lastActiveInteractionAt = Date.now();
    turn.hasDispatchedTools = true;
    const turnInputCompact = turn.inputText.replace(/[\s，,。.！!？?、；;：:]+/g, "").toLowerCase();
    if (turnInputCompact.length >= 4) {
      session.inFlightTurnInputCompact = turnInputCompact;
    }
    if (turn.firstToolMs === undefined) {
      turn.firstToolMs = afterSpeechMs ?? Math.max(0, Date.now() - turn.startedAt);
    }
    this.log(`[live] tools id=${session.id}${afterSpeechMs !== undefined ? ` afterSpeechMs=${afterSpeechMs}` : ""} ${callSummary}`);
    this.clearThinkingTimer(session);
    if (isRunningState(session.state) && !session.speakingIdleTimer) {
      this.setActivity(session, "acting");
    }

    // Run independent calls in parallel, while keeping causal GUI focus -> input ordering
    // (e.g. `click("搜索")` -> `type_text("天梯")` in the same batch MUST NOT let `type_text`
    // race ahead of `click`!).
    const isFocusPrecursor = (n: string): boolean => {
      const bare = n.replace(/^(?:thinker|default_api|functions|tools)[:.]/i, "").trim();
      return bare === "click" || bare === "ax_click" || bare === "click_xy" || bare === "window" || bare === "open_app" || bare === "manage_window";
    };
    const isDependentInput = (n: string): boolean => {
      const bare = n.replace(/^(?:thinker|default_api|functions|tools)[:.]/i, "").trim();
      return bare === "type_text" || bare === "press_key";
    };
    const hasOrderedGuiPair =
      calls.length > 1 &&
      calls.some((c, i) => isDependentInput(c.name) && calls.slice(0, i).some((prev) => isFocusPrecursor(prev.name)));
    let settled: Array<BrainToolResponse | undefined>;
    if (hasOrderedGuiPair) {
      settled = [];
      for (const call of calls) {
        if (this.active !== session) break;
        settled.push(await this.runSingleToolCall(session, call, turn));
      }
    } else {
      settled = await Promise.all(calls.map((call) => this.runSingleToolCall(session, call, turn)));
    }
    const responses = settled.filter((r): r is BrainToolResponse => r !== undefined);

    if (this.active !== session) return;

    // Re-read state after async tool execution (may have transitioned to emergency_stop/error concurrently).
    const currentState = session.state as LiveState;
    if (responses.length > 0 && currentState !== "emergency_stop" && currentState !== "error") {
      // Prevent duplicate spoken replies when Gemini emits two separate toolCall frames 0-3ms apart
      // (e.g. open_app then open_url) in the same turn:
      // 1. If more tools from this turn are still in flight, downgrade WHEN_IDLE -> SILENT so only
      //    the LAST finishing tool triggers a spoken reply.
      // 2. If WHEN_IDLE was already sent or Dive already spoke in this turn, downgrade successful
      //    responses to SILENT (still allowing unreported errors to surface).
      const hasOtherInFlight = session.inFlightToolIds.size > 0;
      let triggeredWhenIdle = false;
      const adjusted: BrainToolResponse[] = responses.map((res) => {
        if (res.scheduling !== "WHEN_IDLE") return res;
        const isSuccess = res.result.ok !== false;
        if (hasOtherInFlight) {
          return { ...res, scheduling: "SILENT" };
        }
        if ((session.whenIdleSentInTurn || session.spokeSinceUserTurn || triggeredWhenIdle) && isSuccess) {
          return { ...res, scheduling: "SILENT" };
        }
        triggeredWhenIdle = true;
        return res;
      });

      if (triggeredWhenIdle) {
        session.whenIdleSentInTurn = true;
        session.lastWhenIdleSentAt = Date.now();
      }

      // Synchronize post-action frame (updated UI + red '+' click crosshair) BEFORE sending
      // toolResponse whenever a visual-mutating action finished and the model is about to plan/reply.
      const hasVisualMutation = calls.some((c) => VISUAL_MUTATING_TOOLS.has(c.name));
      const needsPostActionFrame =
        hasVisualMutation &&
        !session.privacyReason &&
        session.latestVideoFrame !== undefined &&
        session.inFlightToolIds.size === 0 &&
        adjusted.some((r) => r.scheduling !== "SILENT" || r.result.visualChanged === false || r.result.ok === false);
      if (needsPostActionFrame && session.lastFrameSentAt === 0 && this.postActionFrameWaitMs > 0) {
        await this.waitForPostActionFrame(session, this.postActionFrameWaitMs);
        if (this.active !== session) return;
      }

      // When `end_session` succeeded and the model ALREADY spoke its goodbye in this turn,
      // do not send a follow-up `toolResponse` that would force a duplicate second goodbye!
      const onlyEndedSession =
        Boolean(session.pendingAutoStop) &&
        adjusted.every((r) => /^(?:(?:thinker|default_api|functions|tools)[:.])?(?:end_session|session)$/i.test(r.name) && r.result.ok === true);
      if (onlyEndedSession && session.spokeSinceUserTurn) {
        if (!session.speakingIdleTimer) {
          this.armAutoStopTimer(session, AUTO_STOP_DRAIN_MS);
        }
        return;
      }

      // Send all responses from the same toolCall batch in ONE frame so parallel calls
      // never trigger N separate spoken replies.
      session.adapter.sendToolResponses(adjusted);

      if (session.inFlightToolIds.size === 0 && session.clearSpokeAfterTools) {
        session.spokeSinceUserTurn = false;
        session.whenIdleSentInTurn = false;
        session.recentToolCalls = [];
        session.clearSpokeAfterTools = false;
        this.clearFastCmdStates(session);
        this.flushTurnTrace(session);
      }

      if (isRunningState(currentState) && session.inFlightToolIds.size === 0 && !session.speakingIdleTimer) {
        const expectsModelReply = adjusted.some((r) => r.scheduling !== "SILENT");
        if (expectsModelReply) {
          this.enterThinking(session);
        } else {
          this.setActivity(session, "listening");
        }
      }
      return;
    }

    if (session.inFlightToolIds.size === 0 && session.clearSpokeAfterTools) {
      session.spokeSinceUserTurn = false;
      session.whenIdleSentInTurn = false;
      session.recentToolCalls = [];
      session.clearSpokeAfterTools = false;
      this.clearFastCmdStates(session);
    }

    if (isRunningState(currentState) && session.inFlightToolIds.size === 0 && !session.speakingIdleTimer) {
      this.setActivity(session, "listening");
    }
  }

  private startShadowEar(session: ActiveLiveSession, env?: NodeJS.ProcessEnv): void {
    const apiKey = session.geminiApiKey;
    if (!apiKey) return;
    const shadowEar = this.options.createShadowEar ? this.options.createShadowEar() : new GeminiTranscribeStream();
    session.shadowEar = shadowEar;
    void shadowEar
      .connect(
        { apiKey, env },
        {
          onReady: () => {
            if (this.active !== session) {
              shadowEar.close();
              return;
            }
            this.log(`[live] shadowEar ready id=${session.id}`);
          },
          onActivityStart: () => {
            if (this.active !== session) return;
            session.shadowUtteranceTurnId = undefined;
            session.shadowUtteranceFinalized = false;
            if (!session.openTranscript.user || session.openTranscript.user.fromShadow) {
              session.modelUserTranscriptInTurn = false;
            }
          },
          onInterimTranscript: (text) => this.handleShadowEarTranscript(session, text, false),
          onFinalTranscript: (text) => this.handleShadowEarTranscript(session, text, true),
          onError: (err) => {
            this.log(`[live] shadowEar error id=${session.id}: ${redactLiveSecret(err.message)}`);
          },
        },
      )
      .catch((err: unknown) => {
        if (session.shadowEar === shadowEar) {
          session.shadowEar = undefined;
        }
        this.log(
          `[live] shadowEar unavailable id=${session.id}: ${redactLiveSecret(err instanceof Error ? err.message : String(err))}`,
        );
      });
  }

  private clearShadowEarSilenceTail(session: ActiveLiveSession): void {
    if (session.shadowEarSilenceTimer) {
      clearTimeout(session.shadowEarSilenceTimer);
      session.shadowEarSilenceTimer = undefined;
    }
    session.shadowEarSilenceChunks = 0;
  }

  private closeShadowEar(session: ActiveLiveSession): void {
    this.clearShadowEarSilenceTail(session);
    const ear = session.shadowEar;
    session.shadowEar = undefined;
    try {
      ear?.close();
    } catch {
      // Ignore teardown errors on background shadow ear.
    }
  }

  private feedShadowEarAudio(session: ActiveLiveSession, pcm: Buffer, sampleRate: number): void {
    const ear = session.shadowEar;
    if (!ear || !ear.isReady || pcm.length === 0) return;
    ear.sendAudio(pcm, sampleRate);
    this.armShadowEarSilenceTail(session, sampleRate);
  }

  private armShadowEarSilenceTail(session: ActiveLiveSession, sampleRate: number): void {
    this.clearShadowEarSilenceTail(session);
    session.shadowEarSampleRate = sampleRate;
    const scheduleNext = () => {
      if (
        this.active !== session ||
        !session.shadowEar ||
        !session.shadowEar.isReady ||
        session.shadowEarSilenceChunks >= SHADOW_EAR_SILENCE_MAX_CHUNKS
      ) {
        this.clearShadowEarSilenceTail(session);
        return;
      }
      session.shadowEarSilenceTimer = setTimeout(() => {
        session.shadowEarSilenceTimer = undefined;
        if (
          this.active !== session ||
          !session.shadowEar ||
          !session.shadowEar.isReady ||
          session.shadowEarSilenceChunks >= SHADOW_EAR_SILENCE_MAX_CHUNKS
        ) {
          this.clearShadowEarSilenceTail(session);
          return;
        }
        session.shadowEarSilenceChunks += 1;
        const rate = session.shadowEarSampleRate;
        session.shadowEar.sendAudio(getShadowZeroPcmChunk(rate), rate);
        if (session.shadowEarSilenceChunks < SHADOW_EAR_SILENCE_MAX_CHUNKS) {
          scheduleNext();
        } else {
          session.shadowEarSilenceChunks = 0;
        }
      }, SHADOW_EAR_SILENCE_INTERVAL_MS);
      session.shadowEarSilenceTimer.unref?.();
    };
    scheduleNext();
  }

  private handleShadowEarTranscript(session: ActiveLiveSession, rawText: string, isFinal: boolean): void {
    if (this.active !== session || !rawText) return;
    if (session.state === "emergency_stop" || session.state === "error") return;
    const clean = sanitizeLiveTraceText(rawText, 400);
    if (!clean) return;

    // If the cloud model already started acting on / answering this exact utterance (or tools are
    // currently in flight for a matching utterance), NEVER flush into a phantom Turn #N+1 or bump
    // `steeringRev` — doing so silently kills our own live mouse clicks mid-flight!
    const compactClean = clean.replace(/[\s，,。.！!？?、；;：:]+/g, "").toLowerCase();
    const compactActiveIn = (session.activeTurn?.inputText ?? "").replace(/[\s，,。.！!？?、；;：:]+/g, "").toLowerCase();
    const sameAsActiveTurn =
      Boolean(compactActiveIn) &&
      (compactClean === compactActiveIn ||
        (compactClean.length >= 4 && compactActiveIn.includes(compactClean)) ||
        (compactActiveIn.length >= 4 && compactClean.includes(compactActiveIn)));
    if (
      session.activeTurn &&
      (session.activeTurn.hasDispatchedTools || Boolean(session.activeTurn.outputText)) &&
      (session.shadowUtteranceTurnId === session.activeTurn.turnId ||
        sameAsActiveTurn ||
        (isFinal && !session.wasVoiceActive))
    ) {
      if (isFinal) session.shadowUtteranceFinalized = true;
      return;
    }

    let turnId: number;
    let turn: ActiveTurnTrace | undefined;
    if (session.shadowUtteranceTurnId !== undefined) {
      turnId = session.shadowUtteranceTurnId;
      turn = session.activeTurn?.turnId === turnId ? session.activeTurn : undefined;
    } else {
      turn = this.ensureTurnTrace(session, "voice");
      turnId = turn.turnId;
      session.shadowUtteranceTurnId = turnId;
      session.shadowUtteranceFinalized = false;
    }
    if (isFinal) {
      session.shadowUtteranceFinalized = true;
    }

    if (turn && !session.modelUserTranscriptInTurn) {
      turn.inputText = clean;
    }

    this.log(`[live] shadowEar id=${session.id} turn=#${turnId} final=${String(isFinal)} text="${clean.slice(0, 120)}"`);
    if (this.isRecentAssistantAcousticEcho(session, clean)) {
      return;
    }
    this.tryResolvePendingConfirmByVoice(session, clean);
    // Feed rawText (preserving any trailing space boundary) into mid-speech speculator EVEN while voice is active!
    this.tryRunFastDesktopCommands(session, rawText, turnId, isFinal);

    // Emit instant live user interim captions if `models/gemini-4-live` hasn't emitted them yet.
    const open = session.openTranscript.user;
    if (!session.modelUserTranscriptInTurn && (!open || open.fromShadow)) {
      const id = open?.id ?? `user_${++session.transcriptSeq}`;
      session.openTranscript.user = { id, text: clean, fromShadow: true };
      this.options.notifier.transcript({
        liveId: session.id,
        id,
        role: "user",
        text: clean,
        final: false,
        ts: Date.now(),
      });
    }
  }

  private clearFastCmdStates(session: ActiveLiveSession): void {
    session.fastCmdTurnId = 0;
    session.fastCmdMatchedKeys.clear();
    session.fastCmdLastExecutedAt.clear();
    session.fastCmdStates = [];
  }

  private resetFastCmdTurnIfNeeded(session: ActiveLiveSession, turnId: number): void {
    // Never downgrade `fastCmdTurnId` when a delayed shadowEar chunk arrives with an older turnId —
    // ping-ponging `#12 <-> #13` cleared `fastCmdMatchedKeys` and fired `open_app` 6× in 5s!
    if (turnId <= session.fastCmdTurnId) return;
    session.fastCmdTurnId = turnId;
    session.fastCmdMatchedKeys.clear();
    session.fastCmdStates = session.fastCmdStates.filter((entry) => entry.turnId === turnId);
  }

  private tryRunFastDesktopCommands(
    session: ActiveLiveSession,
    rawText: string,
    turnId: number,
    includeTrailing: boolean,
  ): number {
    if (
      session.mode !== "copilot" ||
      session.privacyReason ||
      !isRunningState(session.state) ||
      session.pendingConfirms.size > 0
    ) {
      return 0;
    }
    this.resetFastCmdTurnIfNeeded(session, turnId);
    const activeCanvasIds = [...session.canvasObjects.keys()];
    const rawCmds = extractMidSpeechFastCommands(rawText, session.fastCmdMatchedKeys, {
      activeCanvasIds,
      includeTrailing,
    });
    // Closing is not speculated: half a sentence is too little to close a window on. Stop there, so
    // later clauses don't run ahead of it.
    const stop = rawCmds.findIndex((cmd) => cmd.dedupGroup === "window_close");
    const now = Date.now();
    const cmds = (stop < 0 ? rawCmds : rawCmds.slice(0, stop)).filter((cmd) => {
      const lastTs = session.fastCmdLastExecutedAt.get(cmd.dedupKey);
      if (lastTs !== undefined && now - lastTs < FAST_CMD_COOLDOWN_MS) {
        return false;
      }
      session.fastCmdLastExecutedAt.set(cmd.dedupKey, now);
      return true;
    });
    if (cmds.length === 0) return 0;

    const startBargeInEpoch = session.bargeInEpoch;
    const startSteeringRev = session.steeringRev;
    for (const cmd of cmds) {
      const startedAt = Date.now();
      const call: BrainToolCall = {
        id: `fast_${randomBytes(3).toString("hex")}`,
        name: cmd.name,
        args: cmd.args,
      };
      // Serialize multi-clause fast commands (e.g. open Ghostty -> fullscreen -> zoom x3) so each
      // step lands on the newly focused window in causal order while still running mid-speech.
      const runPromise = session.guiLane.then(async (): Promise<Record<string, unknown>> => {
        if (
          this.active !== session ||
          session.bargeInEpoch !== startBargeInEpoch ||
          session.steeringRev !== startSteeringRev ||
          !isRunningState(session.state) ||
          session.privacyReason
        ) {
          return { ok: false, abortedReason: "barge_in" };
        }
        const execStart = Date.now();
        try {
          const res = await executeLiveTool(call, this.buildToolContext(session, session.spokeSinceUserTurn));
          const ms = Math.max(0, Date.now() - execStart);
          if (
            res.result.ok !== false &&
            this.active === session &&
            !session.privacyReason &&
            isRunningState(session.state) &&
            (cmd.dedupGroup === "open_app" || VISUAL_MUTATING_TOOLS.has(cmd.name))
          ) {
            // Immediately refresh the frame so `models/gemini-4-live` sees the newly opened app/state.
            session.lastFrameSentAt = 0;
            this.options.helper.sendLive(session.id, { t: "live.captureNow" });
          }
          this.log(
            `[live] fastCmd id=${session.id} turn=#${turnId} key=${cmd.dedupKey} tool=${cmd.name} ok=${String(res.result.ok)} ms=${ms}`,
          );
          return res.result;
        } catch (err: unknown) {
          const msg = redactLiveSecret(err instanceof Error ? err.message : String(err));
          this.log(`[live] fastCmdErr id=${session.id} key=${cmd.dedupKey} err=${msg}`);
          return { ok: false, error: msg };
        }
      });
      session.guiLane = runPromise.then(
        () => undefined,
        () => undefined,
      );
      session.fastCmdStates.push({
        turnId,
        group: cmd.dedupGroup,
        dedupKey: cmd.dedupKey,
        ...(cmd.dedupTarget ? { dedupTarget: cmd.dedupTarget } : {}),
        ts: startedAt,
        promise: runPromise,
      });
    }
    return cmds.length;
  }

  /**
   * Runs `fn` after every earlier GUI action has finished. A queued call that was barged out
   * (user spoke over it or grabbed the mouse) before its turn came is dropped, not replayed.
   */
  private runInGuiLane<T extends { result: Record<string, unknown>; scheduling: ToolScheduling }>(
    session: ActiveLiveSession,
    callId: string,
    fn: () => Promise<T>,
  ): Promise<T | { result: Record<string, unknown>; scheduling: ToolScheduling }> {
    const run = session.guiLane.then(async () => {
      if (this.active !== session || session.abortedToolIds.has(callId) || session.cancelledToolIds.has(callId)) {
        return { result: { ok: false, abortedReason: "barge_in", dispatched: false }, scheduling: "SILENT" as ToolScheduling };
      }
      return fn();
    });
    session.guiLane = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private buildToolContext(session: ActiveLiveSession, spokeAtCallStart: boolean) {
    return {
      mode: () => session.mode,
      epoch: () => session.bargeInEpoch,
      displayId: () => session.displayId,
      axDelta: session.axDelta,
      lastSentFrameAx: () => session.lastSentFrameAx,
      svgSynthGen: session.svgSynthGen,
      guard: session.guard,
      hub: this.options.hub,
      hasSpokenInTurn: () => spokeAtCallStart || session.spokeSinceUserTurn,
      clearConfirmOverlay: () => {
        this.pushOverlay(session, []);
      },
      execActions: (actions: LiveAction[], epoch: number, verifyAxMs?: number) =>
        this.execOnHelper(session, actions, epoch, verifyAxMs),
      clickText: (params: { text: string; near?: [number, number]; maxDist?: number; button?: "left" | "right"; clicks?: number; verifyAxMs?: number }) =>
        this.clickTextOnHelper(session, params),
      requestRoi: (rect: [number, number, number, number]) => this.requestRoiFromHelper(session, rect),
      steeringRev: () => session.steeringRev,
      ...(this.grounder && session.geminiApiKey && this.options.env?.()?.LINKSHELL_DIVE_GROUNDING !== "off"
        ? { ground: (target: string, hint?: [number, number]) => this.groundOnScreen(session, target, hint) }
        : {}),
      ...(this.operator && session.geminiApiKey
        ? { operate: (goal: string, callId: string) => this.operateOnScreen(session, goal, callId) }
        : {}),
      peekDisplay: (display?: string) => this.peekDisplayFromHelper(session, display),
      sendCanvas: (payload: Record<string, unknown>) => this.sendCanvasToHelper(session, payload),
      listCanvasIds: () => [...session.canvasObjects.keys()],
      listCanvasObjects: () => [...session.canvasObjects.values()],
      checkDuplicateSubmitType: (_text: string) => {
        const last = session.lastSubmittedType;
        if (!last) return false;
        return last.userTurnSeq === session.userTurnSeq && Date.now() - last.ts <= 3500;
      },
      recordSubmittedType: (text: string) => {
        session.lastSubmittedType = { text, ts: Date.now(), userTurnSeq: session.userTurnSeq };
      },
      requestEndSession: (reason: string) => this.scheduleGracefulAutoStop(session, reason),
      setOverlay: (items: LiveOverlayItem[]) => this.pushOverlay(session, items),
      awaitConfirm: (decision: GuardDecision, actionKind: string) => this.awaitConfirm(session, decision, actionKind),
      recallMemory: (query: string, limit?: number) => this.memory.recall(query, limit),
      recordFact: (fact: Parameters<LiveMemoryStore["recordVerifiedFact"]>[0]) => {
        if (!session.privacyReason) {
          this.memory.recordVerifiedFact(fact);
        }
      },
      queryWorkspace: () => this.queryWorkspaceFromHelper(session, DEFAULT_WORKSPACE_WAIT_MS),
      manageWindow: (action: WindowAction, app?: string, bundleId?: string) =>
        this.manageWindowOnHelper(session, action, app, bundleId),
      focusIntent: () => {
        const intent = session.focusIntent;
        if (!intent || Date.now() - intent.ts > FOCUS_INTENT_TTL_MS) return undefined;
        return { app: intent.app, ...(intent.bundleId ? { bundleId: intent.bundleId } : {}) };
      },
      setFocusIntent: (intent: { app: string; bundleId?: string } | undefined) => {
        session.focusIntent = intent ? { ...intent, ts: Date.now() } : undefined;
      },
      appMenu: (action: "list" | "trigger", query?: string, app?: string, bundleId?: string, repeat?: number) =>
        this.appMenuOnHelper(session, action, query, app, bundleId, repeat),
      webSearchRunner: this.options.webSearchRunner,
      browserRunner: this.options.browserRunner,
      systemSkillRunner: this.options.systemSkillRunner,
      openRunner: this.options.openRunner,
      shellRunner: this.options.shellRunner,
      writeFileRunner: this.options.writeFileRunner,
      installedAppsProvider: this.options.installedAppsProvider,
      geminiApiKey: session.geminiApiKey,
      env: this.options.env?.(),
      onActionTranscript: (summary: string) => {
        this.options.notifier.transcript({
          liveId: session.id,
          id: `act_${++session.transcriptSeq}`,
          role: "action",
          text: summary,
          final: true,
          ts: Date.now(),
        });
      },
    };
  }

  private async runSingleToolCall(
    session: ActiveLiveSession,
    call: BrainToolCall,
    callTurn: ActiveTurnTrace,
  ): Promise<BrainToolResponse | undefined> {
    const spokeAtCallStart = session.spokeSinceUserTurn;
    const callStartedAt = Date.now();
    const safeArgs = sanitizeLiveTraceText(formatSafeToolArgs(call.name, call.args), 200);

    // Freefall L-1 anti-duplicate guard: if this exact action was already fired locally in <20ms
    // during this turn (single-clause OR mid-speech streaming clause), await its result instead
    // of double-opening or double-toggling fullscreen / double-scrolling / double-zooming.
    const fast = session.fastCmdStates.find(
      (entry) => callStartedAt - entry.ts <= 10_000 && matchesFastCommandDedup(call, entry.group, entry.dedupTarget),
    );
    if (fast) {
      const fastResult = await fast.promise;
      if (this.active !== session) return undefined;
      if (fastResult.ok !== false) {
        const latencyMs = Math.max(0, Date.now() - callStartedAt);
        const scheduling = spokeAtCallStart || session.spokeSinceUserTurn ? "SILENT" : "WHEN_IDLE";
        this.log(`[live] fastCmdDedup id=${session.id} name=${call.name} key=${fast.dedupKey} ms=${latencyMs}`);
        callTurn.toolCalls.push({
          id: call.id,
          name: call.name,
          args: safeArgs,
          latencyMs,
          ok: true,
          scheduling,
        });
        return {
          id: call.id,
          name: call.name,
          result: { ...fastResult, ok: true, alreadyExecutedLocally: true },
          scheduling,
        };
      }
    }

    session.inFlightToolIds.add(call.id);
    session.inFlightToolTurns.set(call.id, callTurn.turnId);
    session.abortedToolIds.delete(call.id);
    try {
      const run = () => executeLiveTool(call, this.buildToolContext(session, spokeAtCallStart));
      const res = isGuiLaneTool(call.name) ? await this.runInGuiLane(session, call.id, run) : await run();

      const wasServerCancelled = session.cancelledToolIds.delete(call.id);
      const wasLocallyAborted = session.abortedToolIds.delete(call.id);
      session.inFlightToolIds.delete(call.id);
      session.inFlightToolTurns.delete(call.id);
      if (session.inFlightToolIds.size === 0) {
        session.inFlightTurnInputCompact = undefined;
      }

      if (this.active !== session || wasServerCancelled) return undefined;
      if (wasLocallyAborted) {
        // Close the pending function call quietly so Gemini learns human took over without talking over them.
        return {
          id: call.id,
          name: call.name,
          result: { ok: false, abortedReason: session.privacyReason ? "privacy" : "barge_in" },
          scheduling: "SILENT",
        };
      }

      if (VERIFIED_MEMORY_TOOLS.has(call.name) && res.result.ok === true && !session.privacyReason) {
        if (session.verifiedActions.length >= MAX_REFLECT_RECORDS) {
          session.verifiedActions.shift();
        }
        session.verifiedActions.push({
          tool: call.name,
          args: call.args,
          ok: true,
          result: res.result,
          ts: Date.now(),
        });
      }

      // Repeat-loop / no-op breaker: if the identical tool+args ran right before after a
      // failure, visualChanged===false, or onActiveDisplay===false, steer Dive to switch strategy.
      const sig = stableToolSignature(call.name, call.args);
      const hadNoEffect =
        res.result.ok === false ||
        res.result.visualChanged === false ||
        res.result.onActiveDisplay === false;
      const prev = session.recentToolCalls.at(-1);
      let finalResult = res.result;
      let finalScheduling = res.scheduling;
      if (prev && prev.sig === sig && (prev.hadNoEffect || hadNoEffect)) {
        const existingHint = typeof finalResult.hint === "string" && finalResult.hint ? `${finalResult.hint} ` : "";
        finalResult = { ...finalResult, repeatDetected: true, hint: `${existingHint}${REPEAT_LOOP_HINT}` };
        finalScheduling = "WHEN_IDLE";
      }
      session.recentToolCalls.push({ sig, hadNoEffect });
      if (session.recentToolCalls.length > 2) {
        session.recentToolCalls.shift();
      }

      const latencyMs = Math.max(0, Date.now() - callStartedAt);
      callTurn.toolCalls.push({
        id: call.id,
        name: call.name,
        args: safeArgs,
        latencyMs,
        scheduling: finalScheduling,
        ...extractToolTraceFields(finalResult),
      });

      const extra = [
        typeof finalResult.onActiveDisplay === "boolean" ? `onActiveDisplay=${String(finalResult.onActiveDisplay)}` : "",
        typeof finalResult.visualChanged === "boolean" ? `visualChanged=${String(finalResult.visualChanged)}` : "",
        finalResult.repeatDetected === true ? "repeatLoop=true" : "",
        typeof finalResult.error === "string" ? `err=${redactLiveSecret(finalResult.error).slice(0, 80)}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      this.log(
        `[live] toolDone id=${session.id} name=${call.name} ok=${String(finalResult.ok)} ms=${latencyMs} sched=${finalScheduling}${extra ? ` ${extra}` : ""}`,
      );
      return { id: call.id, name: call.name, result: finalResult, scheduling: finalScheduling };
    } catch (error) {
      const wasServerCancelled = session.cancelledToolIds.delete(call.id);
      const wasLocallyAborted = session.abortedToolIds.delete(call.id);
      session.inFlightToolIds.delete(call.id);
      session.inFlightToolTurns.delete(call.id);
      if (session.inFlightToolIds.size === 0) {
        session.inFlightTurnInputCompact = undefined;
      }

      if (this.active !== session || wasServerCancelled) return undefined;
      const latencyMs = Math.max(0, Date.now() - callStartedAt);
      const safeErr = sanitizeLiveTraceText(error instanceof Error ? error.message : String(error), 200);
      callTurn.toolCalls.push({
        id: call.id,
        name: call.name,
        args: safeArgs,
        latencyMs,
        ok: false,
        scheduling: wasLocallyAborted ? "SILENT" : "WHEN_IDLE",
        error: safeErr,
      });
      this.log(`[live] toolErr id=${session.id} name=${call.name} ms=${latencyMs} err=${safeErr}`);
      return {
        id: call.id,
        name: call.name,
        result: { ok: false, error: safeErr },
        scheduling: wasLocallyAborted ? "SILENT" : "WHEN_IDLE",
      };
    }
  }

  /** The screen as it is now, or nothing when Dive may not look. */
  private async freshFrame(session: ActiveLiveSession): Promise<Buffer | undefined> {
    if (session.privacyReason) return undefined;
    session.lastFrameSentAt = 0;
    this.options.helper.sendLive(session.id, { t: "live.captureNow", skipAx: true });
    await this.waitForPostActionFrame(session, DEFAULT_POST_ACTION_FRAME_WAIT_MS);
    const frame = session.latestVideoFrame;
    if (!frame || session.privacyReason || this.active !== session) return undefined;
    if (frame.displayGen !== undefined && frame.displayGen < session.displayGen) return undefined;
    return frame.payload;
  }

  private recordSideUsage(session: ActiveLiveSession, usage: GenerateContentUsage): void {
    session.guard.recordSideUsage(usage.promptTokenCount ?? 0, (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0));
  }

  private async groundOnScreen(
    session: ActiveLiveSession,
    target: string,
    hint?: [number, number],
  ): Promise<GroundingResult | undefined> {
    const apiKey = session.geminiApiKey;
    if (!this.grounder || !apiKey) return undefined;
    // An earlier action in this batch may have changed the screen: look again before pointing.
    const jpeg = await this.freshFrame(session);
    if (!jpeg) return undefined;
    const onUsage = (u: GenerateContentUsage) => this.recordSideUsage(session, u);
    const result = await this.grounder.locate({ apiKey, env: this.options.env?.(), jpeg, target, onUsage, ...(hint ? { hint } : {}) });
    if (result) {
      this.log(`[live] grounded id=${session.id} model=${result.model} ms=${result.ms} result=${result.kind}`);
    }
    return result;
  }

  private async operateOnScreen(session: ActiveLiveSession, goal: string, callId: string): Promise<Record<string, unknown>> {
    const apiKey = session.geminiApiKey;
    if (!this.operator || !apiKey) return { ok: false, error: "operate unavailable" };
    const epoch = session.bargeInEpoch;
    const steering = session.steeringRev;
    const aborted = () =>
      this.active !== session ||
      session.bargeInEpoch !== epoch ||
      session.steeringRev !== steering ||
      Boolean(session.privacyReason) ||
      session.cancelledToolIds.has(callId) ||
      session.abortedToolIds.has(callId) ||
      session.guard.isBudgetExceeded();
    const startedAt = Date.now();
    let step = 0;
    const outcome = await this.operator(goal, {
      apiKey,
      env: this.options.env?.(),
      tools: ACTION_TOOLS,
      aborted,
      confirm: (summary) => this.awaitConfirm(session, { requireConfirm: true, reason: "任务里没有提到的操作", summary }, "click"),
      onUsage: (u) => this.recordSideUsage(session, u),
      screen: async () => {
        if (step > 0) await new Promise((r) => setTimeout(r, OPERATOR_SETTLE_MS));
        return this.freshFrame(session);
      },
      execute: async (name, args) => {
        step += 1;
        const base = this.buildToolContext(session, true);
        const hint = typeof args.x === "number" && typeof args.y === "number" ? ([args.x / 1000, args.y / 1000] as [number, number]) : undefined;
        // This model points well on its own: its point stands, with no second model asked.
        const ctx = { ...base, operate: undefined, ground: hint ? async (): Promise<GroundingResult> => ({ kind: "point", point: hint, model: "operator", ms: 0 }) : undefined };
        const res = await executeLiveTool({ id: `${callId}_${step}`, name, args }, ctx);
        this.log(`[live] operate step=${step} id=${session.id} tool=${name} ${formatSafeToolArgs(name, args).slice(0, 160)} ok=${String(res.result.ok)}`);
        return res.result;
      },
    });
    this.log(`[live] operate done id=${session.id} ok=${String(outcome.ok)} steps=${outcome.steps} ms=${Date.now() - startedAt}${outcome.abortedReason ? ` reason=${outcome.abortedReason}` : ""}`);
    return { ...outcome };
  }

  private requestRoiFromHelper(session: ActiveLiveSession, rect: [number, number, number, number]): Promise<boolean> {
    const reqId = `roi_${randomBytes(4).toString("hex")}`;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (delivered: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.roiWaiters.delete(onFrame);
        resolve(delivered);
      };
      const onFrame = () => finish(true);
      const timer = setTimeout(() => finish(false), this.roiWaitMs);
      timer.unref?.();
      session.roiWaiters.add(onFrame);
      this.options.helper.sendLive(session.id, { t: "live.roi", reqId, rect });
    });
  }

  private scheduleGracefulAutoStop(session: ActiveLiveSession, reason: string): void {
    session.pendingAutoStop = { reason, turnFinished: false };
    this.log(`[live] autoStop armed id=${session.id} reason=${reason}`);
    // Safety ceiling so the session always closes even if Gemini finishes silently without audio.
    this.armAutoStopTimer(session, AUTO_STOP_MAX_WAIT_MS);
  }

  private armAutoStopTimer(session: ActiveLiveSession, delayMs: number): void {
    if (session.autoStopTimer) clearTimeout(session.autoStopTimer);
    this.clearFastCmdStates(session);
    session.autoStopTimer = setTimeout(() => {
      session.autoStopTimer = undefined;
      const pending = session.pendingAutoStop;
      session.pendingAutoStop = undefined;
      if (this.active === session && pending) {
        void this.stop(session.id, pending.reason);
      }
    }, delayMs);
    session.autoStopTimer.unref?.();
  }

  private cancelPendingAutoStop(session: ActiveLiveSession): void {
    if (!session.pendingAutoStop) return;
    session.pendingAutoStop = undefined;
    if (session.autoStopTimer) {
      clearTimeout(session.autoStopTimer);
      session.autoStopTimer = undefined;
    }
    this.log(`[live] autoStop cancelled id=${session.id}`);
  }

  private async sendCanvasToHelper(
    session: ActiveLiveSession,
    payload: Record<string, unknown>,
  ): Promise<CanvasCommandResult> {
    const reqId = `cvs_${randomBytes(4).toString("hex")}`;
    const action = String(payload.action ?? "");
    const res = await new Promise<CanvasCommandResult>((resolve) => {
      const timer = setTimeout(() => {
        session.canvasWaiters.delete(reqId);
        resolve({ ok: false, error: "helper canvas timeout" });
      }, DEFAULT_CANVAS_WAIT_MS);
      timer.unref?.();
      session.canvasWaiters.set(reqId, { resolve, timer });
      this.options.helper.sendLive(session.id, { ...payload, t: "live.canvas", reqId });
    });
    if (res.ok) {
      session.lastFrameSentAt = 0;
      if (action === "clear") {
        session.canvasObjects.clear();
      } else if (action === "remove" && res.id) {
        session.canvasObjects.delete(res.id);
      } else if (res.id && (action === "upsert_card" || action === "highlight_text" || action === "annotate" || action === "svg" || action === "move" || action === "patch_svg")) {
        const prev = session.canvasObjects.get(res.id);
        const title = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : prev?.title;
        const label = typeof payload.label === "string" && payload.label.trim() ? payload.label.trim() : prev?.label;
        const prompt = typeof payload.prompt === "string" && payload.prompt.trim() ? payload.prompt.trim() : prev?.prompt;
        const payloadRect =
          Array.isArray(payload.rect) &&
          payload.rect.length === 4 &&
          payload.rect.every((n) => typeof n === "number" && Number.isFinite(n))
            ? ([payload.rect[0], payload.rect[1], payload.rect[2], payload.rect[3]] as [number, number, number, number])
            : undefined;
        const explicitAnchor = typeof payload.anchor === "string" && payload.anchor.trim() ? payload.anchor.trim() : undefined;
        const anchor = explicitAnchor ?? (action === "move" && payloadRect ? undefined : prev?.anchor);
        const rect = res.rect ?? payloadRect ?? prev?.rect;
        session.canvasObjects.set(res.id, {
          id: res.id,
          kind: res.kind ?? prev?.kind ?? (action === "upsert_card" ? "card" : action === "svg" || action === "patch_svg" ? "svg" : action),
          ...(title ? { title } : {}),
          ...(label ? { label } : {}),
          ...(prompt ? { prompt } : {}),
          ...(anchor ? { anchor } : {}),
          ...(rect ? { rect } : {}),
        });
      }
    }
    this.log(
      `[live] canvas id=${session.id} action=${action}${res.id ? ` obj=${res.id}` : ""} -> ok=${res.ok}${
        res.matchedBy ? ` by=${res.matchedBy}` : ""
      }${res.error ? ` err=${redactLiveSecret(res.error)}` : ""}`,
    );
    return { ...res, activeIds: [...session.canvasObjects.keys()] };
  }

  private async peekDisplayFromHelper(session: ActiveLiveSession, display?: string): Promise<PeekDisplayResult> {
    const reqId = `peek_${randomBytes(4).toString("hex")}`;
    // Wait for BOTH the helper's `live.peekDisplay.result` metadata AND the binary JPEG frame
    // (`roiWaiters`) so the peeked display screenshot reaches Gemini BEFORE `toolResponse`.
    let frameReceived = false;
    const framePromise = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        session.roiWaiters.delete(onFrame);
        resolve(ok);
      };
      const onFrame = () => {
        frameReceived = true;
        finish(true);
      };
      const t = setTimeout(() => finish(false), DEFAULT_PEEK_WAIT_MS);
      t.unref?.();
      session.roiWaiters.add(onFrame);
    });

    const metaRes = await new Promise<PeekDisplayResult>((resolve) => {
      const timer = setTimeout(() => {
        session.peekWaiters.delete(reqId);
        resolve({ ok: false, windows: [], error: "helper peek_display timeout" });
      }, DEFAULT_PEEK_WAIT_MS);
      timer.unref?.();
      session.peekWaiters.set(reqId, { resolve, timer });
      this.options.helper.sendLive(session.id, {
        t: "live.peekDisplay",
        reqId,
        ...(display ? { display } : {}),
      });
    });

    const delivered = metaRes.ok ? (frameReceived ? true : await Promise.race([framePromise, new Promise<boolean>((r) => setTimeout(() => r(frameReceived), 250))])) : false;
    this.log(
      `[live] peekDisplay id=${session.id} spec=${display ?? "other"} -> ok=${metaRes.ok} display=${metaRes.display?.id ?? "?"} frame=${delivered} windows=${metaRes.windows.length}`,
    );
    return { ...metaRes, frameDelivered: delivered };
  }

  private async clickTextOnHelper(
    session: ActiveLiveSession,
    params: { text: string; near?: [number, number]; maxDist?: number; button?: "left" | "right"; clicks?: number; verifyAxMs?: number },
  ): Promise<ClickTextResult> {
    const startBargeInEpoch = session.bargeInEpoch;
    const runAttempt = (execEpoch: number): Promise<ClickTextResult> => {
      const reqId = `ctxt_${randomBytes(4).toString("hex")}`;
      const expectedDisplayGen = session.latestVideoFrame?.displayGen ?? session.displayGen;
      const expectedSteeringRev = session.steeringRev;
      if (session.activeTurn && session.activeTurn.frameAgeAtActionMs === undefined && session.latestVideoFrame) {
        const refTs = session.latestVideoFrame.captureTsMs ?? session.latestVideoFrame.receivedAt;
        session.activeTurn.frameAgeAtActionMs = Math.max(0, Date.now() - refTs);
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          session.clickTextWaiters.delete(reqId);
          resolve({ ok: false, epoch: session.helperEpoch, completed: 0, abortedReason: "error", error: "helper clickText timeout" });
        }, 12_000);
        timer.unref?.();
        session.clickTextWaiters.set(reqId, { resolve, timer });
        this.options.helper.sendLive(session.id, {
          t: "live.clickText",
          reqId,
          epoch: execEpoch,
          displayGen: expectedDisplayGen,
          ...(expectedSteeringRev > 0 ? { steeringRev: expectedSteeringRev } : {}),
          text: params.text,
          ...(params.near ? { near: params.near } : {}),
          ...(params.maxDist !== undefined ? { maxDist: params.maxDist } : {}),
          ...(params.button ? { button: params.button } : {}),
          ...(params.clicks ? { clicks: params.clicks } : {}),
          ...(params.verifyAxMs !== undefined ? { verifyAxMs: params.verifyAxMs } : {}),
        });
      });
    };

    let res = await runAttempt(session.helperEpoch);
    if (
      !res.ok &&
      res.abortedReason === "barge_in" &&
      res.error === "stale epoch" &&
      this.active === session &&
      session.bargeInEpoch === startBargeInEpoch &&
      isRunningState(session.state) &&
      !session.privacyReason
    ) {
      session.helperEpoch = res.epoch;
      res = await runAttempt(session.helperEpoch);
    }

    if (res.abortedReason === "stale_observation" || res.abortedReason === "superseded") {
      if (session.activeTurn) {
        session.activeTurn.staleRejectedCount += 1;
      }
    }

    const hitStr = res.hitElement ? ` hit=${res.hitElement.app}:${res.hitElement.role}${res.hitElement.title ? `(${res.hitElement.title.slice(0, 20)})` : ""}` : "";
    this.log(
      `[live] clickText id=${session.id} text="${params.text.slice(0, 28)}" -> ok=${res.ok}${res.matchedBy ? ` by=${res.matchedBy}` : ""}${
        res.clickedPoint ? ` pt=(${res.clickedPoint[0].toFixed(3)},${res.clickedPoint[1].toFixed(3)})` : ""
      }${hitStr}${res.visualChanged !== undefined ? ` visualChanged=${res.visualChanged}` : ""}${
        res.effectObserved !== undefined ? ` effect=${res.effectObserved}` : ""
      }${res.execMs !== undefined ? ` execMs=${res.execMs}` : ""}${
        res.error ? ` err=${redactLiveSecret(res.error)}` : ""
      }`,
    );
    if (res.ok) {
      session.lastFrameSentAt = 0;
    }
    return res;
  }

  private queryWorkspaceFromHelper(session: ActiveLiveSession, timeoutMs: number): Promise<WorkspaceResult> {
    const reqId = `ws_${randomBytes(4).toString("hex")}`;
    return new Promise<WorkspaceResult>((resolve) => {
      const timer = setTimeout(() => {
        session.workspaceWaiters.delete(reqId);
        resolve({ ok: false, windows: [], error: "helper workspace timeout" });
      }, timeoutMs);
      timer.unref?.();
      session.workspaceWaiters.set(reqId, { resolve, timer });
      this.options.helper.sendLive(session.id, { t: "live.workspace", reqId });
    });
  }

  private async manageWindowOnHelper(
    session: ActiveLiveSession,
    action: WindowAction,
    app?: string,
    bundleId?: string,
  ): Promise<WindowActionResult> {
    const reqId = `win_${randomBytes(4).toString("hex")}`;
    const res = await new Promise<WindowActionResult>((resolve) => {
      const timer = setTimeout(() => {
        session.windowWaiters.delete(reqId);
        resolve({ ok: false, error: "helper window timeout" });
      }, DEFAULT_WINDOW_WAIT_MS);
      timer.unref?.();
      session.windowWaiters.set(reqId, { resolve, timer });
      this.options.helper.sendLive(session.id, {
        t: "live.window",
        reqId,
        action,
        ...(app ? { app } : {}),
        ...(bundleId ? { bundleId } : {}),
      });
    });
    if (res.ok) {
      // Allow immediate post-window-change frame through so Dive sees the moved/tiled window right away.
      session.lastFrameSentAt = 0;
    }
    this.log(
      `[live] window id=${session.id} action=${action}${app ? ` app=${app}` : ""}${bundleId ? ` bundle=${bundleId}` : ""} -> ok=${res.ok}${
        res.onActiveDisplay !== undefined ? ` onActiveDisplay=${res.onActiveDisplay}` : ""
      }${res.movedToDisplay ? ` movedTo=${res.movedToDisplay}` : ""}${res.error ? ` err=${redactLiveSecret(res.error)}` : ""}`,
    );
    return res;
  }

  private async appMenuOnHelper(
    session: ActiveLiveSession,
    action: "list" | "trigger",
    query?: string,
    app?: string,
    bundleId?: string,
    repeat = 1,
  ): Promise<AppMenuResult> {
    const reqId = `menu_${randomBytes(4).toString("hex")}`;
    const res = await new Promise<AppMenuResult>((resolve) => {
      const timer = setTimeout(() => {
        session.menuWaiters.delete(reqId);
        resolve({ ok: false, action, error: "helper menu timeout" });
      }, DEFAULT_WINDOW_WAIT_MS);
      timer.unref?.();
      session.menuWaiters.set(reqId, { resolve, timer });
      this.options.helper.sendLive(session.id, {
        t: "live.menu",
        reqId,
        action,
        ...(query ? { query } : {}),
        ...(app ? { app } : {}),
        ...(bundleId ? { bundleId } : {}),
        ...(repeat > 1 ? { repeat } : {}),
      });
    });
    if (action === "trigger" && res.ok) {
      session.lastFrameSentAt = 0;
    }
    this.log(
      `[live] menu id=${session.id} action=${action} query="${(query ?? "").slice(0, 32)}" -> ok=${res.ok}${
        res.matchedPath ? ` matched="${res.matchedPath}"` : ""
      }${res.screenChanged !== undefined ? ` screenChanged=${res.screenChanged}` : ""}${
        res.error ? ` err=${redactLiveSecret(res.error)}` : ""
      }`,
    );
    return res;
  }

  private async execOnHelper(
    session: ActiveLiveSession,
    actions: LiveAction[],
    _epoch: number,
    verifyAxMs = 120,
  ): Promise<ExecResult> {
    const startBargeInEpoch = session.bargeInEpoch;
    const summary = summarizeActions(actions);
    const runAttempt = (execEpoch: number): Promise<ExecResult> => {
      const reqId = `exec_${randomBytes(4).toString("hex")}`;
      const expectedDisplayGen = session.latestVideoFrame?.displayGen ?? session.displayGen;
      const expectedSteeringRev = session.steeringRev;
      if (session.activeTurn && session.activeTurn.frameAgeAtActionMs === undefined && session.latestVideoFrame) {
        const refTs = session.latestVideoFrame.captureTsMs ?? session.latestVideoFrame.receivedAt;
        session.activeTurn.frameAgeAtActionMs = Math.max(0, Date.now() - refTs);
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          session.execWaiters.delete(reqId);
          resolve({ ok: false, epoch: session.helperEpoch, completed: 0, abortedReason: "error", error: "helper exec timeout" });
        }, 15_000);
        timer.unref?.();
        session.execWaiters.set(reqId, { resolve, timer });
        this.options.helper.sendLive(session.id, {
          t: "live.exec",
          reqId,
          epoch: execEpoch,
          displayGen: expectedDisplayGen,
          ...(expectedSteeringRev > 0 ? { steeringRev: expectedSteeringRev } : {}),
          actions,
          verifyAxMs,
        });
      });
    };

    let res = await runAttempt(session.helperEpoch);

    // Defensive recovery for older Mac helpers that don't handle host->helper `live.bargeIn`:
    // if no new human barge-in happened during execution and helper reported "stale epoch",
    // resync `helperEpoch` from helper's authoritative epoch and retry once cleanly.
    if (
      !res.ok &&
      res.abortedReason === "barge_in" &&
      res.error === "stale epoch" &&
      this.active === session &&
      session.bargeInEpoch === startBargeInEpoch &&
      isRunningState(session.state) &&
      !session.privacyReason
    ) {
      this.log(`[live] exec resync id=${session.id} helperEpoch=${res.epoch} actions=${summary}`);
      session.helperEpoch = res.epoch;
      res = await runAttempt(session.helperEpoch);
    }

    const hitStr = res.hitElement
      ? ` hit=${res.hitElement.app}:${res.hitElement.role}${res.hitElement.title ? `(${res.hitElement.title.slice(0, 20)})` : ""}`
      : "";
    this.log(
      `[live] exec id=${session.id} epoch=${res.epoch} actions=${summary} -> ok=${res.ok} completed=${res.completed}${
        res.clickedPoint ? ` pt=(${res.clickedPoint[0].toFixed(3)},${res.clickedPoint[1].toFixed(3)})` : ""
      }${hitStr}${res.visualChanged !== undefined ? ` visualChanged=${res.visualChanged}` : ""}${
        res.visualDiff !== undefined ? ` visualDiff=${res.visualDiff.toFixed(1)}` : ""
      }${res.abortedReason ? ` aborted=${res.abortedReason}` : ""}${res.error ? ` err=${redactLiveSecret(res.error)}` : ""}`,
    );

    if (res.abortedReason === "stale_observation" || res.abortedReason === "superseded") {
      if (session.activeTurn) session.activeTurn.staleRejectedCount += 1;
    }
    if (res.ok) {
      // Allow the immediate post-action settle frame straight through to Gemini without 1fps throttle.
      session.lastFrameSentAt = 0;
    }
    return res;
  }

  private tryResolvePendingConfirmByVoice(session: ActiveLiveSession, spoken: string): void {
    if (session.pendingConfirms.size === 0) return;
    const text = spoken.trim();
    if (!text) return;
    const deny = /(取消|拒绝|不要|算了|别|停下|\bcancel\b|\bdeny\b|\bstop\b|\bno\b)/i.test(text);
    const allow = !deny && /(确认|允许|同意|继续|执行|好的|可以|行|是的|\bconfirm\b|\ballow\b|\byes\b|\bok\b)/i.test(text);
    if (!deny && !allow) return;
    const actionIds = [...session.pendingConfirms.keys()];
    for (const actionId of actionIds) {
      this.confirm(session.id, actionId, allow, false);
    }
    this.log(`[live] confirmByVoice id=${session.id} allow=${allow} count=${actionIds.length} text="${text.slice(0, 48)}"`);
  }

  private awaitConfirm(session: ActiveLiveSession, decision: GuardDecision, actionKind: string): Promise<boolean> {
    const actionId = `cfm_${randomBytes(4).toString("hex")}`;
    session.state = "awaiting_confirm";
    this.clearThinkingTimer(session);
    this.emitState(session);
    this.options.notifier.confirmRequired({
      liveId: session.id,
      actionId,
      summary: decision.summary ?? "高危操作确认",
      reason: decision.reason ?? "需要确认",
      ...(decision.targetRect ? { targetRect: decision.targetRect } : {}),
      actionKind,
    });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!session.pendingConfirms.delete(actionId)) return;
        resolve(false);
        if (this.active === session && session.pendingConfirms.size === 0 && session.state === "awaiting_confirm") {
          session.state = session.mode === "tutor" ? "tutor" : "active";
          session.activity = session.inFlightToolIds.size > 0 ? "acting" : "listening";
          this.emitState(session);
        }
      }, CONFIRM_TIMEOUT_MS);
      timer.unref?.();
      session.pendingConfirms.set(actionId, { ruleKey: decision.ruleKey, resolve, timer });
    });
  }

  private pushOverlay(session: ActiveLiveSession, items: LiveOverlayItem[]): void {
    session.overlaySeq += 1;
    // Allow the next captured desktop frame straight through so Dive sees its own overlays immediately.
    session.lastFrameSentAt = 0;
    const payload = { liveId: session.id, epoch: session.bargeInEpoch, seq: session.overlaySeq, items };
    this.options.helper.sendLive(session.id, { t: "live.overlay", epoch: payload.epoch, seq: payload.seq, items });
    this.options.notifier.overlay(payload);
  }

  private emitState(session: ActiveLiveSession, error?: string): void {
    const payload = {
      liveId: session.id,
      state: session.state,
      activity: session.activity,
      mode: session.mode,
      epoch: session.bargeInEpoch,
      displayId: session.displayId,
      ...(session.privacyReason ? { privacyReason: session.privacyReason } : {}),
      ...(error ? { error } : {}),
      provider: session.profile.provider,
      model: session.profile.model,
    };
    this.options.notifier.state(payload);
    if (this.active === session) {
      this.options.helper.sendLive(session.id, {
        t: "live.status",
        state: session.state,
        activity: session.activity,
        mode: session.mode,
        ...(session.privacyReason ? { privacyReason: session.privacyReason } : {}),
      });
    }
  }
}
