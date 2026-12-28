import { EventEmitter } from "node:events";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { LinuxNativeEngine, localCandidateIps, nativeIceSettings } from "../src/linux-native.js";

function encodeRecord(kind: number, flags: number, generation: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length, 0);
  header[4] = kind;
  header[5] = flags;
  header[6] = generation;
  header[7] = 0;
  return Buffer.concat([header, payload]);
}

describe("the direct transport's servers", () => {
  it("takes STUN as a list and TURN only with a login it can use over UDP", () => {
    const servers = [
      { urls: ["stun:stun.example.com:3478", "stun:STUN.example.com:3478", "stun:tcp.example.com:3478?transport=tcp"] },
      { urls: ["turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:443?transport=tcp"], username: "u", credential: "c" },
    ];
    expect(nativeIceSettings(servers)).toEqual({ stunServers: "stun.example.com:3478", turnServers: JSON.stringify(servers) });
    expect(nativeIceSettings([{ urls: ["turn:turn.example.com:3478?transport=tcp"], username: "u", credential: "c" }])).toEqual({});
    expect(nativeIceSettings([{ urls: ["turn:turn.example.com:3478"] }])).toEqual({});
    expect(nativeIceSettings(undefined)).toEqual({});
  });
});

describe("this computer's candidate addresses", () => {
  it("names IPv4 first and leaves loopback and link-local out", () => {
    const address = (address: string, family: "IPv4" | "IPv6", internal = false) => ({ address, family, internal, netmask: "", mac: "", cidr: null }) as never;
    expect(localCandidateIps({
      lo: [address("127.0.0.1", "IPv4", true)],
      eth0: [address("fe80::1", "IPv6"), address("2001:db8::2", "IPv6"), address("192.168.2.112", "IPv4")],
    })).toBe("192.168.2.112,2001:db8::2");
    expect(localCandidateIps({})).toBe("127.0.0.1");
  });
});

describe("the persistent native Linux media engine", () => {
  const spawnFakeEngine = (overrides: Record<string, unknown> = {}) => {
    const written: Record<string, unknown>[] = [];
    const spawnArgs: string[][] = [];
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null,
      stdin: Object.assign(new PassThrough(), { writable: true, destroyed: false }),
      kill: () => true,
    });
    const says = (message: object) => child.stdout.write(`${JSON.stringify(message)}\n`);
    child.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        written.push(parsed);
        if (parsed.t === "status") {
          says({
            t: "status",
            recording: true,
            trusted: true,
            app: "LinkShell",
            video: true,
            videoReconfigure: true,
            nativeTransport: true,
            chroma444: true,
            keys: true,
            hevc: true,
            hwH264: true,
            ltr: true,
            audio: true,
            encoder: "nvenc",
            captureBackend: "wayland-pipewire",
            inputBackend: "portal-remote-desktop",
            ...overrides,
          });
        } else if (parsed.t === "displays") {
          says({
            t: "displays",
            list: [
              { screen: 0, name: "DP-1", w: 2560, h: 1440, main: true },
              { screen: 1, name: "HDMI-1", w: 1920, h: 1080, main: false },
            ],
          });
        }
      }
    });
    const engine = new LinuxNativeEngine("/opt/linkshell-screen", () => {}, {
      spawn: ((_cmd: string, args: string[]) => {
        spawnArgs.push(args);
        return child as unknown as ChildProcess;
      }) as unknown as typeof spawn,
      ips: () => "192.168.2.112",
    });
    const settle = () => new Promise(resolve => setTimeout(resolve, 15));
    return { engine, child, written, spawnArgs, says, settle };
  };

  it("spawns in persistent --engine mode, reports capabilities, and enumerates displays", async () => {
    const { engine, spawnArgs } = spawnFakeEngine();
    const status = await engine.status();
    expect(status).toMatchObject({
      recording: true,
      video: true,
      nativeTransport: true,
      videoReconfigure: true,
      hevc: true,
      chroma444: true,
      ltr: true,
      audio: true,
      keys: true,
      encoder: "nvenc",
      inputBackend: "portal-remote-desktop",
    });
    const displays = await engine.displays();
    expect(displays).toEqual([
      { screen: 0, name: "DP-1", w: 2560, h: 1440, main: true },
      { screen: 1, name: "HDMI-1", w: 1920, h: 1080, main: false },
    ]);
    expect(spawnArgs).toEqual([["--engine", "--parent-pid", String(process.pid)]]);
    engine.close();
  });

  it("routes native UDP offer, signaling, audio, live configure, native control, and exit cleanly", async () => {
    const { engine, child, written, says, settle } = spawnFakeEngine();
    const routed: Record<string, unknown>[] = [];
    await engine.offerNativeVideo(
      "linux-native-1",
      { screen: 0, maxWidth: 1920, maxFps: 60, codec: "hevc", chroma: "auto", audio: true, turnServers: [{ urls: ["stun:stun.example.com:3478"] }] },
      message => routed.push(message),
    );
    expect(written.at(-1)).toMatchObject({
      t: "native.open",
      v: "linux-native-1",
      screen: 0,
      maxWidth: 1920,
      maxFps: 60,
      codec: "hevc",
      chroma: "auto",
      audio: true,
      ips: "192.168.2.112",
    });

    // Native input backend reports trusted immediately without spawning a Host InputControl subprocess.
    const controlStates: unknown[] = [];
    const stopControl = engine.watchControl("linux-native-1", 0, state => controlStates.push(state));
    expect(controlStates).toEqual([{ available: true, trusted: true, app: "portal-remote-desktop" }]);

    says({ t: "native.offer", v: "linux-native-1", offer: "{}", codec: "hevc", chroma: "444", ltr: true });
    says({ t: "native.state", v: "linux-native-1", state: "connected" });
    await settle();
    expect(routed).toEqual([
      { t: "native.offer", v: "linux-native-1", offer: "{}", codec: "hevc", chroma: "444", ltr: true },
      { t: "native.state", v: "linux-native-1", state: "connected" },
    ]);

    engine.signal("linux-native-1", { t: "native.answer", answer: "{}" });
    expect(written.at(-1)).toEqual({ t: "native.answer", v: "linux-native-1", answer: "{}" });

    engine.setNativeAudio("linux-native-1", false);
    expect(written.at(-1)).toEqual({ t: "native.audio", v: "linux-native-1", enabled: false });

    const configured = engine.configureNativeVideo("linux-native-1", {
      requestId: 7,
      screen: 1,
      maxWidth: 1280,
      maxFps: 60,
      paused: false,
      inputGeneration: 3,
    });
    await settle();
    expect(written.at(-1)).toEqual({
      t: "native.configure",
      v: "linux-native-1",
      requestId: 7,
      screen: 1,
      maxWidth: 1280,
      maxFps: 60,
      paused: false,
      inputGeneration: 3,
    });
    says({ t: "native.configured", v: "linux-native-1", requestId: 7, screen: 1, width: 1280, height: 720, maxFps: 60, paused: false, generation: 3 });
    expect(await configured).toEqual({ screen: 1, width: 1280, height: 720, maxFps: 60, paused: false, generation: 3 });

    stopControl();
    child.emit("exit", 1);
    expect(routed.at(-1)).toEqual({ t: "gone" });
  });

  it("streams zero-delay length-framed video, audio, cursor, and shape records over a Unix domain socket", async () => {
    const { engine, written, says, settle } = spawnFakeEngine();
    const frames: Array<{ unit: Buffer; key: boolean; gen: number }> = [];
    const audioPackets: Buffer[] = [];
    const cursors: Array<[number, number]> = [];
    const shapes: Record<string, unknown>[] = [];

    const stream = await engine.openStream(
      { screen: 0, width: 1920, fps: 60, bitrate: 8_000_000, profile: "main", audio: true },
      {
        frame: (unit, key, gen) => frames.push({ unit: Buffer.from(unit), key, gen }),
        audio: (pkt) => audioPackets.push(Buffer.from(pkt)),
        cursor: (x, y) => cursors.push([x, y]),
        shape: (shape) => shapes.push(shape),
        exit: () => {},
      },
    );

    const openMsg = written.at(-1) as { t: string; v: string; socket: string };
    expect(openMsg.t).toBe("stream.open");
    expect(typeof openMsg.socket).toBe("string");

    says({ t: "stream.started", v: openMsg.v, width: 1920, height: 1080, fps: 60, encoder: "nvenc" });
    expect(await stream.ready).toEqual({ width: 1920, height: 1080, fps: 60, encoder: "nvenc" });

    // Connect as the native binary would and send video, audio, cursor, and shape records.
    const client = connect(openMsg.socket);
    await new Promise<void>(resolve => client.once("connect", resolve));

    const keyPayload = Buffer.from([0, 0, 0, 1, 0x65, 0x88]);
    const audioPayload = Buffer.from([1, 2, 0, 1, 0, 0, 0, 20, 0xaa, 0xbb]);
    const cursorPayload = Buffer.alloc(4);
    cursorPayload.writeUInt16BE(32768, 0);
    cursorPayload.writeUInt16BE(16384, 2);
    const shapePayload = Buffer.from(JSON.stringify({ t: "shape", id: "ptr-1", w: 16, h: 16 }));

    client.write(Buffer.concat([
      encodeRecord(0, 1, 2, keyPayload),
      encodeRecord(1, 0, 0, audioPayload),
      encodeRecord(2, 0, 0, cursorPayload),
      encodeRecord(3, 0, 0, shapePayload),
    ]));
    await settle();

    expect(frames).toEqual([{ unit: keyPayload, key: true, gen: 2 }]);
    expect(audioPackets).toEqual([audioPayload]);
    expect(cursors[0]![0]).toBeCloseTo(0.5, 3);
    expect(cursors[0]![1]).toBeCloseTo(0.25, 3);
    expect(shapes).toEqual([{ t: "shape", id: "ptr-1", w: 16, h: 16 }]);

    // Verify zero-restart live controls.
    stream.set({ bitrate: 3_000_000 });
    expect(written.at(-1)).toEqual({ t: "stream.set", v: openMsg.v, bitrate: 3_000_000 });
    stream.key();
    expect(written.at(-1)).toEqual({ t: "stream.key", v: openMsg.v });
    stream.pause(true);
    expect(written.at(-1)).toEqual({ t: "stream.pause", v: openMsg.v, paused: true });
    stream.setAudio(false);
    expect(written.at(-1)).toEqual({ t: "stream.audio", v: openMsg.v, enabled: false });
    stream.sendInput({ t: "keydown", code: "KeyA" });
    expect(written.at(-1)).toEqual({ t: "stream.input", v: openMsg.v, event: { t: "keydown", code: "KeyA" } });

    stream.end();
    expect(written.at(-1)).toEqual({ t: "stream.close", v: openMsg.v });
    client.destroy();
    engine.close();
  });
});
