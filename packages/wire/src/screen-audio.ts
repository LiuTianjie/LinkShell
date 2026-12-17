/**
 * Binary packet framing for the remote screen `"audio"` (downlink stereo) and `"mic"` (uplink mono)
 * lossy WebRTC DataChannels.
 * Format (8-byte big-endian header + payload):
 *   [u8 version=1][u8 codec][u16 seq BE][u32 timestampMs BE][payload]
 */

export const SCREEN_AUDIO_VERSION = 1;
export const SCREEN_AUDIO_CODEC_OPUS = 1;
export const SCREEN_AUDIO_CODEC_PCM16 = 2;
export const SCREEN_AUDIO_CODEC_OPUS_MONO = 3;
export const SCREEN_AUDIO_CODEC_PCM16_MONO = 4;
export const SCREEN_AUDIO_SAMPLE_RATE = 48000;
export const SCREEN_AUDIO_CHANNELS = 2;
export const SCREEN_MIC_CHANNELS = 1;
export const SCREEN_AUDIO_FRAME_MS = 20;
export const SCREEN_AUDIO_FRAME_SAMPLES = (SCREEN_AUDIO_SAMPLE_RATE * SCREEN_AUDIO_FRAME_MS) / 1000;
export const SCREEN_MIC_PCM16_FRAME_BYTES = SCREEN_AUDIO_FRAME_SAMPLES * SCREEN_MIC_CHANNELS * 2;
export const SCREEN_AUDIO_HEADER_BYTES = 8;

export type ScreenAudioCodec =
  | typeof SCREEN_AUDIO_CODEC_OPUS
  | typeof SCREEN_AUDIO_CODEC_PCM16
  | typeof SCREEN_AUDIO_CODEC_OPUS_MONO
  | typeof SCREEN_AUDIO_CODEC_PCM16_MONO;

export type ScreenMicMode = "ptt" | "handsfree";

/** Live status of the host's virtual microphone driver and routing state. */
export interface ScreenMicStatus {
  supported: boolean;
  installed: boolean;
  installing?: boolean;
  active: boolean;
  autoSwitch: boolean;
  deviceName?: string;
  inputClients?: number;
  error?: string;
}

export interface ScreenAudioPacketInput {
  codec: ScreenAudioCodec;
  seq: number;
  timestampMs: number;
  payload: Uint8Array;
}

export interface ScreenAudioPacket {
  version: number;
  codec: ScreenAudioCodec;
  seq: number;
  timestampMs: number;
  payload: Uint8Array;
}

export function isValidScreenAudioCodec(codec: number): codec is ScreenAudioCodec {
  return (
    codec === SCREEN_AUDIO_CODEC_OPUS ||
    codec === SCREEN_AUDIO_CODEC_PCM16 ||
    codec === SCREEN_AUDIO_CODEC_OPUS_MONO ||
    codec === SCREEN_AUDIO_CODEC_PCM16_MONO
  );
}

export function encodeScreenAudioPacket(input: ScreenAudioPacketInput): Uint8Array {
  const out = new Uint8Array(SCREEN_AUDIO_HEADER_BYTES + input.payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, SCREEN_AUDIO_VERSION);
  view.setUint8(1, input.codec);
  view.setUint16(2, input.seq & 0xffff, false);
  view.setUint32(4, input.timestampMs >>> 0, false);
  out.set(input.payload, SCREEN_AUDIO_HEADER_BYTES);
  return out;
}

export function decodeScreenAudioPacket(bytes: Uint8Array): ScreenAudioPacket | undefined {
  if (bytes.byteLength < SCREEN_AUDIO_HEADER_BYTES) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(0);
  if (version !== SCREEN_AUDIO_VERSION) return undefined;
  const codec = view.getUint8(1);
  if (!isValidScreenAudioCodec(codec)) return undefined;
  const seq = view.getUint16(2, false);
  const timestampMs = view.getUint32(4, false);
  const payload = bytes.subarray(SCREEN_AUDIO_HEADER_BYTES);
  return { version, codec, seq, timestampMs, payload };
}
