/**
 * Browser-mode full-duplex Web Audio helper for LinkShell Live (`data-shell="browser"`
 * or non-UDP fallback).
 *
 * - Capture: AudioWorklet (with ScriptProcessor fallback) -> 16kHz PCM16 mono 40ms frames.
 * - Playback: 24kHz PCM16 mono queue routed through a hidden `<audio>` element via
 *   `MediaStreamDestination` when available so Chromium's WebRTC AEC gets a clean far-end
 *   reference and avoids self-interruption, with `<1ms` synchronous flush on barge-in.
 */

export const LIVE_CAPTURE_SAMPLE_RATE = 16_000;
export const LIVE_CAPTURE_FRAME_SAMPLES = 640; // 40ms @ 16kHz

const WORKLET_PROCESSOR_NAME = "linkshell-live-pcm-capture";
const WORKLET_SOURCE = `
class LinkShellLivePcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length > 0) {
      this.port.postMessage(channel.slice(0));
    }
    return true;
  }
}
registerProcessor("${WORKLET_PROCESSOR_NAME}", LinkShellLivePcmCapture);
`;

/** Convert normalized Float32 [-1, 1] samples into signed little-endian PCM16 bytes. */
export function float32ToPcm16(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(i * 2, int16, true);
  }
  return bytes;
}

/** Convert signed little-endian PCM16 bytes into Float32 [-1, 1] samples. */
export function pcm16ToFloat32(bytes: Uint8Array): Float32Array {
  const count = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return out;
}

/** Box-filter downsample arbitrary rate Float32 mono PCM to targetRate (default 16kHz). */
export function downsampleTo16k(
  samples: Float32Array,
  inputRate: number,
  targetRate = LIVE_CAPTURE_SAMPLE_RATE,
): Float32Array {
  if (inputRate <= 0 || samples.length === 0) return new Float32Array(0);
  if (inputRate === targetRate) return samples.slice();
  const ratio = inputRate / targetRate;
  const outLength = Math.floor(samples.length / ratio);
  if (outLength <= 0) return new Float32Array(0);
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j += 1) {
      sum += samples[j] ?? 0;
      count += 1;
    }
    out[i] = count > 0 ? sum / count : 0;
  }
  return out;
}

export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToUint8(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0;
    sum += v * v;
  }
  return Math.min(1, Math.sqrt(sum / samples.length) * 4);
}

export interface LiveWebAudioCallbacks {
  onFrame(pcm16Base64: string, sampleRate: number): void;
  onLevel?(level: number): void;
  onError?(error: string): void;
}

export class LiveWebAudioEngine {
  private readonly callbacks: LiveWebAudioCallbacks;
  private playbackCtx?: AudioContext;
  private playbackGain?: GainNode;
  private playbackDest?: MediaStreamAudioDestinationNode;
  private playbackAudioEl?: HTMLAudioElement;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlayTime = 0;
  private minAudioEpoch = 0;

  private captureCtx?: AudioContext;
  private captureStream?: MediaStream;
  private captureSource?: MediaStreamAudioSourceNode;
  private workletNode?: AudioWorkletNode;
  private scriptNode?: ScriptProcessorNode;
  private workletBlobUrl?: string;
  private captureBuffer: number[] = [];
  private captureRunning = false;
  private muted = false;
  private pttAllowed = true;
  private lastLevelAt = 0;

  constructor(callbacks: LiveWebAudioCallbacks) {
    this.callbacks = callbacks;
  }

  private ensurePlayback(): AudioContext | undefined {
    if (typeof AudioContext === "undefined") return undefined;
    if (this.playbackCtx && this.playbackCtx.state !== "closed") {
      if (this.playbackCtx.state === "suspended") {
        void this.playbackCtx.resume().catch(() => undefined);
      }
      return this.playbackCtx;
    }
    const ctx = new AudioContext();
    const gain = ctx.createGain();
    gain.gain.value = 1;
    this.playbackCtx = ctx;
    this.playbackGain = gain;

    // Route through a hidden `<audio>` element when possible so Chromium AEC cancels AI speech.
    if (
      typeof document !== "undefined" &&
      typeof ctx.createMediaStreamDestination === "function"
    ) {
      try {
        const dest = ctx.createMediaStreamDestination();
        gain.connect(dest);
        const audio = document.createElement("audio");
        audio.autoplay = true;
        audio.setAttribute("playsinline", "");
        audio.muted = false;
        audio.srcObject = dest.stream;
        audio.style.display = "none";
        document.body.appendChild(audio);
        void audio.play().catch(() => undefined);
        this.playbackDest = dest;
        this.playbackAudioEl = audio;
        return ctx;
      } catch {
        // Fall through to direct AudioContext.destination.
      }
    }
    gain.connect(ctx.destination);
    return ctx;
  }

  playChunk(audioEpoch: number, pcm16Base64: string, sampleRate: number): void {
    if (audioEpoch < this.minAudioEpoch) return;
    if (audioEpoch > this.minAudioEpoch) {
      this.minAudioEpoch = audioEpoch;
    }
    const ctx = this.ensurePlayback();
    if (!ctx || !this.playbackGain) return;
    if (!pcm16Base64 || sampleRate < 8000) return;

    let bytes: Uint8Array;
    try {
      bytes = base64ToUint8(pcm16Base64);
    } catch {
      return;
    }
    const samples = pcm16ToFloat32(bytes);
    if (samples.length === 0) return;

    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.playbackGain);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.004, this.nextPlayTime);
    this.nextPlayTime = startAt + buffer.duration;
    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
      source.disconnect();
    };
    source.start(startAt);
  }

  /** Synchronously cut all queued AI speech (<1ms) and ignore older epochs. */
  flush(audioEpoch: number): void {
    if (audioEpoch >= this.minAudioEpoch) {
      this.minAudioEpoch = audioEpoch;
    }
    for (const source of this.activeSources) {
      try {
        source.onended = null;
        source.stop(0);
        source.disconnect();
      } catch {
        // Ignore sources that already stopped.
      }
    }
    this.activeSources.clear();
    this.nextPlayTime = 0;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.captureBuffer = [];
      this.callbacks.onLevel?.(0);
    }
  }

  setTransmitAllowed(allowed: boolean): void {
    this.pttAllowed = allowed;
    if (!allowed) {
      this.captureBuffer = [];
      this.callbacks.onLevel?.(0);
    }
  }

  private pushPcmSamples(samples: Float32Array, inputRate: number): void {
    if (!this.captureRunning || this.muted || !this.pttAllowed) return;
    const downsampled = downsampleTo16k(samples, inputRate, LIVE_CAPTURE_SAMPLE_RATE);
    if (downsampled.length === 0) return;

    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (this.callbacks.onLevel && now - this.lastLevelAt >= 50) {
      this.lastLevelAt = now;
      this.callbacks.onLevel(computeRms(downsampled));
    }

    for (let i = 0; i < downsampled.length; i += 1) {
      this.captureBuffer.push(downsampled[i]!);
    }
    while (this.captureBuffer.length >= LIVE_CAPTURE_FRAME_SAMPLES) {
      const frame = new Float32Array(this.captureBuffer.splice(0, LIVE_CAPTURE_FRAME_SAMPLES));
      const pcm = float32ToPcm16(frame);
      this.callbacks.onFrame(uint8ToBase64(pcm), LIVE_CAPTURE_SAMPLE_RATE);
    }
  }

  async startCapture(): Promise<boolean> {
    if (this.captureRunning) return true;
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof AudioContext === "undefined"
    ) {
      this.callbacks.onError?.("mic_unavailable");
      return false;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      const ctx = new AudioContext();
      if (ctx.state === "suspended") {
        await ctx.resume().catch(() => undefined);
      }
      const source = ctx.createMediaStreamSource(stream);
      this.captureStream = stream;
      this.captureCtx = ctx;
      this.captureSource = source;
      this.captureBuffer = [];
      this.captureRunning = true;

      if (
        typeof AudioWorkletNode !== "undefined" &&
        ctx.audioWorklet &&
        typeof URL !== "undefined" &&
        typeof Blob !== "undefined"
      ) {
        try {
          const blob = new Blob([WORKLET_SOURCE], { type: "application/javascript" });
          const blobUrl = URL.createObjectURL(blob);
          this.workletBlobUrl = blobUrl;
          await ctx.audioWorklet.addModule(blobUrl);
          if (!this.captureRunning) return false;
          const worklet = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME);
          worklet.port.onmessage = (event: MessageEvent<Float32Array>) => {
            if (event.data instanceof Float32Array) {
              this.pushPcmSamples(event.data, ctx.sampleRate);
            }
          };
          source.connect(worklet);
          // Connect silently to keep Chromium pumping the worklet graph.
          const silent = ctx.createGain();
          silent.gain.value = 0;
          worklet.connect(silent);
          silent.connect(ctx.destination);
          this.workletNode = worklet;
          return true;
        } catch {
          // Fall back to ScriptProcessorNode below if AudioWorklet is blocked.
        }
      }

      if (typeof ctx.createScriptProcessor === "function") {
        const processor = ctx.createScriptProcessor(1024, 1, 1);
        processor.onaudioprocess = (event: AudioProcessingEvent) => {
          const channel = event.inputBuffer.getChannelData(0);
          this.pushPcmSamples(channel, ctx.sampleRate);
        };
        source.connect(processor);
        const silent = ctx.createGain();
        silent.gain.value = 0;
        processor.connect(silent);
        silent.connect(ctx.destination);
        this.scriptNode = processor;
        return true;
      }

      this.stopCapture();
      this.callbacks.onError?.("mic_unavailable");
      return false;
    } catch {
      this.stopCapture();
      this.callbacks.onError?.("mic_unavailable");
      return false;
    }
  }

  stopCapture(): void {
    this.captureRunning = false;
    this.captureBuffer = [];
    this.callbacks.onLevel?.(0);
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      this.workletNode.disconnect();
      this.workletNode = undefined;
    }
    if (this.scriptNode) {
      this.scriptNode.onaudioprocess = null;
      this.scriptNode.disconnect();
      this.scriptNode = undefined;
    }
    if (this.captureSource) {
      this.captureSource.disconnect();
      this.captureSource = undefined;
    }
    if (this.captureStream) {
      for (const track of this.captureStream.getTracks()) {
        track.stop();
      }
      this.captureStream = undefined;
    }
    if (this.workletBlobUrl) {
      try {
        URL.revokeObjectURL(this.workletBlobUrl);
      } catch {
        // Ignore.
      }
      this.workletBlobUrl = undefined;
    }
    if (this.captureCtx) {
      void this.captureCtx.close().catch(() => undefined);
      this.captureCtx = undefined;
    }
  }

  dispose(): void {
    this.flush(this.minAudioEpoch + 1);
    this.stopCapture();
    if (this.playbackAudioEl) {
      this.playbackAudioEl.srcObject = null;
      this.playbackAudioEl.remove();
      this.playbackAudioEl = undefined;
    }
    if (this.playbackDest) {
      this.playbackDest.disconnect();
      this.playbackDest = undefined;
    }
    if (this.playbackGain) {
      this.playbackGain.disconnect();
      this.playbackGain = undefined;
    }
    if (this.playbackCtx) {
      void this.playbackCtx.close().catch(() => undefined);
      this.playbackCtx = undefined;
    }
  }
}
