import { describe, expect, it } from "vitest";
import { isPidAlive, parsePid } from "../src/utils/pid.js";

describe("pid files", () => {
  it("reads a pid, and nothing else, from a pid file", () => {
    expect(parsePid(" 4821\n")).toBe(4821);
    for (const text of ["", "0", "-7", "12.5", "not a pid", "9".repeat(20)]) expect(parsePid(text)).toBeNull();
  });

  it("knows this process is alive and an impossible pid is not", () => {
    expect(isPidAlive(process.pid)).toBe(true);
    for (const pid of [0, -1, 1.5, Number.NaN]) expect(isPidAlive(pid)).toBe(false);
  });
});
