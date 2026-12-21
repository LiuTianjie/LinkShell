import { z } from "zod";

/**
 * LinkShell Live wire protocol (additive on `HOST_PROTOCOL = 5`, gated by
 * `machine.info.capabilities.live`). Shared by `@linkshell/host`,
 * `@linkshell/client-core`, desktop UI, and mobile apps.
 */

// ── Shared Transport / Binary Constants ─────────────────────────────────

/** `PKT_AUDIO` logical channel assignments (0..=3). */
export const LIVE_AUDIO_CH_DESKTOP = 0;
export const LIVE_AUDIO_CH_VIRTUAL_MIC = 1;
export const LIVE_AUDIO_CH_AI = 2;
export const LIVE_AUDIO_CH_MIC = 3;

/** Compact binary `PKT_INPUT_BUNDLE` kind & reason codes for instant barge-in. */
export const LIVE_BARGE_IN_INPUT_KIND = 10;
export const LIVE_BARGE_IN_TOUCH_OR_MOUSE = 0;
export const LIVE_BARGE_IN_KEYBOARD = 1;
export const LIVE_BARGE_IN_EMERGENCY_STOP = 2;
export const LIVE_BARGE_IN_SPEECH_END = 3;

// ── Core Enums & Primitives ─────────────────────────────────────────────

const empty = z.looseObject({});
const okResultSchema = z.object({ ok: z.literal(true) });
const norm01 = z.number().finite().min(0).max(1);
const nonNegInt = z.number().int().nonnegative();
const liveIdField = z.string().min(1);
const sampleRateField = z.number().int().min(8000).max(96_000);

export const liveNormalizedRectSchema = z.tuple([norm01, norm01, norm01, norm01]);
export type LiveNormalizedRect = z.infer<typeof liveNormalizedRectSchema>;

export const liveNormalizedPointSchema = z.tuple([norm01, norm01]);
export type LiveNormalizedPoint = z.infer<typeof liveNormalizedPointSchema>;

export const liveModeSchema = z.enum(["tutor", "copilot"]);
export type LiveMode = z.infer<typeof liveModeSchema>;

export const liveStateSchema = z.enum([
  "idle",
  "connecting",
  "tutor",
  "active",
  "awaiting_confirm",
  "paused_privacy",
  "human_override",
  "emergency_stop",
  "error",
]);
export type LiveState = z.infer<typeof liveStateSchema>;

export const diveActivitySchema = z.enum([
  "idle",
  "listening",
  "thinking",
  "speaking",
  "acting",
]);
export type DiveActivity = z.infer<typeof diveActivitySchema>;

export const LIVE_KNOWN_PROVIDERS = ["gemini-live", "qwen-omni"] as const;
export type KnownLiveProvider = (typeof LIVE_KNOWN_PROVIDERS)[number];
/** Extensible provider identifier (`"gemini-live"`, `"qwen-omni"`, or custom). */
export type LiveProvider = KnownLiveProvider | (string & {});
export const liveProviderSchema = z.string().min(1).max(64) as unknown as z.ZodType<LiveProvider, LiveProvider>;

export const liveVoiceModeSchema = z.enum(["handsfree", "ptt"]);
export type LiveVoiceMode = z.infer<typeof liveVoiceModeSchema>;

export const liveBargeInReasonSchema = z.enum(["human_input", "voice", "stop"]);
export type LiveBargeInReason = z.infer<typeof liveBargeInReasonSchema>;

export const LIVE_PRIVACY_REASONS = ["secure_input", "password_app", "secure_field", "screen_locked"] as const;
export type KnownLivePrivacyReason = (typeof LIVE_PRIVACY_REASONS)[number];
export type LivePrivacyReason = KnownLivePrivacyReason | (string & {});
export const livePrivacyReasonSchema = z.string().min(1).max(64) as unknown as z.ZodType<LivePrivacyReason, LivePrivacyReason>;

export const liveFenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("full") }),
  z.object({ kind: z.literal("display"), displayId: z.string().min(1).max(128) }),
  z.object({ kind: z.literal("apps"), bundleIds: z.array(z.string().min(1).max(256)).min(1).max(64) }),
]);
export type LiveFence = z.infer<typeof liveFenceSchema>;

// ── Vector Overlay Primitives (PKT_CONTROL & RPC `live.overlay`) ────────

export const liveOverlayColorSchema = z.enum(["accent", "warn", "ok", "danger"]);
export type LiveOverlayColor = z.infer<typeof liveOverlayColorSchema>;

export const liveCursorStateSchema = z.enum(["idle", "move", "click", "think"]);
export type LiveCursorState = z.infer<typeof liveCursorStateSchema>;

/** Normalized [0, 1] display-space overlay items (top-left origin). */
export const liveOverlayItemSchema = z.discriminatedUnion("k", [
  z.object({
    k: z.literal("cursor"),
    id: z.string().min(1).max(40).optional(),
    x: norm01,
    y: norm01,
    s: liveCursorStateSchema.optional(),
    label: z.string().max(80).optional(),
  }),
  z.object({
    k: z.literal("box"),
    id: z.string().min(1).max(40),
    r: liveNormalizedRectSchema,
    c: liveOverlayColorSchema.optional(),
    label: z.string().max(80).optional(),
    ttl: z.number().int().positive().max(30_000).optional(),
  }),
  z.object({
    k: z.literal("arrow"),
    id: z.string().min(1).max(40),
    from: liveNormalizedPointSchema,
    to: liveNormalizedPointSchema,
    c: liveOverlayColorSchema.optional(),
    label: z.string().max(80).optional(),
    ttl: z.number().int().positive().max(30_000).optional(),
  }),
  z.object({
    k: z.literal("ripple"),
    id: z.string().min(1).max(40),
    x: norm01,
    y: norm01,
    c: liveOverlayColorSchema.optional(),
    ttl: z.number().int().positive().max(10_000).optional(),
  }),
  z.object({
    k: z.literal("path"),
    id: z.string().min(1).max(40),
    pts: z.array(liveNormalizedPointSchema).min(2).max(160),
    c: liveOverlayColorSchema.optional(),
    hex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    fill: z.boolean().optional(),
    fillOpacity: norm01.optional(),
    closed: z.boolean().optional(),
    w: z.number().finite().min(1).max(16).optional(),
    label: z.string().max(80).optional(),
    ttl: z.number().int().positive().max(30_000).optional(),
  }),
  z.object({
    k: z.literal("svg"),
    id: z.string().min(1).max(40),
    svg: z.string().min(1).max(65_536),
    x: norm01.optional(),
    y: norm01.optional(),
    w: norm01.optional(),
    h: norm01.optional(),
    ttl: z.number().int().positive().max(30_000).optional(),
    append: z.boolean().optional(),
  }),
]);
export type LiveOverlayItem = z.infer<typeof liveOverlayItemSchema>;

// ── Compact Accessibility Snapshot (`LiveAxSnapshot`) ───────────────────

export const liveDisplayInfoSchema = z.object({
  id: z.string().min(1).max(128),
  w: z.number().finite().positive(),
  h: z.number().finite().positive(),
  scale: z.number().finite().positive(),
});
export type LiveDisplayInfo = z.infer<typeof liveDisplayInfoSchema>;

export const liveFrontAppSchema = z.object({
  bundle: z.string().max(256),
  title: z.string().max(256),
  pid: nonNegInt,
});
export type LiveFrontApp = z.infer<typeof liveFrontAppSchema>;

export const liveAxElementSchema = z.object({
  id: z.string().min(1).max(32),
  r: z.string().min(1).max(32),
  t: z.string().max(64).optional(),
  v: z.string().max(64).optional(),
  b: liveNormalizedRectSchema,
  ax: z.array(z.string().min(1).max(32)).max(16).optional(),
  f: z.boolean().optional(),
  dis: z.boolean().optional(),
});
export type LiveAxElement = z.infer<typeof liveAxElementSchema>;

export const liveAxSnapshotSchema = z.object({
  seq: nonNegInt,
  tsMs: z.number().finite().nonnegative(),
  display: liveDisplayInfoSchema,
  frontApp: liveFrontAppSchema,
  windowRect: liveNormalizedRectSchema.optional(),
  sparse: z.boolean(),
  hash: z.string().min(1).max(32),
  elements: z.array(liveAxElementSchema).max(200),
});
export type LiveAxSnapshot = z.infer<typeof liveAxSnapshotSchema>;

// ── Execution Actions (`live.exec` batch items) ─────────────────────────

export const liveKeyModifierSchema = z.enum(["meta", "ctrl", "alt", "shift"]);
export type LiveKeyModifier = z.infer<typeof liveKeyModifierSchema>;

export const liveActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ax_press"), axId: z.string().min(1).max(32), axSeq: nonNegInt }),
  z.object({ kind: z.literal("ax_set_value"), axId: z.string().min(1).max(32), axSeq: nonNegInt, value: z.string().max(4000) }),
  z.object({ kind: z.literal("ax_show_menu"), axId: z.string().min(1).max(32), axSeq: nonNegInt }),
  z.object({ kind: z.literal("click"), x: norm01, y: norm01, button: z.enum(["left", "right"]).optional(), clicks: z.union([z.literal(1), z.literal(2)]).optional() }),
  z.object({ kind: z.literal("move"), x: norm01, y: norm01 }),
  z.object({
    kind: z.literal("drag"),
    from: liveNormalizedPointSchema,
    to: liveNormalizedPointSchema,
    waypoints: z.array(liveNormalizedPointSchema).max(12).optional(),
  }),
  z.object({ kind: z.literal("scroll"), x: norm01, y: norm01, dx: z.number().finite(), dy: z.number().finite() }),
  z.object({ kind: z.literal("type"), text: z.string().min(1).max(4000) }),
  z.object({ kind: z.literal("key"), key: z.string().min(1).max(64), mods: z.array(liveKeyModifierSchema).max(4).optional() }),
  z.object({ kind: z.literal("wait"), ms: z.number().int().min(0).max(1500) }),
]);
export type LiveAction = z.infer<typeof liveActionSchema>;

// ── Model Profiles (Strictly Non-Secret) ────────────────────────────────

export const liveKeySourceSchema = z.enum(["keychain", "env", "missing"]);
export type LiveKeySource = z.infer<typeof liveKeySourceSchema>;

/** Stored non-secret model profile; API keys live strictly in Keychain or env. */
export const liveProfileConfigSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(80),
  provider: liveProviderSchema,
  model: z.string().min(1).max(120),
  baseUrl: z.url().max(512).optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  region: z.string().min(1).max(64).optional(),
  voice: z.string().min(1).max(64).optional(),
  apiKeyEnv: z.string().min(1).max(80).optional(),
  grounderModel: z.string().min(1).max(120).optional(),
  budgetUsd: z.number().finite().positive().max(100).optional(),
});
export type LiveProfileConfig = z.infer<typeof liveProfileConfigSchema>;

/** Client-facing profile projection with redacted credential status only. */
export const liveProfileViewSchema = liveProfileConfigSchema.extend({
  configured: z.boolean(),
  keySource: liveKeySourceSchema.optional(),
  hint: z.string().max(32).optional(),
  supportsVoice: z.boolean().optional(),
});
export type LiveProfileView = z.infer<typeof liveProfileViewSchema>;

// ── RPC Method Schemas (12 methods, client → host) ──────────────────────

export const liveCapabilitiesParamsSchema = empty;
export const liveCapabilitiesResultSchema = z.object({
  supported: z.boolean(),
  axTrusted: z.boolean(),
  recording: z.boolean(),
  activeLiveId: liveIdField.optional(),
  activeState: liveStateSchema.optional(),
  activeActivity: diveActivitySchema.optional(),
  activeMode: liveModeSchema.optional(),
  profiles: z.array(liveProfileViewSchema),
  defaultProfileId: z.string().min(1).optional(),
});
export type LiveCapabilitiesResult = z.infer<typeof liveCapabilitiesResultSchema>;

export const liveProfilesGetParamsSchema = empty;
export const liveProfilesGetResultSchema = z.object({
  profiles: z.array(liveProfileViewSchema),
  defaultProfileId: z.string().min(1).optional(),
});
export type LiveProfilesGetResult = z.infer<typeof liveProfilesGetResultSchema>;

export const liveProfilesSetParamsSchema = z.object({
  profiles: z.array(liveProfileConfigSchema).max(32),
  defaultProfileId: z.string().min(1).max(64).optional(),
});
export type LiveProfilesSetParams = z.infer<typeof liveProfilesSetParamsSchema>;
export const liveProfilesSetResultSchema = okResultSchema;

/** Writes only to Keychain / local secret store; empty `apiKey` clears the secret. */
export const liveSecretSetParamsSchema = z.object({ profileId: z.string().min(1).max(64), apiKey: z.string().max(4096) });
export type LiveSecretSetParams = z.infer<typeof liveSecretSetParamsSchema>;
export const liveSecretSetResultSchema = z.object({ ok: z.literal(true), configured: z.boolean(), hint: z.string().max(32).optional() });
export type LiveSecretSetResult = z.infer<typeof liveSecretSetResultSchema>;

export const liveStartParamsSchema = z.object({
  display: z.string().min(1).max(128).optional(),
  mode: liveModeSchema.optional(),
  fence: liveFenceSchema.optional(),
  profileId: z.string().min(1).max(64).optional(),
  voiceEnabled: z.boolean().optional(),
  voiceMode: liveVoiceModeSchema.optional(),
  budgetUsd: z.number().finite().positive().max(100).optional(),
  nativeAudioChannel: z.boolean().optional(),
});
export type LiveStartParams = z.infer<typeof liveStartParamsSchema>;
export const liveStartResultSchema = z.object({
  liveId: liveIdField,
  displayId: z.string().min(1),
  state: liveStateSchema,
  mode: liveModeSchema,
  epoch: nonNegInt,
  provider: liveProviderSchema,
  model: z.string().min(1),
});
export type LiveStartResult = z.infer<typeof liveStartResultSchema>;

export const liveStopParamsSchema = z.object({ liveId: liveIdField });
export type LiveStopParams = z.infer<typeof liveStopParamsSchema>;
export const liveStopResultSchema = okResultSchema;

export const liveModeParamsSchema = z.object({ liveId: liveIdField, mode: liveModeSchema });
export type LiveModeParams = z.infer<typeof liveModeParamsSchema>;
export const liveModeResultSchema = z.object({ ok: z.literal(true), mode: liveModeSchema, state: liveStateSchema });
export type LiveModeResult = z.infer<typeof liveModeResultSchema>;

export const liveSteerParamsSchema = z.object({ liveId: liveIdField, text: z.string().min(1).max(20_000) });
export type LiveSteerParams = z.infer<typeof liveSteerParamsSchema>;
export const liveSteerResultSchema = okResultSchema;

export const liveBargeInParamsSchema = z.object({ liveId: liveIdField, reason: liveBargeInReasonSchema });
export type LiveBargeInParams = z.infer<typeof liveBargeInParamsSchema>;
export const liveBargeInResultSchema = z.object({ ok: z.literal(true), epoch: nonNegInt });
export type LiveBargeInResult = z.infer<typeof liveBargeInResultSchema>;

export const liveSpeechEndParamsSchema = z.object({ liveId: liveIdField });
export type LiveSpeechEndParams = z.infer<typeof liveSpeechEndParamsSchema>;
export const liveSpeechEndResultSchema = okResultSchema;

export const liveConfirmParamsSchema = z.object({
  liveId: liveIdField,
  actionId: z.string().min(1),
  allow: z.boolean(),
  rememberForSession: z.boolean().optional(),
});
export type LiveConfirmParams = z.infer<typeof liveConfirmParamsSchema>;
export const liveConfirmResultSchema = okResultSchema;

/** Non-UDP fallback audio uplink frame (16kHz/24kHz PCM16 base64). */
export const liveAudioParamsSchema = z.object({
  liveId: liveIdField,
  pcm16Base64: z.string().max(1_000_000),
  sampleRate: sampleRateField,
  speechEnd: z.boolean().optional(),
});
export type LiveAudioParams = z.infer<typeof liveAudioParamsSchema>;
export const liveAudioResultSchema = okResultSchema;

// ── Personal Memory (Dive Startup & 3-Tier Memory) ──────────────────────

export const liveMemoryCountsSchema = z.object({
  projects: nonNegInt,
  apps: nonNegInt,
  urls: nonNegInt,
  bookmarks: nonNegInt,
  total: nonNegInt,
});
export type LiveMemoryCounts = z.infer<typeof liveMemoryCountsSchema>;

export const liveMemorySnapshotSchema = z.object({
  needsPrompt: z.boolean(),
  prompted: z.boolean(),
  optedIn: z.boolean(),
  includeBookmarks: z.boolean(),
  scanning: z.boolean(),
  markdown: z.string().max(32_000),
  counts: liveMemoryCountsSchema,
  lastScanAt: z.number().finite().nonnegative().optional(),
  lastUpdatedAt: z.number().finite().nonnegative().optional(),
  error: z.string().max(400).optional(),
});
export type LiveMemorySnapshot = z.infer<typeof liveMemorySnapshotSchema>;

export const liveMemoryGetParamsSchema = empty;
export const liveMemoryGetResultSchema = liveMemorySnapshotSchema;
export type LiveMemoryGetResult = LiveMemorySnapshot;

export const liveMemoryScanParamsSchema = z.object({
  includeBookmarks: z.boolean().optional(),
  background: z.boolean().optional(),
});
export type LiveMemoryScanParams = z.infer<typeof liveMemoryScanParamsSchema>;
export const liveMemoryScanResultSchema = liveMemorySnapshotSchema;
export type LiveMemoryScanResult = LiveMemorySnapshot;

export const liveMemorySetParamsSchema = z.object({
  markdown: z.string().max(32_000).optional(),
  dismissed: z.boolean().optional(),
  clear: z.boolean().optional(),
  includeBookmarks: z.boolean().optional(),
});
export type LiveMemorySetParams = z.infer<typeof liveMemorySetParamsSchema>;
export const liveMemorySetResultSchema = liveMemorySnapshotSchema;
export type LiveMemorySetResult = LiveMemorySnapshot;

export const liveMethods = {
  "live.capabilities": { params: liveCapabilitiesParamsSchema, result: liveCapabilitiesResultSchema },
  "live.profiles.get": { params: liveProfilesGetParamsSchema, result: liveProfilesGetResultSchema },
  "live.profiles.set": { params: liveProfilesSetParamsSchema, result: liveProfilesSetResultSchema },
  "live.secret.set": { params: liveSecretSetParamsSchema, result: liveSecretSetResultSchema },
  "live.start": { params: liveStartParamsSchema, result: liveStartResultSchema },
  "live.stop": { params: liveStopParamsSchema, result: liveStopResultSchema },
  "live.mode": { params: liveModeParamsSchema, result: liveModeResultSchema },
  "live.steer": { params: liveSteerParamsSchema, result: liveSteerResultSchema },
  "live.bargeIn": { params: liveBargeInParamsSchema, result: liveBargeInResultSchema },
  "live.speechEnd": { params: liveSpeechEndParamsSchema, result: liveSpeechEndResultSchema },
  "live.confirm": { params: liveConfirmParamsSchema, result: liveConfirmResultSchema },
  "live.audio": { params: liveAudioParamsSchema, result: liveAudioResultSchema },
  "live.memory.get": { params: liveMemoryGetParamsSchema, result: liveMemoryGetResultSchema },
  "live.memory.scan": { params: liveMemoryScanParamsSchema, result: liveMemoryScanResultSchema },
  "live.memory.set": { params: liveMemorySetParamsSchema, result: liveMemorySetResultSchema },
} as const;

// ── Notification Schemas (8 notifications, host → client) ───────────────

export const liveStateNotificationSchema = z.object({
  liveId: liveIdField,
  state: liveStateSchema,
  activity: diveActivitySchema.optional(),
  mode: liveModeSchema,
  epoch: nonNegInt,
  displayId: z.string(),
  privacyReason: livePrivacyReasonSchema.optional(),
  error: z.string().optional(),
  provider: liveProviderSchema.optional(),
  model: z.string().optional(),
});
export type LiveStateNotification = z.infer<typeof liveStateNotificationSchema>;

export const liveOverlayNotificationSchema = z.object({
  liveId: liveIdField,
  epoch: nonNegInt,
  seq: nonNegInt,
  items: z.array(liveOverlayItemSchema).max(64),
});
export type LiveOverlayNotification = z.infer<typeof liveOverlayNotificationSchema>;

export const liveTranscriptRoleSchema = z.enum(["user", "assistant", "action"]);
export type LiveTranscriptRole = z.infer<typeof liveTranscriptRoleSchema>;

export const liveTranscriptNotificationSchema = z.object({
  liveId: liveIdField,
  id: z.string().min(1),
  role: liveTranscriptRoleSchema,
  text: z.string(),
  final: z.boolean(),
  ts: z.number().finite(),
});
export type LiveTranscriptNotification = z.infer<typeof liveTranscriptNotificationSchema>;

export const liveConfirmRequiredNotificationSchema = z.object({
  liveId: liveIdField,
  actionId: z.string().min(1),
  summary: z.string(),
  reason: z.string(),
  targetRect: liveNormalizedRectSchema.optional(),
  actionKind: z.string().min(1),
});
export type LiveConfirmRequiredNotification = z.infer<typeof liveConfirmRequiredNotificationSchema>;

export const liveUsageNotificationSchema = z.object({
  liveId: liveIdField,
  inputTokens: nonNegInt,
  outputTokens: nonNegInt,
  framesSent: nonNegInt,
  estimatedUsd: z.number().finite().nonnegative(),
  budgetUsd: z.number().finite().nonnegative(),
  elapsedSec: z.number().finite().nonnegative(),
});
export type LiveUsageNotification = z.infer<typeof liveUsageNotificationSchema>;

/** Non-UDP fallback AI speech downlink frame (only sent when `!nativeAudioChannel`). */
export const liveAudioOutNotificationSchema = z.object({
  liveId: liveIdField,
  audioEpoch: nonNegInt,
  pcm16Base64: z.string().max(1_000_000),
  sampleRate: sampleRateField,
});
export type LiveAudioOutNotification = z.infer<typeof liveAudioOutNotificationSchema>;

export const liveAudioFlushNotificationSchema = z.object({ liveId: liveIdField, audioEpoch: nonNegInt });
export type LiveAudioFlushNotification = z.infer<typeof liveAudioFlushNotificationSchema>;

export const liveMemoryNotificationSchema = liveMemorySnapshotSchema;
export type LiveMemoryNotification = z.infer<typeof liveMemoryNotificationSchema>;

export const liveNotifications = {
  "live.state": liveStateNotificationSchema,
  "live.overlay": liveOverlayNotificationSchema,
  "live.transcript": liveTranscriptNotificationSchema,
  "live.confirmRequired": liveConfirmRequiredNotificationSchema,
  "live.usage": liveUsageNotificationSchema,
  "live.audioOut": liveAudioOutNotificationSchema,
  "live.audioFlush": liveAudioFlushNotificationSchema,
  "live.memory": liveMemoryNotificationSchema,
} as const;
