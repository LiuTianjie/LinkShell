import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { encodeImage } from "../src/image-worker.js";

describe("image worker", () => {
  it("encodes previews off the main thread, stepping down until the frame fits", async () => {
    const input = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: { r: 30, g: 120, b: 200 } } }).png().toBuffer();
    let ticks = 0;
    const ticker = setInterval(() => { ticks++; }, 5);
    try {
      const result = await encodeImage({
        op: "preview",
        input,
        maxBytes: 200_000,
        widths: [{ width: 960, quality: 80 }, { width: 320, quality: 35 }],
      });
      expect(result.width).toBe(960);
      expect(result.data.subarray(8, 12).toString("ascii")).toBe("WEBP");
      // The main thread kept running timers while the worker loaded sharp and encoded.
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(ticker);
    }
  }, 60_000);

  it("rejects bad input without taking the worker down", async () => {
    await expect(encodeImage({ op: "artwork", input: Buffer.from("not an image") })).rejects.toThrow();
    const input = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#fff" } }).png().toBuffer();
    const ok = await encodeImage({ op: "preview", input, maxBytes: 100_000, widths: [{ width: 64, quality: 50 }] });
    expect(ok.data.length).toBeGreaterThan(0);
  }, 60_000);

  it("times out a job without blocking the caller", async () => {
    const input = await sharp({ create: { width: 4000, height: 4000, channels: 3, background: "#000" } }).png().toBuffer();
    await expect(encodeImage({ op: "preview", input, maxBytes: 1, widths: [{ width: 3000, quality: 100 }] }, 1)).rejects.toThrow(/timed out/);
    // A fresh worker serves the next job.
    const small = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#f00" } }).png().toBuffer();
    expect((await encodeImage({ op: "preview", input: small, maxBytes: 100_000, widths: [{ width: 32, quality: 50 }] })).data.length).toBeGreaterThan(0);
  }, 60_000);

  it("never keeps a process alive once its jobs are done", () => {
    const tsx = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));
    const mod = new URL("../src/image-worker.ts", import.meta.url).href;
    const script = `
      const { encodeImage } = await import(${JSON.stringify(mod)});
      const sharp = (await import("sharp")).default;
      const input = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#fff" } }).png().toBuffer();
      await encodeImage({ op: "artwork", input });
    `;
    const started = Date.now();
    const run = spawnSync(process.execPath, ["--import", tsx, "--input-type=module", "-e", script], { cwd: fileURLToPath(new URL("..", import.meta.url)), timeout: 20_000 });
    expect(run.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);
});
