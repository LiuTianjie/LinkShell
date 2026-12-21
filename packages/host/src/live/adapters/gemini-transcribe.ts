import type WebSocket from "ws";
import { redactLiveSecret } from "./gemini-live.js";
import { openProxiedWebSocket } from "./ws-connect.js";

const DEFAULT_TRANSCRIBE_WS =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const DEFAULT_TRANSCRIBE_MODEL = "models/gemini-transcribe-live-1";
const PROACTIVE_ROTATE_MS = 8.5 * 60_000;
const RECONNECT_DELAY_MS = 450;

export interface GeminiTranscribeCallbacks {
  onReady(): void;
  onActivityStart(): void;
  onInterimTranscript(text: string): void;
  onFinalTranscript(text: string): void;
  onUsage?(inputTokens: number, outputTokens: number): void;
  onError?(error: Error): void;
}

export interface GeminiTranscribeOptions {
  apiKey: string;
  model?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Persistent low-latency streaming speech-to-text ear backed by `models/gemini-transcribe-live-1`.
 *
 * Streams live 16kHz PCM16 audio over BidiGenerateContent (`responseModalities: ["TEXT"]`),
 * emitting real-time word-by-word `interimInputTranscription` as the user speaks, native server
 * `ACTIVITY_START` for instant barge-in / pre-emptive screenshot refresh, and final
 * `inputTranscription` within ~250ms of speech end (~90 tokens per command).
 */
export class GeminiTranscribeStream {
  private ws?: WebSocket;
  private ready = false;
  private closed = false;
  private options?: GeminiTranscribeOptions;
  private callbacks?: GeminiTranscribeCallbacks;
  private rotateTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private pendingAudio: Buffer[] = [];
  private latestInterim = "";
  private activeUtteranceFinalized = false;

  get isReady(): boolean {
    return this.ready && !this.closed;
  }

  async connect(options: GeminiTranscribeOptions, callbacks: GeminiTranscribeCallbacks): Promise<void> {
    this.options = options;
    this.callbacks = callbacks;
    this.closed = false;
    await this.openSocket();
  }

  sendAudio(pcm16: Buffer, sampleRate = 16_000): void {
    if (this.closed || pcm16.length === 0) return;
    if (!this.ready || !this.ws || this.ws.readyState !== 1) {
      if (this.pendingAudio.length < 30) this.pendingAudio.push(Buffer.from(pcm16));
      return;
    }
    this.sendRawAudio(pcm16, sampleRate);
  }

  sendAudioStreamEnd(): void {
    if (this.closed || !this.ready || !this.ws || this.ws.readyState !== 1) return;
    try {
      this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    } catch {
      // Ignore transient write errors; reconnect loop will heal.
    }
  }

  close(): void {
    this.closed = true;
    this.ready = false;
    this.pendingAudio = [];
    if (this.rotateTimer) clearTimeout(this.rotateTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.rotateTimer = undefined;
    this.reconnectTimer = undefined;
    try {
      this.ws?.close(1000, "closed");
    } catch {
      // ignore
    }
    this.ws = undefined;
  }

  private async openSocket(): Promise<void> {
    if (this.closed || !this.options) return;
    const model = this.options.model?.trim() || DEFAULT_TRANSCRIBE_MODEL;
    const normalizedModel = model.startsWith("models/") ? model : `models/${model}`;
    const url = `${DEFAULT_TRANSCRIBE_WS}?key=${encodeURIComponent(this.options.apiKey)}`;

    const ws = await openProxiedWebSocket(url, {
      handshakeTimeout: 10_000,
      env: this.options.env,
    });
    if (this.closed) {
      ws.close();
      return;
    }
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(setupTimer);
        if (err) reject(err);
        else resolve();
      };
      const setupTimer = setTimeout(() => done(new Error("transcribe setup timed out")), 10_000);
      setupTimer.unref?.();

      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            setup: {
              model: normalizedModel,
              generationConfig: { responseModalities: ["TEXT"] },
            },
          }),
        );
      });

      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
          if (msg.setupComplete) {
            this.ready = true;
            this.armRotateTimer();
            const queued = this.pendingAudio.splice(0);
            for (const buf of queued) this.sendRawAudio(buf, 16_000);
            this.callbacks?.onReady();
            done();
            return;
          }
          this.handleMessage(msg);
        } catch {
          // Ignore malformed control frame.
        }
      });

      ws.on("error", (err) => {
        const cleanErr = new Error(redactLiveSecret(err.message));
        if (!settled) done(cleanErr);
        else this.callbacks?.onError?.(cleanErr);
      });

      ws.on("close", (code, reasonBuf) => {
        const reason = redactLiveSecret(reasonBuf.toString("utf8"));
        const wasCurrent = this.ws === ws;
        if (wasCurrent) {
          this.ready = false;
          this.ws = undefined;
        }
        if (!settled) {
          done(new Error(`transcribe closed during setup: ${code} ${reason}`.trim()));
          return;
        }
        if (!this.closed && wasCurrent) {
          this.scheduleReconnect();
        }
      });
    });
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const usage = msg.usageMetadata as { promptTokenCount?: number; responseTokenCount?: number } | undefined;
    if (usage) {
      const i = Number(usage.promptTokenCount) || 0;
      const o = Number(usage.responseTokenCount) || 0;
      if (i > 0 || o > 0) this.callbacks?.onUsage?.(i, o);
    }

    const va = msg.voiceActivity as { type?: string } | undefined;
    if (va?.type === "ACTIVITY_START") {
      this.latestInterim = "";
      this.activeUtteranceFinalized = false;
      this.callbacks?.onActivityStart();
    }

    const sc = msg.serverContent as
      | {
          interimInputTranscription?: { text?: string };
          inputTranscription?: { text?: string };
          generationComplete?: boolean;
          turnComplete?: boolean;
        }
      | undefined;
    if (sc?.interimInputTranscription?.text) {
      const interim = sc.interimInputTranscription.text.trim();
      if (interim) {
        this.latestInterim = interim;
        this.callbacks?.onInterimTranscript(interim);
      }
    }
    if (sc?.inputTranscription?.text) {
      const finalText = sc.inputTranscription.text.trim();
      if (finalText) {
        this.activeUtteranceFinalized = true;
        this.latestInterim = "";
        this.callbacks?.onFinalTranscript(finalText);
      }
    } else if (va?.type === "ACTIVITY_END" && !this.activeUtteranceFinalized && this.latestInterim) {
      const fallback = this.latestInterim.trim();
      this.latestInterim = "";
      this.activeUtteranceFinalized = true;
      if (fallback) this.callbacks?.onFinalTranscript(fallback);
    }
  }

  private sendRawAudio(pcm16: Buffer, sampleRate: number): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    try {
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: `audio/pcm;rate=${sampleRate}`,
              data: pcm16.toString("base64"),
            },
          },
        }),
      );
    } catch {
      // Reconnect loop handles broken socket.
    }
  }

  private armRotateTimer(): void {
    if (this.rotateTimer) clearTimeout(this.rotateTimer);
    this.rotateTimer = setTimeout(() => {
      if (this.closed) return;
      try {
        this.ws?.close(1000, "proactive_rotate");
      } catch {
        // ignore
      }
    }, PROACTIVE_ROTATE_MS);
    this.rotateTimer.unref?.();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed) return;
      void this.openSocket().catch(() => {
        if (!this.closed) this.scheduleReconnect();
      });
    }, RECONNECT_DELAY_MS);
    this.reconnectTimer.unref?.();
  }
}
