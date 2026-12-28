import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { LinuxNativeEngine, localCandidateIps, nativeIceSettings } from "../src/linux-native.js";
import { probeLinuxScreen } from "../src/linux-screen.js";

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

describe("the Linux sender for the direct transport", () => {
  const display = { index: 0, screen: 0, name: "screen", w: 1920, h: 1080 };
  const start = async () => {
    const written: Record<string, unknown>[] = [];
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null,
      stdin: Object.assign(new PassThrough(), { writable: true, destroyed: false }),
      kill: () => true,
    });
    child.stdin.on("data", (chunk: Buffer) => { for (const line of chunk.toString().split("\n").filter(Boolean)) written.push(JSON.parse(line) as Record<string, unknown>); });
    const says = (message: object) => child.stdout.write(`${JSON.stringify(message)}\n`);
    const routed: Record<string, unknown>[] = [];
    let castClosed = 0;
    const engine = new LinuxNativeEngine("/opt/linkshell-screen", () => [display], () => {}, {
      spawn: (() => child as unknown as ChildProcess) as unknown as typeof spawn,
      probe: () => probeLinuxScreen({
        env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" },
        runCommand: async (command, args) => {
          if (command === "which" && args[0] !== "gst-launch-1.0") throw new Error("not installed");
          return { stdout: "", stderr: "" };
        },
      }),
      openCast: async () => ({ node: "57", close: () => { castClosed++; } }),
      ips: () => "192.168.2.112",
      env: { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" },
    });
    await engine.offerNativeVideo("linux-native-1", { screen: 0, maxWidth: 1280, turnServers: [{ urls: ["stun:stun.example.com:3478"] }] }, message => routed.push(message));
    const settle = () => new Promise(resolve => setTimeout(resolve, 10));
    return { engine, child, written, routed, says, settle, casts: () => castClosed };
  };

  it("opens the sender with a capture at the viewer's size and this computer's addresses", async () => {
    const { written } = await start();
    expect(written).toHaveLength(1);
    const open = written[0] as { t: string; ips: string; stunServers: string; capture: { command: string; args: string[]; width: number; height: number; fps: number; bitrate: number } };
    expect(open).toMatchObject({ t: "native.open", ips: "192.168.2.112", stunServers: "stun.example.com:3478" });
    expect(open.capture).toMatchObject({ command: "gst-launch-1.0", width: 1280, height: 720, fps: 60 });
    expect(open.capture.args).toContain("path=57");
    expect(open.capture.args).toContain(`bitrate=${Math.round(open.capture.bitrate / 1000)}`);
  });

  it("passes signaling both ways and tells the viewer when the sender has gone", async () => {
    const { engine, child, written, routed, says, settle, casts } = await start();
    says({ t: "native.offer", offer: "{}", codec: "h264" });
    says({ t: "native.state", state: "connected" });
    await settle();
    expect(routed).toEqual([{ t: "native.offer", offer: "{}", codec: "h264" }, { t: "native.state", state: "connected" }]);
    engine.signal("linux-native-1", { t: "native.answer", answer: "{}" });
    expect(written.at(-1)).toEqual({ t: "native.answer", answer: "{}" });
    child.emit("exit", 1);
    expect(routed.at(-1)).toEqual({ t: "gone" });
    expect(casts()).toBe(1);
  });

  it("restarts the capture at the bit rate the path carries, within the picture's ceiling", async () => {
    const { written, says, settle } = await start();
    const opened = (written[0] as { capture: { bitrate: number } }).capture.bitrate;
    says({ t: "native.bitrate", bps: 900_000 });
    await settle();
    expect(written.at(-1)).toMatchObject({ t: "native.capture", capture: { bitrate: 900_000 } });
    says({ t: "native.bitrate", bps: 80_000_000 });
    await settle();
    expect(written.at(-1)).toMatchObject({ t: "native.capture", capture: { bitrate: opened } });
    const count = written.length;
    says({ t: "native.bitrate", bps: opened * 0.95 });
    await settle();
    expect(written).toHaveLength(count);
  });

  it("answers a configuration once the sender has applied it", async () => {
    const { engine, written, says, settle } = await start();
    const paused = engine.configureNativeVideo("linux-native-1", { requestId: 7, screen: 0, maxWidth: 1280, paused: true, inputGeneration: 3 });
    await settle();
    expect(written.at(-1)).toEqual({ t: "native.configure", requestId: 7, paused: true, inputGeneration: 3 });
    says({ t: "native.configured", requestId: 7 });
    expect(await paused).toEqual({ screen: 0, width: 1280, height: 720, maxFps: 60, paused: true, generation: 3 });
    const resumed = engine.configureNativeVideo("linux-native-1", { requestId: 8, screen: 0, maxWidth: 1920, maxFps: 30, paused: false });
    await settle();
    expect(written.at(-1)).toMatchObject({ t: "native.configure", requestId: 8, paused: false, capture: { width: 1920, height: 1080, fps: 30 } });
    says({ t: "native.configured", requestId: 8 });
    expect(await resumed).toEqual({ screen: 0, width: 1920, height: 1080, maxFps: 30, paused: false });
    engine.endNativeVideo("linux-native-1");
    expect(written.at(-1)).toEqual({ t: "native.close" });
  });

  it("tells the viewer to use its video track when the capture never starts", async () => {
    const { routed, says, settle } = await start();
    says({ t: "native.capture.exit", message: "no element" });
    await settle();
    expect(routed).toEqual([{ t: "native.state", state: "failed", reason: "capture_failed" }]);
  });
});
