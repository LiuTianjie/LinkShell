import { describe, expect, it } from "vitest";
import {
  decodeScreenAudioPacket,
  encodeScreenAudioPacket,
  SCREEN_AUDIO_CODEC_OPUS_MONO,
  SCREEN_AUDIO_CODEC_PCM16_MONO,
  SCREEN_MIC_PCM16_FRAME_BYTES,
} from "@linkshell/wire";
import { viewerPage } from "../src/screen-viewer.js";

describe("screen remote microphone viewer integration", () => {
  it("renders mic toolbar button, PTT/hands-free dock, and connection panel controls", () => {
    const html = viewerPage("darwin", "zh");
    expect(html).toContain('id="micbar"');
    expect(html).toContain('id="mic-dock"');
    expect(html).toContain('id="mic-ptt"');
    expect(html).toContain('id="mic-mode"');
    expect(html).toContain('id="micpanel"');
    expect(html).toContain('id="micautoswitch"');
    expect(html).toContain('id="micinstall"');
    expect(html).toContain('channel.label === "mic"');
    expect(html).toContain("AUDIO_CODEC_OPUS_MONO = 3");
    expect(html).toContain("AUDIO_CODEC_PCM16_MONO = 4");
    expect(html).toContain("window.linkshellMicState");
  });

  it("supports zh, en, and ja localization for microphone controls", () => {
    const html = viewerPage("darwin", "en");
    expect(html).toContain("Remote Microphone");
    expect(html).toContain("Hold to Talk");
    expect(html).toContain("リモートマイク");
    expect(html).toContain("押して話す");
  });

  it("encodes and decodes mono mic voice packets compatibly with the wire contract", () => {
    const pcm = new Uint8Array(SCREEN_MIC_PCM16_FRAME_BYTES);
    const encoded = encodeScreenAudioPacket({
      codec: SCREEN_AUDIO_CODEC_PCM16_MONO,
      seq: 42,
      timestampMs: 840,
      payload: pcm,
    });
    const decoded = decodeScreenAudioPacket(encoded);
    expect(decoded?.codec).toBe(SCREEN_AUDIO_CODEC_PCM16_MONO);
    expect(decoded?.seq).toBe(42);
    expect(decoded?.timestampMs).toBe(840);
    expect(decoded?.payload.byteLength).toBe(1920);

    const opusEncoded = encodeScreenAudioPacket({
      codec: SCREEN_AUDIO_CODEC_OPUS_MONO,
      seq: 43,
      timestampMs: 860,
      payload: new Uint8Array([0x01, 0x02, 0x03]),
    });
    const opusDecoded = decodeScreenAudioPacket(opusEncoded);
    expect(opusDecoded?.codec).toBe(SCREEN_AUDIO_CODEC_OPUS_MONO);
    expect(opusDecoded?.seq).toBe(43);
  });
});
