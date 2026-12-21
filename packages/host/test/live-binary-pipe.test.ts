import { createConnection } from "node:net";
import { describe, expect, it } from "vitest";
import {
  decodeAudioMeta,
  encodeAudioMeta,
  encodeLivePipeFrame,
  LIVE_FRAME_AI_AUDIO,
  LIVE_FRAME_AI_AUDIO_FLUSH,
  LIVE_FRAME_AX_SNAPSHOT,
  LIVE_FRAME_MIC_UPLINK,
  LIVE_FRAME_VIDEO,
  LIVE_PIPE_MAX_PAYLOAD_BYTES,
  LiveBinaryPipeServer,
  LivePipeDecoder,
  MIC_FLAG_SPEECH_END,
  VIDEO_FLAG_IS_ROI,
  type LivePipeFrame,
} from "../src/live/binary-pipe.js";

describe("LiveBinaryPipe framing", () => {
  it("roundtrips fragmented video, audio, and AX frames without dropping bytes", () => {
    const meta = encodeAudioMeta({ sampleRate: 16000, epoch: 7, channels: 1 });
    const f1 = encodeLivePipeFrame(LIVE_FRAME_MIC_UPLINK, MIC_FLAG_SPEECH_END, meta, Buffer.from([1, 2, 3, 4]));
    const f2 = encodeLivePipeFrame(LIVE_FRAME_VIDEO, VIDEO_FLAG_IS_ROI, Buffer.from('{"w":512}'), Buffer.from("jpeg"));
    const f3 = encodeLivePipeFrame(LIVE_FRAME_AX_SNAPSHOT, 0, Buffer.alloc(0), Buffer.from('{"seq":1}'));
    const stream = Buffer.concat([f1, f2, f3]);

    const decoder = new LivePipeDecoder();
    const got: LivePipeFrame[] = [];
    // Feed in odd 3-byte chunks to exercise header/meta/payload boundary splits.
    for (let i = 0; i < stream.length; i += 3) {
      decoder.push(stream.subarray(i, i + 3), (frame) => got.push(frame));
    }

    expect(got).toHaveLength(3);
    expect(got[0]!.kind).toBe(LIVE_FRAME_MIC_UPLINK);
    expect(got[0]!.flags).toBe(MIC_FLAG_SPEECH_END);
    expect(decodeAudioMeta(got[0]!.meta)).toEqual({ sampleRate: 16000, epoch: 7, channels: 1 });
    expect([...got[0]!.payload]).toEqual([1, 2, 3, 4]);

    expect(got[1]!.kind).toBe(LIVE_FRAME_VIDEO);
    expect(got[1]!.flags).toBe(VIDEO_FLAG_IS_ROI);
    expect(got[1]!.meta.toString("utf8")).toBe('{"w":512}');
    expect(got[1]!.payload.toString("utf8")).toBe("jpeg");

    expect(got[2]!.kind).toBe(LIVE_FRAME_AX_SNAPSHOT);
    expect(got[2]!.payload.toString("utf8")).toBe('{"seq":1}');
  });

  it("rejects oversize payload headers and wrong versions", () => {
    const decoder = new LivePipeDecoder();
    const badVer = Buffer.alloc(12);
    badVer.writeUInt8(99, 0);
    expect(() => decoder.push(badVer, () => {})).toThrow(/version/);

    const decoder2 = new LivePipeDecoder();
    const huge = Buffer.alloc(12);
    huge.writeUInt8(1, 0);
    huge.writeUInt32BE(LIVE_PIPE_MAX_PAYLOAD_BYTES + 1, 8);
    expect(() => decoder2.push(huge, () => {})).toThrow(/too large/);
    // Decoder resets cleanly after header errors and can decode subsequent valid frames.
    const valid = encodeLivePipeFrame(LIVE_FRAME_AX_SNAPSHOT, 0, Buffer.alloc(0), Buffer.from("{}"));
    const recovered: LivePipeFrame[] = [];
    decoder2.push(valid, (f) => recovered.push(f));
    expect(recovered).toHaveLength(1);
  });

  it("returns false for empty audio buffers and isolates onFrame errors without tearing down the pipe", async () => {
    const errors: string[] = [];
    const seen: number[] = [];
    const server = new LiveBinaryPipeServer({
      onFrame: (frame) => {
        seen.push(frame.kind);
        if (seen.length === 1) throw new Error("boom in handler");
      },
      onError: (err) => errors.push(err.message),
    });
    await server.listen();
    try {
      const client = createConnection(server.path);
      await new Promise<void>((resolve) => client.once("connect", resolve));
      expect(server.sendAiAudio(Buffer.alloc(0), 24000, 1, true)).toBe(false);
      const f = encodeLivePipeFrame(LIVE_FRAME_AX_SNAPSHOT, 0, Buffer.alloc(0), Buffer.from("{}"));
      client.write(Buffer.concat([f, f]));
      await new Promise((r) => setTimeout(r, 30));
      expect(seen).toEqual([LIVE_FRAME_AX_SNAPSHOT, LIVE_FRAME_AX_SNAPSHOT]);
      expect(errors).toContain("boom in handler");
      client.destroy();
    } finally {
      server.close();
    }
  });

  it("transfers full-duplex binary audio & flush over a 0600 Unix socket", async () => {
    const received: LivePipeFrame[] = [];
    const server = new LiveBinaryPipeServer({
      onFrame: (frame) => received.push(frame),
    });
    await server.listen();

    try {
      const client = createConnection(server.path);
      await new Promise<void>((resolve) => client.once("connect", resolve));

      const clientReceived: LivePipeFrame[] = [];
      const clientDecoder = new LivePipeDecoder();
      client.on("data", (chunk: Buffer) => clientDecoder.push(chunk, (f) => clientReceived.push(f)));

      const uplink = encodeLivePipeFrame(
        LIVE_FRAME_MIC_UPLINK,
        0,
        encodeAudioMeta({ sampleRate: 16000, epoch: 1, channels: 1 }),
        Buffer.alloc(320),
      );
      client.write(uplink);

      await new Promise((r) => setTimeout(r, 30));
      expect(received).toHaveLength(1);
      expect(received[0]!.payload.length).toBe(320);

      expect(server.sendAiAudio(Buffer.alloc(480), 24000, 9, true)).toBe(true);
      expect(server.sendAudioFlush(10, 24000)).toBe(true);

      await new Promise((r) => setTimeout(r, 30));
      expect(clientReceived.map((f) => f.kind)).toEqual([LIVE_FRAME_AI_AUDIO, LIVE_FRAME_AI_AUDIO_FLUSH]);
      expect(decodeAudioMeta(clientReceived[1]!.meta)?.epoch).toBe(10);
      client.destroy();
    } finally {
      server.close();
    }
  });
});
