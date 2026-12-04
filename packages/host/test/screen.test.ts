import { spawn } from "node:child_process";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { closeInputApp, shippedApp } from "../src/input.js";
import { AccessUnitSplitter, ScreenShare, captureArgs, endCapture, resolvedCandidate, videoMatch, videoWidth, videoMaxFps } from "../src/screen.js";
import { answerClipboard } from "../src/screen.js";

const nal = (type: number, ...body: number[]) => [0, 0, 0, 1, type, ...body];
const aud = () => nal(9, 0xf0);

describe("ending a capture", () => {
  it("insists when the process sits through being asked (ffmpeg holding a screen does)", async () => {
    const stubborn = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('up')"], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => stubborn.stdout!.once("data", resolve));
    const exited = new Promise<NodeJS.Signals | null>((resolve) => stubborn.once("exit", (_code, signal) => resolve(signal)));
    endCapture(stubborn);
    // Windows terminates immediately; it cannot install a POSIX SIGTERM handler.
    expect(await exited).toBe(process.platform === "win32" ? "SIGTERM" : "SIGKILL");
    // Ending it again, or one that left by itself, is nothing.
    endCapture(stubborn);
    const polite = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const gone = new Promise<NodeJS.Signals | null>((resolve) => polite.once("exit", (_code, signal) => resolve(signal)));
    endCapture(polite);
    expect(await gone).toBe("SIGTERM");
  });
});

describe("what ffmpeg captures (Linux)", () => {
  it("is capped at its level's frame rate, and lighter the further down the ladder", () => {
    const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
    const best = captureArgs();
    const relayed = captureArgs(2);
    const lightest = captureArgs(99);
    expect(value(best, "-vf")).toMatch(/^fps=20,scale='min\(1600,iw\)'/);
    expect(value(relayed, "-vf")).toMatch(/^fps=12,scale='min\(1280,iw\)'/);
    expect(value(lightest, "-vf")).toMatch(/^fps=8,scale='min\(854,iw\)'/);
    expect([value(best, "-b:v"), value(relayed, "-b:v"), value(lightest, "-b:v")]).toEqual(["3000k", "900k", "260k"]);
    // A keyframe every second, so a viewer that fell behind is back on the live picture within one.
    expect([value(best, "-g"), value(relayed, "-g")]).toEqual(["20", "12"]);
  });
});

describe("AccessUnitSplitter", () => {
  it("splits an Annex-B stream into whole frames at delimiters, across chunk boundaries", () => {
    const stream = Buffer.from([
      ...aud(), ...nal(0x67, 0x42, 0xe0, 0x1f), ...nal(0x68, 0xce), ...nal(0x65, 1, 2, 3), // key frame: SPS, PPS, IDR
      ...aud(), ...nal(0x41, 4, 5), // delta
      ...aud(), ...nal(0x41, 6),
      ...aud(), // the next frame's start: the one before it is complete
    ]);
    const frames: { key: boolean; length: number }[] = [];
    const splitter = new AccessUnitSplitter();
    // Fed in awkward pieces, as a pipe delivers it.
    for (let i = 0; i < stream.length; i += 7) splitter.push(stream.subarray(i, i + 7), (unit, key) => frames.push({ key, length: unit.length }));
    expect(frames.map((frame) => frame.key)).toEqual([true, false, false]);
    expect(frames[0]!.length).toBe(aud().length + 8 + 6 + 8);
  });
});

// On a Mac the displays are LinkShell.app's to list: skipped where it hasn't been built.
describe.skipIf(!shippedApp())("screen viewer server", () => {
  let screen: ScreenShare | undefined;
  afterEach(() => screen?.stop());
  afterAll(() => closeInputApp());

  it("serves the viewer only with a recent token", async () => {
    screen = new ScreenShare(() => {});
    const first = await screen.start();
    expect(first.displays.length).toBeGreaterThan(0);
    const base = `http://127.0.0.1:${first.port}/`;
    expect((await fetch(base)).status).toBe(403);
    expect((await fetch(`${base}?token=wrong`)).status).toBe(403);
    const page = await fetch(`${base}?token=${first.token}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("VideoDecoder");
    // Another device starting meanwhile doesn't lock this one out; enough later starts do.
    const second = await screen.start();
    expect(second.port).toBe(first.port);
    expect((await fetch(`${base}?token=${first.token}`)).status).toBe(200);
    for (let i = 0; i < 4; i += 1) await screen.start();
    expect((await fetch(`${base}?token=${first.token}`)).status).toBe(403);
  });

  it("gives starts at the same time the same bound port", async () => {
    screen = new ScreenShare(() => {});
    const [a, b, c] = await Promise.all([screen.start(), screen.start(), screen.start()]);
    expect(a.port).toBeGreaterThan(0);
    expect(new Set([a.port, b.port, c.port]).size).toBe(1);
  });
});

describe("the width a viewer asks the video track for", () => {
  it("is a number of pixels, or the display's own, held to 4K", () => {
    expect(videoWidth("2560")).toBe(2560);
    expect(videoWidth("1280")).toBe(1280);
    expect(videoWidth("native")).toBe(3840);
    expect(videoWidth("99999")).toBe(3840);
  });

  it("is the app's own choice when it says nothing that makes sense", () => {
    for (const asked of [null, "", "auto", "12", "1920.5", "-1"]) expect(videoWidth(asked)).toBeUndefined();
  });
});

describe("the screen a viewer wants the desktop matched to", () => {
  it("is its size in points and its pixels to a point", () => {
    expect(videoMatch("1280x853@1.5")).toEqual({ w: 1280, h: 853, scale: 1.5 });
    expect(videoMatch("1512x982@2")).toEqual({ w: 1512, h: 982, scale: 2 });
  });

  it("is nothing when the viewer does not say, or says what no screen is", () => {
    for (const asked of [null, "", "1", "1280x853", "320x200@1", "1280x853@9", "99999x853@1", "1280x853@1.5;rm"]) expect(videoMatch(asked)).toBeUndefined();
  });
});

describe("receiver frame-rate capabilities", () => {
  it("only admits supported ceilings and leaves older viewers unchanged", () => {
    expect(videoMaxFps("120")).toBe(120);
    expect(videoMaxFps("60")).toBe(60);
    expect(videoMaxFps("30")).toBe(30);
    for (const value of [null, "", "0", "240", "120.0", "NaN", "-1"]) expect(videoMaxFps(value)).toBeUndefined();
  });
});

describe("a browser's mDNS host candidates", () => {
  const hidden = "candidate:1 1 udp 2122260223 9b36eaa1-2f4f-4e7a-9f31-6a0d2d7c1f55.local 51820 typ host generation 0";

  it("reach the app as the address they stand for", async () => {
    expect(await resolvedCandidate(hidden, async () => "192.168.100.120")).toBe(
      "candidate:1 1 udp 2122260223 192.168.100.120 51820 typ host generation 0",
    );
  });

  it("are passed on unchanged when the name does not resolve", async () => {
    expect(
      await resolvedCandidate(hidden, () => Promise.reject(new Error("ENOTFOUND"))),
    ).toBe(hidden);
  });

  it("leave a candidate that already carries an address alone", async () => {
    const plain = "candidate:2 1 udp 1686052607 203.0.113.7 51821 typ srflx raddr 0.0.0.0 rport 0";
    const never = () => Promise.reject(new Error("should not be asked"));
    expect(await resolvedCandidate(plain, never)).toBe(plain);
    expect(await resolvedCandidate("", never)).toBe("");
  });
});

describe("the viewer page's clipboard buttons", () => {
  it("puts the viewer's text on the computer and gives the computer's back", async () => {
    let held = "on the computer";
    const clipboard = { read: async () => ({ text: held }), write: async (text: string) => { held = text; return { ok: true }; } };
    expect(await answerClipboard({ t: "clipboard.read" }, clipboard)).toEqual({ clipboard: { text: "on the computer" } });
    expect(await answerClipboard({ t: "clipboard.write", text: "from the phone" }, clipboard)).toEqual({ clipboardResult: { ok: true } });
    expect(held).toBe("from the phone");
  });

  it("refuses nothing, too much, and says why a write failed", async () => {
    const written: string[] = [];
    const clipboard = { read: async () => ({ text: "x".repeat(300_000) }), write: async (text: string) => { written.push(text); throw new Error("电脑未安装剪贴板工具"); } };
    expect(await answerClipboard({ t: "clipboard.write" }, clipboard)).toMatchObject({ clipboardResult: { ok: false } });
    expect(await answerClipboard({ t: "clipboard.write", text: "x".repeat(100_001) }, clipboard)).toMatchObject({ clipboardResult: { ok: false } });
    expect(written).toEqual([]);
    expect(await answerClipboard({ t: "clipboard.write", text: "ok" }, clipboard)).toEqual({ clipboardResult: { ok: false, message: "电脑未安装剪贴板工具" } });
    const read = await answerClipboard({ t: "clipboard.read" }, clipboard) as { clipboard: { text: string } };
    expect(read.clipboard.text.length).toBe(100_000);
  });
});

describe("structured rtc.off fallback reason and WS isolation (S2)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("emits structured rtc.off reason='rtc_unsupported_fallback' when WebRTC video is disabled", async () => {
    vi.stubEnv("LINKSHELL_SCREEN_VIDEO", "off");
    const screen = new ScreenShare(() => {});
    const internals = screen as unknown as {
      displays: { index: number; screen: number; name: string; w: number; h: number }[];
      tokens: string[];
      listen: () => Promise<number>;
      take: () => Promise<undefined>;
    };
    internals.displays = [{ index: 0, screen: 0, name: "Stub", w: 1280, h: 720 }];
    internals.tokens = ["test-token"];
    internals.take = async () => undefined;
    try {
      const port = await internals.listen();
      const ws = new WebSocket(`ws://127.0.0.1:${port}/stream?token=test-token&display=0&video=1`);
      const messages: Record<string, unknown>[] = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for rtc.off")), 3000);
        ws.on("message", (data, isBinary) => {
          if (isBinary) return;
          const parsed = JSON.parse(String(data)) as Record<string, unknown>;
          messages.push(parsed);
          if ((parsed.rtc as { t?: string } | undefined)?.t === "off") {
            clearTimeout(timer);
            resolve();
          }
        });
        ws.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      expect(messages).toContainEqual({ rtc: { t: "off", reason: "rtc_unsupported_fallback" } });
      ws.close();
    } finally {
      screen.stop();
    }
  });
});
