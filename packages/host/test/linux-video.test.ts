import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import { linuxVideoCommand } from "../src/linux-video.js";
import { probeLinuxScreen, type LinuxScreenDiagnostics } from "../src/linux-screen.js";
import { WindowsVideoSession, type VideoCaptureOptions } from "../src/windows-video.js";

const display = { index: 0, screen: 0, name: "screen", w: 1920, h: 1080 };
const options: VideoCaptureOptions = { screen: 0, width: 1920, fps: 30, bitrate: 6_000_000, baseline: false };

const diagnostics = (installed: string[], nvenc = false): Promise<LinuxScreenDiagnostics> => probeLinuxScreen({
  env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" },
  runCommand: async (command, args) => {
    if (command === "which" && !installed.includes(args[0]!)) throw new Error("not installed");
    if (command === "gst-launch-1.0" && args.includes("nvh264enc") && !nvenc) throw new Error("no device");
    return { stdout: "", stderr: "" };
  },
});

describe("the Linux video track's capture", () => {
  it("encodes Main profile at the track's size on the GPU", async () => {
    const command = linuxVideoCommand(await diagnostics(["gst-launch-1.0"], true), options, display, { LINKSHELL_PIPEWIRE_NODE: "57" });
    expect(command?.command).toBe("gst-launch-1.0");
    expect(command?.args).toContain("path=57");
    expect(command?.args).toContain("video/x-raw,format=NV12,width=1920,height=1080,pixel-aspect-ratio=1/1,framerate=30/1");
    expect(command?.args).toContain("bitrate=6000");
    expect(command?.args).toContain("video/x-h264,stream-format=byte-stream,alignment=au,profile=main");
  });

  it("encodes Constrained Baseline for a viewer that takes nothing else", async () => {
    const command = linuxVideoCommand(await diagnostics(["gst-launch-1.0"], true), { ...options, baseline: true }, display, {});
    expect(command?.args).toContain("video/x-h264,stream-format=byte-stream,alignment=au,profile=constrained-baseline");
  });

  it("is left to the compatibility stream when capture is two processes", async () => {
    expect(linuxVideoCommand(await diagnostics(["wf-recorder", "ffmpeg"]), options, display, {})).toBeDefined();
    const piped = await probeLinuxScreen({
      env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" },
      runCommand: async (command, args) => {
        if (command === "which" && !["wf-recorder", "ffmpeg"].includes(args[0]!)) throw new Error("not installed");
        return { stdout: "libx264 x11grab", stderr: "" };
      },
    });
    expect(linuxVideoCommand(piped, options, display, {})).toBeUndefined();
  });
});

describe("the host's video sender with another computer's capture", () => {
  const sessions: WindowsVideoSession[] = [];
  afterEach(() => { for (const session of sessions.splice(0)) session.end(); });

  it("starts that capture, stops it with a signal and says when it has ended", async () => {
    const asked: VideoCaptureOptions[] = [];
    const signals: string[] = [];
    let ended = 0;
    const session = new WindowsVideoSession(
      { screen: 0, iceServers: [], maxWidth: 1920 },
      { tell: () => {}, input: () => {}, lost: () => {}, log: () => {} },
      {
        platform: "Linux",
        ended: () => { ended++; },
        capture: (wanted) => {
          asked.push(wanted);
          const child = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(), stderr: new PassThrough(), stdin: null, exitCode: null, signalCode: null,
            kill: (signal: string) => { signals.push(signal); child.emit("close"); return true; },
          });
          return child as unknown as ChildProcess;
        },
      },
    );
    sessions.push(session);
    void session.offer();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(asked).toEqual([{ screen: 0, width: 1920, fps: 60, bitrate: expect.any(Number), baseline: false }]);
    session.end();
    expect(signals).toEqual(["SIGTERM"]);
    expect(ended).toBe(1);
  });

  it("drives a native in-process stream with live configure, audio toggle, native input, and releaseAll", async () => {
    const sets: unknown[] = [];
    const pauses: boolean[] = [];
    const audios: boolean[] = [];
    const inputs: unknown[] = [];
    let keys = 0;
    let ended = 0;

    const session = new WindowsVideoSession(
      { screen: 0, iceServers: [], maxWidth: 1920, audio: true },
      { tell: () => {}, input: () => {}, lost: () => {}, log: () => {} },
      {
        platform: "Linux",
        encoder: "nvenc",
        keys: true,
        nativeInput: true,
        displaySize: (s) => (s === 1 ? { w: 2560, h: 1440 } : { w: 1920, h: 1080 }),
        nativeStream: async (_opts, callbacks) => {
          // Emit initial IDR so warmup resolves immediately.
          setTimeout(() => {
            callbacks.frame(Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 0, 1, 0x65, 0x88]), true, 0);
          }, 5);
          return {
            ready: Promise.resolve({ width: 1920, height: 1080, fps: 60, encoder: "nvenc" }),
            set: (next) => sets.push(next),
            key: () => { keys++; },
            pause: (p) => pauses.push(p),
            setAudio: (e) => audios.push(e),
            sendInput: (ev) => inputs.push(ev),
            end: () => { ended++; },
          };
        },
      },
    );
    sessions.push(session);
    await session.offer();
    expect(session.keys).toBe(true);

    // Live screen & width switch updates the existing stream without restarting it.
    const cfg = await session.configure({ requestId: 1, screen: 1, maxWidth: 1280, maxFps: 60, paused: false, inputGeneration: 2 });
    expect(cfg).toEqual({ screen: 1, width: 1280, height: 720, maxFps: 60, paused: false, generation: 2 });
    expect(sets.at(-1)).toMatchObject({ screen: 1, width: 1280, fps: 60 });
    expect(keys).toBe(1);

    session.setAudio(false);
    expect(audios).toEqual([false]);

    session.sendNativeInput({ t: "keydown", code: "ControlLeft" });
    expect(inputs).toEqual([{ t: "keydown", code: "ControlLeft" }]);

    session.pause(true);
    expect(pauses).toEqual([true]);
    expect(inputs.at(-1)).toEqual({ t: "releaseAll" });

    session.end();
    expect(ended).toBe(1);
  });
});
