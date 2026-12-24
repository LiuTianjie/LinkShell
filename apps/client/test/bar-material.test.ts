import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "ios", Version: "18.6" } }));
const { barsNeedMaterial, headerBarMaterial, iosMajorVersion } = await import("../src/lib/bar-material");

// iOS 26 draws its own glass under the app's transparent bars; iOS 18 draws nothing there.
describe("bar material before iOS 26", () => {
  it("is needed on iOS 16–25 only", () => {
    expect(barsNeedMaterial("ios", "18.6")).toBe(true);
    expect(barsNeedMaterial("ios", "16.4")).toBe(true);
    expect(barsNeedMaterial("ios", "26.0")).toBe(false);
    expect(barsNeedMaterial("ios", "27.1")).toBe(false);
    expect(barsNeedMaterial("android", 35)).toBe(false);
    expect(barsNeedMaterial("ios", "")).toBe(false);
    expect(iosMajorVersion("ios", "18.6")).toBe(18);
  });

  it("gives a transparent header the system material on this runtime", () => {
    expect(headerBarMaterial()).toEqual({ headerBlurEffect: "systemChromeMaterial" });
  });
});
