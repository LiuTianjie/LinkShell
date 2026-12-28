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
});
