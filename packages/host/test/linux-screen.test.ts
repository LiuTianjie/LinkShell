import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildLinuxCapturePlan,
  buildLinuxInputCommands,
  buildWaylandFfmpegMjpegArgs,
  buildWaylandGstArgs,
  buildWaylandWfRecorderArgs,
  buildX11CaptureArgs,
  buildX11MjpegCaptureArgs,
  detectLinuxDisplayServer,
  HEADLESS_LINUX_PROBLEM,
  JpegFrameSplitter,
  LinuxInputControl,
  listLinuxDisplays,
  parseWlrRandrJson,
  parseXdpyinfoDimensions,
  parseXrandrActiveMonitors,
  probeLinuxScreen,
} from "../src/linux-screen.js";
import { viewerPage } from "../src/screen-viewer.js";

function mockRunner(
  availableBins: Set<string>,
  options: {
    gstPlugins?: Set<string>;
    stdout?: Record<string, string>;
    ffmpegDevices?: string;
    ffmpegEncoders?: string;
  } = {},
) {
  return async (cmd: string, args: string[]) => {
    if (cmd === "which") {
      const bin = args[0] ?? "";
      if (availableBins.has(bin)) return { stdout: `/usr/bin/${bin}\n`, stderr: "" };
      throw new Error(`not found: ${bin}`);
    }
    if (cmd === "ffmpeg") {
      if (args.includes("-devices")) {
        return { stdout: options.ffmpegDevices ?? " D  x11grab         X11 screen capture, using XCB\n", stderr: "" };
      }
      if (args.includes("-encoders")) {
        return { stdout: options.ffmpegEncoders ?? " V..... libx264              libx264 H.264 / AVC\n", stderr: "" };
      }
    }
    if (cmd === "gst-inspect-1.0") {
      const plugin = args[0] ?? "";
      if (options.gstPlugins?.has(plugin)) return { stdout: plugin, stderr: "" };
      throw new Error(`missing plugin: ${plugin}`);
    }
    if (options.stdout?.[cmd] !== undefined) {
      return { stdout: options.stdout[cmd]!, stderr: "" };
    }
    throw new Error(`unexpected command: ${cmd}`);
  };
}

describe("linux-screen detection, probing, and capture builders", () => {
  it("detects Wayland, X11, and headless sessions from XDG_SESSION_TYPE, WAYLAND_DISPLAY, and DISPLAY", () => {
    expect(detectLinuxDisplayServer({})).toBe("headless");
    expect(detectLinuxDisplayServer({ XDG_SESSION_TYPE: "tty" })).toBe("headless");
    expect(detectLinuxDisplayServer({ DISPLAY: ":0" })).toBe("x11");
    expect(detectLinuxDisplayServer({ XDG_SESSION_TYPE: "x11" })).toBe("x11");
    expect(detectLinuxDisplayServer({ XDG_SESSION_TYPE: "wayland" })).toBe("wayland");
    expect(detectLinuxDisplayServer({ WAYLAND_DISPLAY: "wayland-0" })).toBe("wayland");
  });

  it("reports headless sessions as unsupported without spawning display probes", async () => {
    const runCommand = vi.fn();
    const diag = await probeLinuxScreen({ env: {}, runCommand });
    expect(diag).toMatchObject({
      displayServer: "headless",
      captureBackend: null,
      captureFormat: null,
      inputBackend: null,
      recording: false,
      control: false,
      problem: HEADLESS_LINUX_PROBLEM,
    });
    expect(runCommand).not.toHaveBeenCalled();
    expect(await listLinuxDisplays({ env: {}, runCommand })).toEqual([]);
  });

  it("reports structured diagnostics for X11 including x11grab and libx264/MJPEG fallback", async () => {
    const ok = await probeLinuxScreen({
      env: { XDG_SESSION_TYPE: "x11" },
      runCommand: mockRunner(new Set(["ffmpeg", "xdpyinfo", "xdotool"])),
    });
    expect(ok).toMatchObject({
      displayServer: "x11",
      captureBackend: "x11-ffmpeg",
      captureFormat: "h264",
      inputBackend: "xdotool",
      recording: true,
      control: true,
    });
    expect(ok.problem).toBeUndefined();

    // Fedora ffmpeg-free: x11grab present, libx264 absent -> falls back to X11 MJPEG.
    const fedora = await probeLinuxScreen({
      env: { DISPLAY: ":0" },
      runCommand: mockRunner(new Set(["ffmpeg", "xdotool"]), {
        ffmpegDevices: " D  x11grab  X11 screen capture\n",
        ffmpegEncoders: " V..... mjpeg  MJPEG\n",
      }),
    });
    expect(fedora).toMatchObject({
      displayServer: "x11",
      captureBackend: "x11-ffmpeg-mjpeg",
      captureFormat: "jpeg",
      recording: true,
      control: true,
    });
    const mjpegPlan = buildLinuxCapturePlan(
      fedora,
      0,
      { width: 1280, fps: 30, bitrate: 2_000_000, ceiling: 3_000_000 },
      { index: 1, screen: 1, name: "HDMI-1", w: 1920, h: 1080, x: 2560, y: 0 },
      { DISPLAY: ":0" },
    );
    expect(mjpegPlan?.format).toBe("jpeg");
    expect(mjpegPlan?.args).toContain("mjpeg");
    expect(mjpegPlan?.args).toContain(":0+2560,0");

    // Minimal ffmpeg without x11grab -> clearly reports missing x11grab.
    const noX11Grab = await probeLinuxScreen({
      env: { DISPLAY: ":0" },
      runCommand: mockRunner(new Set(["ffmpeg", "xdotool"]), {
        ffmpegDevices: " D  fbdev  Linux framebuffer\n",
        ffmpegEncoders: " V..... libx264\n",
      }),
    });
    expect(noX11Grab).toMatchObject({
      captureBackend: null,
      recording: false,
      missingCapture: ["ffmpeg (x11grab)"],
    });
    expect(noX11Grab.problem).toContain("x11grab");

    const missing = await probeLinuxScreen({
      env: { XDG_SESSION_TYPE: "x11" },
      runCommand: mockRunner(new Set()),
    });
    expect(missing).toMatchObject({
      displayServer: "x11",
      captureBackend: null,
      inputBackend: null,
      recording: false,
      control: false,
      missingCapture: ["ffmpeg"],
      missingInput: ["xdotool"],
    });
    expect(missing.problem).toContain("ffmpeg");
    expect(missing.problem).toContain("xdotool");
  });

  it("requires a live ydotoold socket before selecting ydotool as usable control", async () => {
    const noDaemon = await probeLinuxScreen({
      env: { WAYLAND_DISPLAY: "wayland-0" },
      runCommand: mockRunner(new Set(["wf-recorder", "ydotool"])),
      fileExists: () => false,
    });
    expect(noDaemon).toMatchObject({
      displayServer: "wayland",
      recording: true,
      inputBackend: null,
      control: false,
      missingInput: ["ydotoold"],
    });
    expect(noDaemon.problem).toContain("ydotoold");

    // When ydotoold socket is missing but wtype exists, falls back to wtype instead of broken ydotool.
    const fallbackWtype = await probeLinuxScreen({
      env: { WAYLAND_DISPLAY: "wayland-0" },
      runCommand: mockRunner(new Set(["wf-recorder", "ydotool", "wtype"])),
      fileExists: () => false,
    });
    expect(fallbackWtype).toMatchObject({
      inputBackend: "wtype",
      control: true,
    });
    expect(fallbackWtype.problem).toContain("ydotoold");
  });

  it("selects Wayland capture & input backends by priority with structured fallbacks", async () => {
    // 1. wf-recorder + dotool
    const wf = await probeLinuxScreen({
      env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-1" },
      runCommand: mockRunner(new Set(["wf-recorder", "ffmpeg", "dotool"])),
    });
    expect(wf).toMatchObject({
      displayServer: "wayland",
      captureBackend: "wayland-wf-recorder",
      captureFormat: "h264",
      inputBackend: "dotool",
      recording: true,
      control: true,
    });
    const wfPlan = buildLinuxCapturePlan(wf, 0, { width: 1920, fps: 30, bitrate: 3_000_000, ceiling: 4_000_000 });
    expect(wfPlan?.command).toBe("wf-recorder");
    expect(wfPlan?.pipeTo?.command).toBe("ffmpeg");

    // 2. gst-launch-1.0 pipewiresrc + vah264enc (modern VA) preferred over legacy vaapih264enc
    const modernVa = await probeLinuxScreen({
      env: { WAYLAND_DISPLAY: "wayland-0", YDOTOOL_SOCKET: "/tmp/.ydotool_socket" },
      runCommand: mockRunner(new Set(["gst-launch-1.0", "ydotool"]), {
        gstPlugins: new Set(["pipewiresrc", "vah264enc", "vaapih264enc", "x264enc"]),
      }),
      fileExists: (p) => p === "/tmp/.ydotool_socket",
    });
    expect(modernVa).toMatchObject({
      captureBackend: "wayland-gst-va",
      captureFormat: "h264",
      inputBackend: "ydotool",
      recording: true,
      control: true,
    });
    const modernVaArgs = buildWaylandGstArgs("va", { width: 1920, fps: 60, bitrate: 6_000_000, ceiling: 8_000_000 }, 0, { pipewireNode: "42" });
    expect(modernVaArgs).toContain("vah264enc");
    expect(modernVaArgs).toContain("config-interval=-1");

    // 2b. gst-launch-1.0 pipewiresrc + vaapih264enc + ydotool (legacy VA-API fallback)
    const vaapi = await probeLinuxScreen({
      env: { WAYLAND_DISPLAY: "wayland-0", YDOTOOL_SOCKET: "/tmp/.ydotool_socket" },
      runCommand: mockRunner(new Set(["gst-launch-1.0", "ydotool"]), {
        gstPlugins: new Set(["pipewiresrc", "vaapih264enc", "x264enc"]),
      }),
      fileExists: (p) => p === "/tmp/.ydotool_socket",
    });
    expect(vaapi).toMatchObject({
      captureBackend: "wayland-gst-vaapi",
      captureFormat: "h264",
      inputBackend: "ydotool",
      recording: true,
      control: true,
    });
    expect(vaapi.problem).toBeUndefined();

    // 3. gst-launch-1.0 pipewiresrc + x264enc + wtype only (keyboard-only advisory note)
    const x264 = await probeLinuxScreen({
      env: { WAYLAND_DISPLAY: "wayland-0" },
      runCommand: mockRunner(new Set(["gst-launch-1.0", "wtype"]), {
        gstPlugins: new Set(["pipewiresrc", "x264enc"]),
      }),
    });
    expect(x264).toMatchObject({
      captureBackend: "wayland-gst-x264",
      inputBackend: "wtype",
      control: true,
    });
    expect(x264.problem).toContain("wtype");

    // 4. gst-launch-1.0 pipewiresrc + ffmpeg MJPEG fallback when no gst H.264/jpegenc plugin exists
    const mjpeg = await probeLinuxScreen({
      env: { WAYLAND_DISPLAY: "wayland-0" },
      runCommand: mockRunner(new Set(["gst-launch-1.0", "ffmpeg"]), {
        gstPlugins: new Set(["pipewiresrc"]),
      }),
    });
    expect(mjpeg).toMatchObject({
      captureBackend: "wayland-ffmpeg-mjpeg",
      captureFormat: "jpeg",
      recording: true,
      control: false,
    });
    const mjpegPlan = buildLinuxCapturePlan(mjpeg, 1, { width: 1280, fps: 24, bitrate: 1_500_000, ceiling: 2_000_000 });
    expect(mjpegPlan?.command).toBe("gst-launch-1.0");
    expect(mjpegPlan?.pipeTo?.command).toBe("ffmpeg");
    expect(mjpegPlan?.format).toBe("jpeg");

    // 5. Nothing installed on Wayland -> clear diagnostics, no crash
    const empty = await probeLinuxScreen({
      env: { WAYLAND_DISPLAY: "wayland-0" },
      runCommand: mockRunner(new Set()),
    });
    expect(empty.recording).toBe(false);
    expect(empty.control).toBe(false);
    expect(empty.missingCapture).toContain("wf-recorder");
  });

  it("parses display dimensions (xrandr multi-monitor + xdpyinfo fallback) and constructs capture args cleanly", async () => {
    expect(parseXdpyinfoDimensions("  dimensions:    2560x1440 pixels (677x381 millimeters)\n")).toEqual({ w: 2560, h: 1440 });
    expect(
      parseXrandrActiveMonitors(
        [
          "Monitors: 2",
          " 0: +*DP-1 2560/597x1440/336+0+0  DP-1",
          " 1: +HDMI-1 1920/527x1080/296+2560+360  HDMI-1",
        ].join("\n"),
      ),
    ).toEqual([
      { index: 0, screen: 0, name: "DP-1", output: "DP-1", w: 2560, h: 1440, x: 0, y: 0 },
      { index: 1, screen: 1, name: "HDMI-1", output: "HDMI-1", w: 1920, h: 1080, x: 2560, y: 360 },
    ]);

    const xrandrDisplays = await listLinuxDisplays({
      env: { XDG_SESSION_TYPE: "x11" },
      runCommand: mockRunner(new Set(["xrandr"]), {
        stdout: {
          xrandr: "Monitors: 2\n 0: +*eDP-1 1920/344x1080/194+0+0  eDP-1\n 1: +DP-2 2560/597x1440/336+1920+0  DP-2\n",
        },
      }),
    });
    expect(xrandrDisplays).toHaveLength(2);
    expect(xrandrDisplays[1]).toEqual({ index: 1, screen: 1, name: "DP-2", output: "DP-2", w: 2560, h: 1440, x: 1920, y: 0 });

    expect(parseWlrRandrJson(JSON.stringify([
      { name: "DP-1", description: "Dell 4K", enabled: true, modes: [{ width: 3840, height: 2160, current: true }] },
      { name: "HDMI-1", enabled: false, modes: [] },
    ]))).toEqual([{ index: 0, screen: 0, name: "Dell 4K", output: "DP-1", w: 3840, h: 2160 }]);

    const x11Displays = await listLinuxDisplays({
      env: { XDG_SESSION_TYPE: "x11" },
      runCommand: mockRunner(new Set(["xdpyinfo"]), { stdout: { xdpyinfo: "dimensions: 1920x1080 pixels" } }),
    });
    expect(x11Displays).toEqual([{ index: 0, screen: 0, name: "屏幕", w: 1920, h: 1080 }]);

    const profile = { width: 1280, fps: 30, bitrate: 1_800_000, ceiling: 2_500_000 };
    expect(buildX11CaptureArgs(0, profile, ":99")).toContain(":99");
    const multiMonitorArgs = buildX11CaptureArgs(0, profile, ":0", { w: 2560, h: 1440, x: 1920, y: 0 });
    expect(multiMonitorArgs).toContain("-video_size");
    expect(multiMonitorArgs).toContain("2560x1440");
    expect(multiMonitorArgs).toContain(":0+1920,0");
    expect(buildX11MjpegCaptureArgs(0, profile, ":0", { w: 1920, h: 1080, x: 0, y: 0 })).toContain("mjpeg");
    expect(buildWaylandWfRecorderArgs(profile, { mode: "nut", output: "DP-1" })).toContain("nut");
    expect(buildWaylandGstArgs("x264", profile)).toContain("x264enc");
    const vaapiArgs = buildWaylandGstArgs("vaapi", profile, 0, { pipewireNode: "42" });
    expect(vaapiArgs).toContain("vaapih264enc");
    expect(vaapiArgs).toContain("aud=true");
    expect(vaapiArgs).toContain("max-bframes=0");
    expect(vaapiArgs).toContain("h264parse");
    expect(vaapiArgs).toContain("path=42");
    expect(vaapiArgs.some((arg) => arg.includes(`width=[16,${profile.width}]`))).toBe(true);
    expect(buildWaylandFfmpegMjpegArgs(profile)).toContain("mjpeg");

    // On GNOME/KDE Wayland without wlr-randr, listLinuxDisplays falls back to XWayland xrandr when DISPLAY is set.
    const waylandXrandr = await listLinuxDisplays({
      env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
      runCommand: mockRunner(new Set(["xrandr"]), {
        stdout: {
          xrandr: "Monitors: 1\n 0: +*XWAYLAND0 2560/600x1440/340+0+0  XWAYLAND0\n",
        },
      }),
    });
    expect(waylandXrandr).toEqual([
      { index: 0, screen: 0, name: "XWAYLAND0", output: "XWAYLAND0", w: 2560, h: 1440, x: 0, y: 0 },
    ]);
  });

  it("renders Linux Alt and Super modifier labels in the screen viewer HTML instead of macOS glyphs", () => {
    const linuxHtml = viewerPage("linux");
    expect(linuxHtml).toContain('data-platform="linux"');
    expect(linuxHtml).toContain('<div class="tile" data-mod="alt"><b>Alt</b><span>alt</span></div>');
    expect(linuxHtml).toContain('<div class="tile" data-mod="cmd"><b>Super</b><span>super</span></div>');
    expect(linuxHtml).toContain('<div class="key" data-mod="alt">Alt</div>');
    expect(linuxHtml).toContain('<div class="key" data-mod="cmd">Super</div>');
    expect(linuxHtml).not.toContain("<span>option</span>");
    expect(linuxHtml).not.toContain("<span>command</span>");

    const macHtml = viewerPage("darwin");
    expect(macHtml).toContain('data-platform="darwin"');
    expect(macHtml).toContain("<span>option</span>");
    expect(macHtml).toContain("<span>command</span>");
  });

  it("splits concatenated MJPEG frames across chunk boundaries", () => {
    const splitter = new JpegFrameSplitter();
    const frame1 = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
    const frame2 = Buffer.from([0xff, 0xd8, 9, 8, 7, 6, 0xff, 0xd9]);
    const combined = Buffer.concat([Buffer.from([0, 0]), frame1, frame2]);
    const frames: Buffer[] = [];
    splitter.push(combined.subarray(0, 5), (f) => frames.push(Buffer.from(f)));
    splitter.push(combined.subarray(5, 11), (f) => frames.push(Buffer.from(f)));
    splitter.push(combined.subarray(11), (f) => frames.push(Buffer.from(f)));
    expect(frames).toEqual([frame1, frame2]);
  });
});

describe("Linux pointer & keyboard input commands and control readiness", () => {
  it("maps move, down/up, click, scroll, key, and text across xdotool, ydotool, dotool, and wtype", () => {
    const size = { w: 1001, h: 501 };

    expect(buildLinuxInputCommands({ t: "move", x: 0.5, y: 0.5 }, "xdotool", size)).toEqual([
      { command: "xdotool", args: ["mousemove", "500", "250"] },
    ]);
    expect(buildLinuxInputCommands({ t: "move", x: 0.5, y: 0.5 }, "xdotool", { w: 1001, h: 501, x: 1920, y: 100 })).toEqual([
      { command: "xdotool", args: ["mousemove", "2420", "350"] },
    ]);
    expect(buildLinuxInputCommands({ t: "down", b: "left", m: ["shift"] }, "xdotool", size)).toEqual([
      { command: "xdotool", args: ["keydown", "Shift_L"] },
      { command: "xdotool", args: ["mousedown", "1"] },
    ]);
    expect(buildLinuxInputCommands({ t: "click", b: "right", n: 2 }, "xdotool", size)).toEqual([
      { command: "xdotool", args: ["click", "--repeat", "2", "--delay", "25", "3"] },
    ]);
    expect(buildLinuxInputCommands({ t: "scroll", dx: 0, dy: 3 }, "xdotool", size)).toEqual([
      { command: "xdotool", args: ["click", "--repeat", "3", "--delay", "0", "4"] },
    ]);
    expect(buildLinuxInputCommands({ t: "key", k: "c", m: ["ctrl"] }, "xdotool", size)).toEqual([
      { command: "xdotool", args: ["key", "Control_L+c"] },
    ]);

    expect(buildLinuxInputCommands({ t: "move", x: 0.5, y: 0.5 }, "ydotool", size)).toEqual([
      { command: "ydotool", args: ["mousemove", "--absolute", "-x", "500", "-y", "250"] },
    ]);
    expect(buildLinuxInputCommands({ t: "down", b: "right" }, "ydotool", size)).toEqual([
      { command: "ydotool", args: ["click", "0x41"] },
    ]);
    expect(buildLinuxInputCommands({ t: "key", k: "c", m: ["ctrl"] }, "ydotool", size)).toEqual([
      { command: "ydotool", args: ["key", "29:1", "46:1", "46:0", "29:0"] },
    ]);

    expect(buildLinuxInputCommands({ t: "move", x: 0.25, y: 0.75 }, "dotool", size)).toEqual([
      { command: "dotool", args: [], stdin: "mouseto 0.2500 0.7500\n" },
    ]);
    expect(buildLinuxInputCommands({ t: "text", s: "hi\nbye" }, "dotool", size)).toEqual([
      { command: "dotool", args: [], stdin: "type hi\nkey Return\ntype bye\n" },
    ]);

    expect(buildLinuxInputCommands({ t: "key", k: "Return", m: ["cmd"] }, "wtype", size)).toEqual([
      { command: "wtype", args: ["-M", "logo", "-k", "Return"] },
    ]);
    expect(buildLinuxInputCommands({ t: "move", x: 0.1, y: 0.2 }, "wtype", size)).toEqual([]);
  });

  it("reports control readiness and executes/coalesces input commands via LinuxInputControl", async () => {
    const states: unknown[] = [];
    const executed: Array<{ cmd: string; args: string[] }> = [];
    let releaseExec!: () => void;
    let blockNext = true;

    const control = new LinuxInputControl(
      { state: (s) => states.push(s), cursor: () => {} },
      () => {},
      {
        env: { XDG_SESSION_TYPE: "x11" },
        runCommand: async (cmd, args) => {
          if (cmd === "which") {
            if (args[0] === "xdotool" || args[0] === "xdpyinfo") return { stdout: `/usr/bin/${args[0]}`, stderr: "" };
            throw new Error("missing");
          }
          if (cmd === "xrandr") throw new Error("missing");
          if (cmd === "xdpyinfo") return { stdout: "dimensions: 1001x501 pixels", stderr: "" };
          executed.push({ cmd, args });
          if (blockNext) {
            blockNext = false;
            await new Promise<void>((resolve) => { releaseExec = resolve; });
          }
          return { stdout: "", stderr: "" };
        },
      },
    );

    await control.start(0);
    expect(states).toEqual([{ available: true, trusted: true, app: "xdotool" }]);

    // First move blocks; two subsequent moves coalesce into only the latest coordinate.
    control.send({ t: "move", x: 0.1, y: 0.1 });
    control.send({ t: "move", x: 0.2, y: 0.2 });
    control.send({ t: "move", x: 0.9, y: 0.9 });
    await vi.waitFor(() => expect(executed).toHaveLength(1));
    releaseExec();
    await vi.waitFor(() => expect(executed).toHaveLength(2));
    expect(executed[1]?.args).toEqual(["mousemove", "900", "450"]);
    control.stop();
  });
});

describe("ScreenShare.access integration on Linux", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

  afterEach(() => {
    Object.defineProperty(process, "platform", originalPlatform);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("reports recording and control booleans accurately when Linux tools are probed", async () => {
    Object.defineProperty(process, "platform", { ...originalPlatform, value: "linux" });
    vi.doMock("../src/linux-screen.js", async (original) => {
      const mod = await original<typeof import("../src/linux-screen.js")>();
      return {
        ...mod,
        probeLinuxScreen: vi.fn(async () => ({
          displayServer: "wayland" as const,
          captureBackend: "wayland-wf-recorder" as const,
          captureFormat: "h264" as const,
          inputBackend: "dotool" as const,
          recording: true,
          control: true,
          missingCapture: [],
          missingInput: [],
          captureTools: { ffmpeg: false, ffmpegX11Grab: false, ffmpegLibx264: false, wfRecorder: true, gstLaunch: false, gstPipewire: false, gstNvencH264: false, gstVaH264: false, gstVaapiH264: false, gstX264: false, gstJpeg: false, xrandr: false, xdpyinfo: false, wlrRandr: true },
          inputTools: { xdotool: false, ydotool: false, ydotoolSocket: false, dotool: true, wtype: false },
        })),
      };
    });
    const { ScreenShare } = await import("../src/screen.js");
    const access = await new ScreenShare(() => {}).access(false);
    expect(access).toEqual({
      supported: true,
      ffmpeg: true,
      recording: true,
      control: true,
      app: "dotool",
    });
  });

  it("marks headless Linux sessions as supported:false in ScreenShare.access", async () => {
    Object.defineProperty(process, "platform", { ...originalPlatform, value: "linux" });
    vi.doMock("../src/linux-screen.js", async (original) => {
      const mod = await original<typeof import("../src/linux-screen.js")>();
      return {
        ...mod,
        probeLinuxScreen: vi.fn(async () => ({
          displayServer: "headless" as const,
          captureBackend: null,
          captureFormat: null,
          inputBackend: null,
          recording: false,
          control: false,
          missingCapture: [],
          missingInput: [],
          problem: HEADLESS_LINUX_PROBLEM,
          captureTools: { ffmpeg: false, ffmpegX11Grab: false, ffmpegLibx264: false, wfRecorder: false, gstLaunch: false, gstPipewire: false, gstNvencH264: false, gstVaH264: false, gstVaapiH264: false, gstX264: false, gstJpeg: false, xrandr: false, xdpyinfo: false, wlrRandr: false },
          inputTools: { xdotool: false, ydotool: false, ydotoolSocket: false, dotool: false, wtype: false },
        })),
      };
    });
    const { ScreenShare } = await import("../src/screen.js");
    const access = await new ScreenShare(() => {}).access(false);
    expect(access).toEqual({
      supported: false,
      ffmpeg: false,
      recording: false,
      control: false,
      problem: HEADLESS_LINUX_PROBLEM,
    });
  });
});

describe("Wayland capture size", () => {
  it("keeps the display's aspect ratio under a width cap", () => {
    const args = buildWaylandGstArgs("x264", { width: 854, fps: 8, bitrate: 260_000, ceiling: 400_000 }, 0, {
      display: { index: 0, screen: 0, name: "screen", w: 1920, h: 1080 },
    });
    expect(args).toContain("video/x-raw,format=I420,width=854,height=480,pixel-aspect-ratio=1/1,framerate=8/1");
  });
});

describe("NVENC backend", () => {
  const probe = (nvencWorks: boolean) => probeLinuxScreen({
    env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" },
    runCommand: async (command: string, args: string[]) => {
      if (command === "which" && args[0] !== "gst-launch-1.0") throw new Error("not installed");
      if (command === "gst-launch-1.0" && args.includes("nvh264enc") && !nvencWorks) throw new Error("no device");
      return { stdout: "", stderr: "" };
    },
  });

  it("is preferred when a test encode succeeds", async () => {
    expect((await probe(true)).captureBackend).toBe("wayland-gst-nvenc");
  });

  it("is skipped when the card refuses to encode", async () => {
    expect((await probe(false)).captureBackend).not.toBe("wayland-gst-nvenc");
  });
});
