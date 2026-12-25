import type { LiveProvider } from "@linkshell/wire";

export type ToolScheduling = "INTERRUPT" | "WHEN_IDLE" | "SILENT";

export interface BrainToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Gemini Live supports asynchronous `NON_BLOCKING` execution while speaking. */
  nonBlocking?: boolean;
}

export interface BrainToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface BrainToolResponse {
  id: string;
  name: string;
  result: Record<string, unknown>;
  scheduling?: ToolScheduling;
}

export type GeminiThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";

export interface BrainStartOptions {
  apiKey: string;
  model: string;
  systemInstruction: string;
  tools: BrainToolDeclaration[];
  voiceEnabled: boolean;
  voice?: string;
  region?: string;
  workspaceId?: string;
  baseUrl?: string;
  vadEagerness?: "high" | "medium";
  /** Optional explicit thinking level for Gemini 3+/4 Live (`"MINIMAL"` default on `gemini-4-live`). */
  thinkingLevel?: GeminiThinkingLevel;
  mediaResolution?: "MEDIA_RESOLUTION_LOW" | "MEDIA_RESOLUTION_MEDIUM" | "MEDIA_RESOLUTION_HIGH";
  env?: NodeJS.ProcessEnv;
}

export interface BrainCallbacks {
  onReady(): void;
  /** Optional hook emitted when an adapter starts processing a spoken/text command turn. */
  onTurnStart?(): void;
  onAudioOut(pcm16: Buffer, sampleRate: number): void;
  onTranscript(role: "user" | "assistant", text: string, final: boolean): void;
  onToolCalls(calls: BrainToolCall[]): void;
  onToolCallCancelled(ids: string[]): void;
  onInterrupted(): void;
  onTurnComplete(): void;
  onUsage?(inputTokens: number, outputTokens: number): void;
  onError(error: Error): void;
  onClose(reason?: string): void;
}

export interface RealtimeBrainAdapter {
  readonly provider: LiveProvider;
  readonly model: string;
  readonly inputSampleRate: number;
  readonly outputSampleRate: number;
  readonly supportsNonBlockingTools: boolean;
  connect(options: BrainStartOptions, callbacks: BrainCallbacks): Promise<void>;
  sendAudio(pcm16: Buffer, sampleRate: number): void;
  sendAudioStreamEnd(): void;
  sendVideoFrame(jpeg: Buffer, isRoi?: boolean): void;
  sendAxContext(text: string): void;
  sendSteerText(text: string): void;
  sendToolResponses(responses: BrainToolResponse[]): void;
  cancelResponse(): void;
  close(): void;
}

/** Tokens a generateContent request reports in `usageMetadata`. */
export interface GenerateContentUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
}
