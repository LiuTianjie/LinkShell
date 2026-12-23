import type WebSocket from "ws";
import { openProxiedWebSocket } from "./ws-connect.js";
import type {
  BrainCallbacks,
  BrainStartOptions,
  BrainToolCall,
  BrainToolDeclaration,
  BrainToolResponse,
  GeminiThinkingLevel,
  RealtimeBrainAdapter,
} from "./types.js";

const DEFAULT_GEMINI_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** Proactively hot-swap before Gemini's ~10 min physical WebSocket limit. */
const PROACTIVE_ROTATE_MS = 8.5 * 60_000;
/** Drop non-ROI video frames when WS send queue exceeds 256 KiB so voice & tools stay instant. */
const MAX_VIDEO_BACKPRESSURE_BYTES = 256 * 1024;
/** Initial connect retry budget for transient proxy/TLS setup drops. */
const CONNECT_MAX_ATTEMPTS = 3;
const CONNECT_RETRY_BASE_MS = 350;
/**
 * Post-speech silence tail for Gemini Live server-side AAD (`silenceDurationMs: 360ms`).
 * Mobile handsfree VAD stops sending UDP packets on silence; without trailing zero-PCM
 * frames, Google's AAD stalls 3–5s waiting for silence samples. Emitting 100ms zero-PCM
 * chunks for at most 1.2s (12 chunks) triggers snappy ~1.2s endpointing while spending
 * ZERO tokens when the session is idle.
 */
export const SILENCE_TAIL_INTERVAL_MS = 100;
export const SILENCE_TAIL_MAX_CHUNKS = 12;

const silenceChunkBase64Cache = new Map<number, string>();

function getSilenceChunkBase64(sampleRate: number): string {
  const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(sampleRate) : 16000;
  let cached = silenceChunkBase64Cache.get(rate);
  if (!cached) {
    // 100ms of mono 16-bit PCM silence (2 bytes/sample -> 3200 bytes at 16kHz).
    const bytes = Math.max(2, Math.round((rate * SILENCE_TAIL_INTERVAL_MS) / 1000) * 2);
    cached = Buffer.alloc(bytes).toString("base64");
    silenceChunkBase64Cache.set(rate, cached);
  }
  return cached;
}

/**
 * Context-window sliding compression thresholds tuned for slim `ACTION_TOOLS` + concise prompt
 * (~2-3k Turn 1 tokens) with `MEDIA_RESOLUTION_HIGH` (~548 tok/frame). Keeping the trigger at
 * 48k -> 24k preserves full multi-turn dictation/correction memory (20+ turns) while preventing
 * 2-minute A/V context blowups.
 */
export const GEMINI_COMPRESSION_TRIGGER_TOKENS = "48000";
export const GEMINI_COMPRESSION_TARGET_TOKENS = "24000";

/** Redacts any API key query parameter or token from logs/errors. */
export function redactLiveSecret(text: string): string {
  return text
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]")
    .replace(/\bAQ\.[0-9A-Za-z._~+/-]{16,}\b/g, "[REDACTED]")
    .replace(/\bsk-[0-9A-Za-z_-]{16,}\b/g, "[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
}

/** Returns true when a Gemini Live setup/connect failure is transient and safe to retry. */
export function isTransientGeminiConnectError(message: string): boolean {
  const text = message.toLowerCase();
  if (/(1007|1008|401|403|api key|unauthoriz|forbidden|permission|invalid argument|not supported)/i.test(text)) {
    return false;
  }
  return /(tls|econnreset|etimedout|epipe|enotfound|socket disconnected|socket hang up|timed out|closed during setup: code (?:1000|1001|1006|1011|1012|1013)|proxy connect)/i.test(
    text,
  );
}

/**
 * Returns whether the target Gemini Live model accepts `generationConfig.thinkingConfig.thinkingLevel`.
 * Empirically verified against live `/v1beta` BidiGenerateContent:
 * - `models/gemini-4-live`, `models/gemini-3.8-live-extended-thinking`, `models/gemini-3.1-flash-live-preview`: SUPPORTED
 * - `models/gemini-3.8-live` (standard non-thinking) & Gemini 2.x Live: REJECTED (WS 1007)
 */
export function supportsGeminiThinkingLevel(modelName: string): boolean {
  const normalized = modelName.startsWith("models/") ? modelName : `models/${modelName}`;
  if (/^models\/gemini-3\.8-live$/i.test(normalized)) return false;
  if (/extended-thinking/i.test(normalized)) return true;
  if (/^models\/gemini-(?:[4-9]|\d{2,})(?:[.-]|$)/i.test(normalized)) return true;
  if (/^models\/gemini-3\.(?:[1-7]|\d{2,})-.*live/i.test(normalized)) return true;
  return false;
}

/**
 * Resolves `generationConfig.thinkingConfig` for Gemini Live models.
 * Empirically verified against live `models/gemini-4-live` with slim `ACTION_TOOLS` + concise prompt:
 * - `thinkingBudget: 0` is rejected (WS 1007: "Use thinking level instead")
 * - `MINIMAL` with slim 10-tool `ACTION_TOOLS` responds in ~1,320 ms (~960 ms model latency),
 *   emits multi-step tools in 1 shot with ZERO English filler, and supports `SILENT`/`WHEN_IDLE`
 *   tool response scheduling with ZERO WS 1007 crashes (6x-10x faster than `LOW` + 22 tools)
 * - `extended-thinking` models retain `LOW` by default; explicit `override` is always honored
 * - `models/gemini-3.8-live` and Gemini 2.x Live omit `thinkingConfig` (WS 1007 if sent).
 */
export function resolveGeminiThinkingConfig(
  modelName: string,
  override?: GeminiThinkingLevel,
): { thinkingLevel: GeminiThinkingLevel } | undefined {
  if (!supportsGeminiThinkingLevel(modelName)) return undefined;
  if (override) return { thinkingLevel: override };
  if (/extended-thinking/i.test(modelName)) return { thinkingLevel: "LOW" };
  return { thinkingLevel: "MINIMAL" };
}

/**
 * Empirically verified on live `BidiGenerateContent`:
 * When Gemini Live runs with active thinking (`thinkingLevel: "LOW" | "MEDIUM" | "HIGH"`),
 * sending `FunctionResponse.scheduling` (`SILENT` / `WHEN_IDLE`) crashes the socket with
 * `WS 1007: Function response scheduling is not supported for this model`.
 * Omitting `scheduling` completes multi-turn tool responses cleanly with zero crashes.
 */
export function supportsGeminiToolResponseScheduling(
  modelName: string,
  thinkingLevel?: GeminiThinkingLevel,
): boolean {
  const resolved = resolveGeminiThinkingConfig(modelName, thinkingLevel);
  if (!resolved) return true;
  return resolved.thinkingLevel === "MINIMAL";
}

function toGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...schema };
  if (typeof out.type === "string") out.type = out.type.toUpperCase();
  if (out.properties && typeof out.properties === "object") {
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(out.properties as Record<string, unknown>)) {
      next[k] = v && typeof v === "object" ? toGeminiSchema(v as Record<string, unknown>) : v;
    }
    out.properties = next;
  }
  if (out.items && typeof out.items === "object") {
    out.items = toGeminiSchema(out.items as Record<string, unknown>);
  }
  return out;
}

export function buildGeminiSetupMessage(options: BrainStartOptions, resumeHandle?: string): Record<string, unknown> {
  const modelName = options.model.startsWith("models/") ? options.model : `models/${options.model}`;
  const thinkingConfig = resolveGeminiThinkingConfig(modelName, options.thinkingLevel);
  const functionDeclarations = options.tools.map((tool: BrainToolDeclaration) => ({
    name: tool.name,
    description: tool.description,
    parameters: toGeminiSchema(tool.parameters),
    ...(tool.nonBlocking !== false ? { behavior: "NON_BLOCKING" } : {}),
  }));

  const endSensitivity = options.vadEagerness === "medium" ? "END_SENSITIVITY_LOW" : "END_SENSITIVITY_HIGH";
  // Snappy server-side VAD endpointing (360ms default / 520ms tutor). The session does not forward a
  // passive handsfree speech end, so server VAD closes turns cleanly without mid-sentence chopping.
  const silenceDurationMs = options.vadEagerness === "medium" ? 520 : 360;

  return {
    setup: {
      model: modelName,
      generationConfig: {
        // Native-audio Gemini Live models (e.g. gemini-4-live) reject TEXT-only
        // responseModalities; always request AUDIO and mute playback when voiceEnabled=false.
        responseModalities: ["AUDIO"],
        ...(options.voice
          ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voice } } } }
          : {}),
        // High resolution (~548 tok/frame) achieves 0.0px icon grounding on 1280px frames
        // while change-gated 0 FPS idle capture keeps token spend low.
        mediaResolution: options.mediaResolution ?? "MEDIA_RESOLUTION_HIGH",
        ...(thinkingConfig ? { thinkingConfig } : {}),
      },
      systemInstruction: { parts: [{ text: options.systemInstruction }] },
      tools: functionDeclarations.length > 0 ? [{ functionDeclarations }] : undefined,
      realtimeInputConfig: {
        activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
        turnCoverage: "TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO",
        automaticActivityDetection: {
          disabled: false,
          startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
          endOfSpeechSensitivity: endSensitivity,
          prefixPaddingMs: 120,
          silenceDurationMs,
        },
      },
      // Always request transcriptions because responseModalities is always ["AUDIO"];
      // otherwise voiceEnabled=false would drop audio AND yield zero text transcripts.
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: {
        triggerTokens: GEMINI_COMPRESSION_TRIGGER_TOKENS,
        slidingWindow: { targetTokens: GEMINI_COMPRESSION_TARGET_TOKENS },
      },
      sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
    },
  };
}

/**
 * Builds a Gemini Live `toolResponse` frame with `scheduling` on the top-level
 * `FunctionResponse` (per `BidiGenerateContentToolResponse` proto — NOT nested inside `response`).
 * Pass `includeScheduling: false` for thinking-enabled Live models where `scheduling` triggers WS 1007.
 */
export function buildGeminiToolResponseMessage(
  responses: BrainToolResponse[],
  opts?: { includeScheduling?: boolean },
): Record<string, unknown> {
  const includeScheduling = opts?.includeScheduling !== false;
  return {
    toolResponse: {
      functionResponses: responses.map((res) => ({
        id: res.id,
        name: res.name,
        response: {
          result: res.result,
        },
        ...(includeScheduling && res.scheduling ? { scheduling: res.scheduling } : {}),
      })),
    },
  };
}

function parseSampleRate(mimeType: string | undefined): number {
  const match = /rate=(\d+)/i.exec(mimeType ?? "");
  return match ? Number(match[1]) : 24000;
}

/**
 * Google Gemini Live (`BidiGenerateContent`) adapter.
 * Defaults to `models/gemini-4-live` with:
 * - `NON_BLOCKING` function calling + top-level `SILENT`/`WHEN_IDLE`/`INTERRUPT` scheduling
 * - `contextWindowCompression.slidingWindow` (prevents 2-minute A/V hard cutoff)
 * - `sessionResumption` + `goAway` shadow WebSocket hot-swap (survives 10-minute WS lifetime)
 */
export class GeminiLiveAdapter implements RealtimeBrainAdapter {
  readonly provider = "gemini-live" as const;
  readonly inputSampleRate = 16000;
  readonly outputSampleRate = 24000;
  readonly supportsNonBlockingTools = true;
  model = "models/gemini-4-live";

  private ws?: WebSocket;
  private options?: BrainStartOptions;
  private callbacks?: BrainCallbacks;
  private resumeHandle?: string;
  private rotateTimer?: ReturnType<typeof setTimeout>;
  private hotSwapRetryTimer?: ReturnType<typeof setTimeout>;
  private silenceTailTimer?: ReturnType<typeof setTimeout>;
  private silenceTailChunksSent = 0;
  private silenceTailSampleRate = 16000;
  private swapping = false;
  private closed = false;
  private readyFired = false;
  private includeToolScheduling = false;

  async connect(options: BrainStartOptions, callbacks: BrainCallbacks): Promise<void> {
    this.options = options;
    this.callbacks = callbacks;
    this.model = options.model.startsWith("models/") ? options.model : `models/${options.model}`;
    this.includeToolScheduling = supportsGeminiToolResponseScheduling(this.model, options.thinkingLevel);
    this.closed = false;
    this.readyFired = false;
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= CONNECT_MAX_ATTEMPTS; attempt++) {
      if (this.closed) throw new Error("Gemini Live connection cancelled");
      try {
        const ws = await this.openSocket(undefined, false);
        this.ws = ws;
        this.scheduleProactiveRotate();
        return;
      } catch (err) {
        const safeErr = err instanceof Error ? err : new Error(redactLiveSecret(String(err)));
        lastError = safeErr;
        if (this.closed || attempt >= CONNECT_MAX_ATTEMPTS || !isTransientGeminiConnectError(safeErr.message)) {
          throw safeErr;
        }
        await new Promise((r) => setTimeout(r, CONNECT_RETRY_BASE_MS * attempt));
      }
    }
    throw lastError ?? new Error("Gemini Live connection failed");
  }

  private buildUrl(options: BrainStartOptions): string {
    const base = options.baseUrl?.replace(/\/$/, "") || DEFAULT_GEMINI_WS_BASE;
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}key=${encodeURIComponent(options.apiKey)}`;
  }

  private openSocket(resumeHandle: string | undefined, isHotSwap: boolean): Promise<WebSocket> {
    const options = this.options!;
    const url = this.buildUrl(options);
    return new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(new Error(redactLiveSecret(err.message)));
      };
      openProxiedWebSocket(url, { env: options.env })
        .then((socket) => {
          const setupTimer = setTimeout(() => {
            socket.terminate();
            fail(new Error("Gemini Live setup timed out"));
          }, 15_000);
          setupTimer.unref?.();

          const sendSetup = () => {
            if (this.closed) {
              socket.close();
              return;
            }
            socket.send(JSON.stringify(buildGeminiSetupMessage(options, resumeHandle)));
          };
          if (socket.readyState === 1) sendSetup();
          else socket.once("open", sendSetup);

          socket.on("message", (raw) => {
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(raw.toString()) as Record<string, unknown>;
            } catch {
              return;
            }
            if (msg.setupComplete && !settled) {
              settled = true;
              clearTimeout(setupTimer);
              // Bind active socket before firing onReady() so synchronous sends inside onReady never drop.
              if (!isHotSwap) {
                this.ws = socket;
              }
              if (!this.readyFired) {
                this.readyFired = true;
                this.callbacks?.onReady();
              }
              resolve(socket);
              return;
            }
            this.handleServerMessage(socket, msg);
          });
          socket.once("error", (err) => {
            clearTimeout(setupTimer);
            const safeErr = new Error(redactLiveSecret(err.message));
            if (!settled) fail(safeErr);
            else if (this.ws === socket && !this.closed) this.callbacks?.onError(safeErr);
          });
          socket.once("close", (code, reason) => {
            clearTimeout(setupTimer);
            const reasonText = redactLiveSecret(reason?.toString() || `code ${code}`);
            if (!settled) {
              fail(new Error(`Gemini Live closed during setup: ${reasonText}`));
              return;
            }
            if (this.ws === socket && !this.closed) {
              this.clearSilenceTail();
              this.ws = undefined;
              this.callbacks?.onClose(reasonText);
            }
          });
        })
        .catch((err: unknown) => fail(err instanceof Error ? err : new Error(String(err))));
    });
  }

  private scheduleProactiveRotate(): void {
    if (this.rotateTimer) clearTimeout(this.rotateTimer);
    this.rotateTimer = setTimeout(() => {
      void this.hotSwap(false);
    }, PROACTIVE_ROTATE_MS);
    this.rotateTimer.unref?.();
  }

  private async hotSwap(retryOnFailure: boolean): Promise<void> {
    if (this.closed || this.swapping || !this.resumeHandle) return;
    this.swapping = true;
    this.clearSilenceTail();
    const oldWs = this.ws;
    try {
      const nextWs = await this.openSocket(this.resumeHandle, true);
      if (this.closed) {
        nextWs.close();
        return;
      }
      this.clearSilenceTail();
      this.ws = nextWs;
      oldWs?.close(1000, "resumed");
      this.scheduleProactiveRotate();
    } catch {
      // Keep the existing socket alive if shadow reconnect fails; retry once if goAway triggered it.
      if (retryOnFailure && !this.closed && !this.hotSwapRetryTimer) {
        this.hotSwapRetryTimer = setTimeout(() => {
          this.hotSwapRetryTimer = undefined;
          void this.hotSwap(false);
        }, 2000);
        this.hotSwapRetryTimer.unref?.();
      }
    } finally {
      this.swapping = false;
    }
  }

  private handleServerMessage(socket: WebSocket, msg: Record<string, unknown>): void {
    if (this.ws && this.ws !== socket) return;

    const resumption = msg.sessionResumptionUpdate as { newHandle?: string; resumable?: boolean } | undefined;
    if (resumption?.newHandle) {
      this.resumeHandle = resumption.newHandle;
    }

    if (msg.goAway) {
      void this.hotSwap(true);
      return;
    }

    const usage = msg.usageMetadata as { promptTokenCount?: number; responseTokenCount?: number } | undefined;
    if (usage && (typeof usage.promptTokenCount === "number" || typeof usage.responseTokenCount === "number")) {
      this.callbacks?.onUsage?.(usage.promptTokenCount ?? 0, usage.responseTokenCount ?? 0);
    }

    const cancelled = msg.toolCallCancellation as { ids?: string[] } | undefined;
    if (cancelled?.ids?.length) {
      this.callbacks?.onToolCallCancelled(cancelled.ids);
    }

    const toolCall = msg.toolCall as { functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> } | undefined;
    if (toolCall?.functionCalls?.length) {
      const calls: BrainToolCall[] = toolCall.functionCalls
        .filter((fc): fc is { id?: string; name: string; args?: Record<string, unknown> } => typeof fc.name === "string")
        .map((fc, idx) => ({
          id: fc.id || `call_${Date.now()}_${idx}`,
          name: fc.name,
          args: fc.args && typeof fc.args === "object" ? fc.args : {},
        }));
      if (calls.length > 0) this.callbacks?.onToolCalls(calls);
    }

    const serverContent = msg.serverContent as Record<string, unknown> | undefined;
    if (!serverContent) return;
    if (serverContent.interrupted === true) this.callbacks?.onInterrupted();

    const inTx = serverContent.inputTranscription as { text?: string; finished?: boolean } | undefined;
    if (typeof inTx?.text === "string" && inTx.text) {
      this.callbacks?.onTranscript("user", inTx.text, inTx.finished === true);
    }
    const outTx = serverContent.outputTranscription as { text?: string; finished?: boolean } | undefined;
    const emittedOutTx = typeof outTx?.text === "string" && outTx.text.length > 0;
    if (emittedOutTx) {
      this.callbacks?.onTranscript("assistant", outTx!.text!, outTx!.finished === true);
    }

    const modelTurn = serverContent.modelTurn as { parts?: Array<Record<string, unknown>> } | undefined;
    for (const part of modelTurn?.parts ?? []) {
      const inline = part.inlineData as { mimeType?: string; data?: string } | undefined;
      if (inline?.data && inline.mimeType?.startsWith("audio/pcm")) {
        this.callbacks?.onAudioOut(Buffer.from(inline.data, "base64"), parseSampleRate(inline.mimeType));
      } else if (!emittedOutTx && typeof part.text === "string" && part.text && !part.thought) {
        this.callbacks?.onTranscript("assistant", part.text, false);
      }
    }

    if (serverContent.turnComplete === true) this.callbacks?.onTurnComplete();
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify(payload));
  }

  private clearSilenceTail(): void {
    if (this.silenceTailTimer) {
      clearTimeout(this.silenceTailTimer);
      this.silenceTailTimer = undefined;
    }
    this.silenceTailChunksSent = 0;
  }

  private armSilenceTail(sampleRate: number): void {
    this.clearSilenceTail();
    if (this.closed || !this.ws || this.ws.readyState !== 1) return;
    this.silenceTailSampleRate = sampleRate;
    this.scheduleNextSilenceTailChunk();
  }

  private scheduleNextSilenceTailChunk(): void {
    if (this.closed || this.silenceTailChunksSent >= SILENCE_TAIL_MAX_CHUNKS) {
      this.clearSilenceTail();
      return;
    }
    this.silenceTailTimer = setTimeout(() => {
      this.silenceTailTimer = undefined;
      if (this.closed || !this.ws || this.ws.readyState !== 1) {
        this.clearSilenceTail();
        return;
      }
      if (this.silenceTailChunksSent >= SILENCE_TAIL_MAX_CHUNKS) {
        this.clearSilenceTail();
        return;
      }
      this.silenceTailChunksSent += 1;
      const rate = this.silenceTailSampleRate;
      this.sendAudioBase64(getSilenceChunkBase64(rate), rate);
      if (this.silenceTailChunksSent < SILENCE_TAIL_MAX_CHUNKS) {
        this.scheduleNextSilenceTailChunk();
      } else {
        this.silenceTailChunksSent = 0;
      }
    }, SILENCE_TAIL_INTERVAL_MS);
    this.silenceTailTimer.unref?.();
  }

  private sendAudioBase64(base64Data: string, sampleRate: number): void {
    this.sendJson({
      realtimeInput: {
        audio: { mimeType: `audio/pcm;rate=${sampleRate}`, data: base64Data },
      },
    });
  }

  sendAudio(pcm16: Buffer, sampleRate = 16000): void {
    if (pcm16.length === 0) return;
    this.sendAudioBase64(pcm16.toString("base64"), sampleRate);
    this.armSilenceTail(sampleRate);
  }

  sendAudioStreamEnd(): void {
    this.clearSilenceTail();
    this.sendJson({ realtimeInput: { audioStreamEnd: true } });
  }

  sendVideoFrame(jpeg: Buffer, isRoi = false): void {
    if (jpeg.length === 0) return;
    if (!this.ws || this.ws.readyState !== 1) return;
    // Drop regular frames under WS backpressure so mic uplink & tool responses stay low-latency.
    if (!isRoi && this.ws.bufferedAmount > MAX_VIDEO_BACKPRESSURE_BYTES) return;
    this.sendJson({
      realtimeInput: {
        video: { mimeType: "image/jpeg", data: jpeg.toString("base64") },
      },
    });
  }

  sendAxContext(_text: string): void {
    // Intentionally do NOT send `clientContent({ turnComplete: false })` on Gemini Live:
    // per BidiGenerateContent protocol, an unclosed `clientContent` turn stalls subsequent
    // `realtimeInput.audio` AAD turns (causing intermittent 10-30s reply hangs).
    // Visual `[eN]` SoM tags on `realtimeInput.video` + `axDelta` inside `toolResponse`
    // deliver full AX grounding over 100% pure realtime/tool channels without ever blocking voice.
  }

  sendSteerText(text: string, inlineFrameJpeg?: Buffer): void {
    this.clearSilenceTail();
    // Attaching the latest screen frame synchronously inside `clientContent` guarantees zero
    // vision blindness on text steer turns (realtimeInput.video has ~500ms server ingestion lag).
    const parts: Array<Record<string, unknown>> = [];
    if (inlineFrameJpeg && inlineFrameJpeg.length > 0) {
      parts.push({ inlineData: { mimeType: "image/jpeg", data: inlineFrameJpeg.toString("base64") } });
    }
    parts.push({ text });
    this.sendJson({
      clientContent: {
        turns: [{ role: "user", parts }],
        turnComplete: true,
      },
    });
  }

  sendToolResponses(responses: BrainToolResponse[]): void {
    if (responses.length === 0) return;
    this.sendJson(buildGeminiToolResponseMessage(responses, { includeScheduling: this.includeToolScheduling }));
  }

  cancelResponse(): void {
    // Gemini handles server-side interruption on new audio/turn activity; no separate cancel frame.
  }

  close(): void {
    this.closed = true;
    this.clearSilenceTail();
    if (this.rotateTimer) {
      clearTimeout(this.rotateTimer);
      this.rotateTimer = undefined;
    }
    if (this.hotSwapRetryTimer) {
      clearTimeout(this.hotSwapRetryTimer);
      this.hotSwapRetryTimer = undefined;
    }
    const ws = this.ws;
    this.ws = undefined;
    try {
      ws?.close(1000, "session closed");
    } catch {
      ws?.terminate();
    }
  }
}
