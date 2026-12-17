import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getScreenMicLevel, setScreenMicLevel } from "../src/lib/screen-mic-level";

describe("screen mic level leaf store", () => {
  afterEach(() => {
    setScreenMicLevel(0);
  });

  it("clamps invalid or out-of-range mic levels to [0, 1]", () => {
    setScreenMicLevel(0.45);
    expect(getScreenMicLevel()).toBe(0.45);

    setScreenMicLevel(2.5);
    expect(getScreenMicLevel()).toBe(1);

    setScreenMicLevel(-0.3);
    expect(getScreenMicLevel()).toBe(0);

    setScreenMicLevel(Number.NaN);
    expect(getScreenMicLevel()).toBe(0);

    setScreenMicLevel(Number.POSITIVE_INFINITY);
    expect(getScreenMicLevel()).toBe(0);
  });

  it("keeps micLevel isolated from ScreenSessionContext and ScreenSessionProvider state", () => {
    const sessionSource = readFileSync(resolve(process.cwd(), "src/lib/screen-session.tsx"), "utf8");
    const dockSource = readFileSync(resolve(process.cwd(), "src/components/screen-mic-dock.tsx"), "utf8");

    expect(sessionSource).not.toContain("useState(0); // micLevel");
    expect(sessionSource).not.toContain("const [micLevel, setMicLevel]");
    expect(sessionSource).not.toContain("micLevel: number");
    expect(sessionSource).toContain("setScreenMicLevel(");
    expect(sessionSource).toContain("sameMicStatus(");
    expect(dockSource).toContain("useScreenMicLevel()");
  });
});
