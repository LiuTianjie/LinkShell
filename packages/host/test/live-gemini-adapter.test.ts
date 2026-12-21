import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  buildEngineSystemInstruction,
  resolveLiveEngineKind,
  resolveLiveEnginePolicy,
} from "../src/live/adapters/engine-strategy.js";
import {
  buildGeminiSetupMessage,
  buildGeminiToolResponseMessage,
  GEMINI_COMPRESSION_TARGET_TOKENS,
  GEMINI_COMPRESSION_TRIGGER_TOKENS,
  GeminiLiveAdapter,
  isTransientGeminiConnectError,
  redactLiveSecret,
  resolveGeminiThinkingConfig,
  SILENCE_TAIL_INTERVAL_MS,
  SILENCE_TAIL_MAX_CHUNKS,
  supportsGeminiThinkingLevel,
  supportsGeminiToolResponseScheduling,
} from "../src/live/adapters/gemini-live.js";
import { ACTION_TOOLS } from "../src/live/tools.js";

describe("Live model adapters protocol builders", () => {
  it("builds Gemini 4 Live setup with NON_BLOCKING slim tools, MINIMAL thinkingConfig, HIGH vision resolution, 20k/9k compression, snappy VAD, resumption, and always-on transcriptions", () => {
    const msg = buildGeminiSetupMessage(
      {
        apiKey: "test-key",
        model: "gemini-4-live",
        systemInstruction: "sys",
        tools: ACTION_TOOLS,
        voiceEnabled: true,
        vadEagerness: "high",
      },
      "handle-abc",
    ) as { setup: Record<string, unknown> };

    expect(msg.setup.model).toBe("models/gemini-4-live");
    expect((msg.setup.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      thinkingLevel: "MINIMAL",
    });
    expect((msg.setup.generationConfig as Record<string, unknown>).mediaResolution).toBe("MEDIA_RESOLUTION_HIGH");
    expect(msg.setup.contextWindowCompression).toEqual({
      triggerTokens: GEMINI_COMPRESSION_TRIGGER_TOKENS,
      slidingWindow: { targetTokens: GEMINI_COMPRESSION_TARGET_TOKENS },
    });
    expect(msg.setup.contextWindowCompression).toEqual({
      triggerTokens: "48000",
      slidingWindow: { targetTokens: "24000" },
    });
    expect(
      ((msg.setup.realtimeInputConfig as Record<string, unknown>).automaticActivityDetection as Record<string, unknown>),
    ).toMatchObject({
      disabled: false,
      startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
      endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
      prefixPaddingMs: 120,
      silenceDurationMs: 360,
    });
    expect(msg.setup.sessionResumption).toEqual({ handle: "handle-abc" });
    expect(msg.setup.inputAudioTranscription).toEqual({});
    expect(msg.setup.outputAudioTranscription).toEqual({});

    const tools = (msg.setup.tools as Array<{ functionDeclarations: Array<{ behavior?: string; name: string }> }>)[0]!;
    expect(tools.functionDeclarations.every((d) => d.behavior === "NON_BLOCKING")).toBe(true);
    expect(tools.functionDeclarations.some((d) => d.name === "app_menu")).toBe(true);
    expect(tools.functionDeclarations.some((d) => d.name === "click")).toBe(true);
    expect(tools.functionDeclarations.some((d) => d.name === "window")).toBe(true);
    expect(tools.functionDeclarations.some((d) => d.name === "canvas")).toBe(true);
    expect(tools.functionDeclarations.some((d) => d.name === "shell")).toBe(true);
    expect(tools.functionDeclarations.some((d) => d.name === "browser")).toBe(true);
    expect(tools.functionDeclarations.some((d) => d.name === "session")).toBe(true);
    // Verbose legacy draw_sketch is excluded.
    expect(tools.functionDeclarations.some((d) => d.name === "draw_sketch")).toBe(false);

    expect(supportsGeminiThinkingLevel("models/gemini-4-live")).toBe(true);
    expect(resolveGeminiThinkingConfig("models/gemini-4-live")).toEqual({ thinkingLevel: "MINIMAL" });
    expect(resolveGeminiThinkingConfig("models/gemini-4-live", "LOW")).toEqual({ thinkingLevel: "LOW" });
    expect(resolveGeminiThinkingConfig("models/gemini-4-live", "MEDIUM")).toEqual({ thinkingLevel: "MEDIUM" });

    // `MINIMAL` on gemini-4-live supports FunctionResponse.scheduling cleanly (0 WS 1007 crashes),
    // while explicit thinking levels (`LOW`/`MEDIUM`/`HIGH`) omit `scheduling` to avoid WS 1007.
    expect(supportsGeminiToolResponseScheduling("models/gemini-4-live")).toBe(true);
    expect(supportsGeminiToolResponseScheduling("models/gemini-4-live", "LOW")).toBe(false);
    expect(supportsGeminiToolResponseScheduling("models/gemini-4-live", "MEDIUM")).toBe(false);
    expect(supportsGeminiToolResponseScheduling("models/gemini-4-live", "MINIMAL")).toBe(true);

    // Even when voiceEnabled=false (muted playback), transcriptions must stay enabled because
    // responseModalities is always ["AUDIO"] on native-audio models.
    const muted = buildGeminiSetupMessage({
      apiKey: "test-key",
      model: "gemini-4-live",
      systemInstruction: "sys",
      tools: ACTION_TOOLS,
      voiceEnabled: false,
      vadEagerness: "medium",
    }) as { setup: Record<string, unknown> };
    expect(muted.setup.outputAudioTranscription).toEqual({});
    expect(muted.setup.inputAudioTranscription).toEqual({});
    expect(
      ((muted.setup.realtimeInputConfig as Record<string, unknown>).automaticActivityDetection as Record<string, unknown>)
        .silenceDurationMs,
    ).toBe(520);
  });

  it("routes Gemini Live profile to gemini-bidi strategy and builds concise system instruction", () => {
    expect(resolveLiveEngineKind({ provider: "gemini-live", model: "models/gemini-4-live" })).toBe("gemini-bidi");
    const bidiPolicy = resolveLiveEnginePolicy({ provider: "gemini-live", model: "models/gemini-4-live" });
    expect(bidiPolicy.isFullDuplex).toBe(false);
    expect(bidiPolicy.billingMode).toBe("per-token");
    expect(bidiPolicy.sendClientSpeechEnd).toBe(false);
    expect(bidiPolicy.syncPostActionFrame).toBe(true);
    expect(bidiPolicy.useSlimActionTools).toBe(true);
    const bidiPrompt = buildEngineSystemInstruction(bidiPolicy, "LEGACY_BASE_BLOAT", "MEM");
    expect(bidiPrompt).not.toContain("LEGACY_BASE_BLOAT");
    expect(bidiPrompt).toContain("MEM");
    expect(bidiPrompt).toContain("ZERO English filler");
    expect(bidiPrompt).toContain("anchor");
    expect(bidiPrompt).toContain("已做好");
    expect(bidiPrompt).toContain("osascript");
  });

  it("places scheduling at top-level on FunctionResponse and omits it cleanly when includeScheduling=false", () => {
    const payload = buildGeminiToolResponseMessage([
      { id: "c1", name: "render_svg_overlay", result: { ok: true, bytes: 420 }, scheduling: "SILENT" },
      { id: "c2", name: "recall_context", result: { ok: true, hits: [] }, scheduling: "WHEN_IDLE" },
    ]) as {
      toolResponse: {
        functionResponses: Array<{
          id: string;
          name: string;
          scheduling?: string;
          response: Record<string, unknown>;
        }>;
      };
    };

    expect(payload.toolResponse.functionResponses).toEqual([
      { id: "c1", name: "render_svg_overlay", response: { result: { ok: true, bytes: 420 } }, scheduling: "SILENT" },
      { id: "c2", name: "recall_context", response: { result: { ok: true, hits: [] } }, scheduling: "WHEN_IDLE" },
    ]);
    expect("scheduling" in payload.toolResponse.functionResponses[0]!.response).toBe(false);

    const noSched = buildGeminiToolResponseMessage(
      [{ id: "c3", name: "click_xy", result: { ok: true }, scheduling: "WHEN_IDLE" }],
      { includeScheduling: false },
    ) as { toolResponse: { functionResponses: Array<Record<string, unknown>> } };
    expect(noSched.toolResponse.functionResponses).toEqual([
      { id: "c3", name: "click_xy", response: { result: { ok: true } } },
    ]);
    expect("scheduling" in noSched.toolResponse.functionResponses[0]!).toBe(false);
  });

  it("classifies transient TLS/proxy setup errors vs permanent protocol/auth errors", () => {
    expect(isTransientGeminiConnectError("Client network socket disconnected before secure TLS connection was established")).toBe(true);
    expect(isTransientGeminiConnectError("Gemini Live closed during setup: code 1000")).toBe(true);
    expect(isTransientGeminiConnectError("Gemini Live setup timed out")).toBe(true);
    expect(isTransientGeminiConnectError("proxy CONNECT timed out (127.0.0.1:7897)")).toBe(true);
    expect(isTransientGeminiConnectError("Gemini Live closed during setup: 1007 Thinking level is not supported")).toBe(false);
    expect(isTransientGeminiConnectError("HTTP 403 Forbidden: API key not valid")).toBe(false);
  });

  it("redacts API keys and tokens from error messages cleanly", () => {
    expect(redactLiveSecret("connect failed wss://x?key=AIzaSy1234567890abcdefghijk")).toBe(
      "connect failed wss://x?key=[REDACTED]",
    );
    expect(redactLiveSecret("bad token AIzaSy1234567890abcdefghijk in header")).toBe(
      "bad token [REDACTED] in header",
    );
    expect(redactLiveSecret("token AQ.Ab8RN6abcdefghijklmnop leaked")).toBe(
      "token [REDACTED] leaked",
    );
    expect(redactLiveSecret("Authorization: Bearer sk-secret-token-12345")).toBe(
      "Authorization: Bearer [REDACTED]",
    );
  });

  it("GeminiLiveAdapter emits a 100ms post-speech zero-PCM silence tail up to 1.2s, resets on new audio, and cancels cleanly on streamEnd/close", async () => {
    const received: Array<Record<string, unknown>> = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const port = (wss.address() as { port: number }).port;
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        received.push(msg);
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }));
        }
      });
    });

    const adapter = new GeminiLiveAdapter();
    try {
      await adapter.connect(
        {
          apiKey: "test-key",
          model: "gemini-4-live",
          baseUrl: `ws://127.0.0.1:${port}`,
          systemInstruction: "sys",
          tools: [],
        },
        {
          onReady: () => {},
          onAudioOut: () => {},
          onTranscript: () => {},
          onToolCalls: () => {},
          onToolCallCancelled: () => {},
          onInterrupted: () => {},
          onTurnComplete: () => {},
          onError: () => {},
          onClose: () => {},
        },
      );

      const expectedSilenceB64 = Buffer.alloc(3200).toString("base64");
      const getAudioChunks = () =>
        received
          .map((m) => (m.realtimeInput as { audio?: { mimeType?: string; data?: string } } | undefined)?.audio)
          .filter((a): a is { mimeType?: string; data?: string } => Boolean(a));
      const countSilenceChunks = () => getAudioChunks().filter((a) => a.data === expectedSilenceB64).length;

      // 1. Fresh audio arriving within <100ms resets the tail timer -> ZERO silence chunks during active speech.
      const speech = Buffer.alloc(640, 0x22);
      adapter.sendAudio(speech, 16_000);
      await new Promise((r) => setTimeout(r, 45));
      adapter.sendAudio(speech, 16_000);
      await new Promise((r) => setTimeout(r, 45));
      expect(countSilenceChunks()).toBe(0);

      // 2. When speech stops, emits 100ms zero-PCM (3200B @ 16kHz) chunks up to SILENCE_TAIL_MAX_CHUNKS (12 = 1.2s) and stops cleanly.
      await new Promise((r) => setTimeout(r, SILENCE_TAIL_INTERVAL_MS * (SILENCE_TAIL_MAX_CHUNKS + 3)));
      expect(countSilenceChunks()).toBe(SILENCE_TAIL_MAX_CHUNKS);
      const silenceFrames = getAudioChunks().filter((a) => a.data === expectedSilenceB64);
      expect(silenceFrames.every((f) => f.mimeType === "audio/pcm;rate=16000")).toBe(true);

      // Idle session must spend ZERO additional silence chunks after the 1.2s tail finishes.
      await new Promise((r) => setTimeout(r, 250));
      expect(countSilenceChunks()).toBe(SILENCE_TAIL_MAX_CHUNKS);

      // 3. sendAudioStreamEnd() immediately cancels an armed silence tail.
      adapter.sendAudio(speech, 16_000);
      await new Promise((r) => setTimeout(r, 150));
      const countBeforeStreamEnd = countSilenceChunks();
      expect(countBeforeStreamEnd).toBeGreaterThanOrEqual(SILENCE_TAIL_MAX_CHUNKS + 1);
      adapter.sendAudioStreamEnd();
      await new Promise((r) => setTimeout(r, 250));
      expect(countSilenceChunks()).toBe(countBeforeStreamEnd);
      expect(received.some((m) => (m.realtimeInput as { audioStreamEnd?: boolean } | undefined)?.audioStreamEnd === true)).toBe(true);

      // 4. close() immediately cancels an armed silence tail.
      adapter.sendAudio(speech, 16_000);
      const countBeforeClose = countSilenceChunks();
      adapter.close();
      await new Promise((r) => setTimeout(r, 250));
      expect(countSilenceChunks()).toBe(countBeforeClose);
    } finally {
      adapter.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});
