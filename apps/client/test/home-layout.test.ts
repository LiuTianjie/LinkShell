import { describe, expect, it, vi } from "vitest";
import { homeNavigationLayout, homeUsesInlineControls, usesCustomLiveToolbarItem } from "../src/lib/home-layout";
import { homeSplitMetrics, workspaceLayout } from "../src/lib/workspace-layout";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));
vi.mock("@/components/adaptive-page", () => ({ usePageInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));
vi.mock("@/components/floating-tabs", () => ({ IOS_TAB_BAR_HEIGHT: 49, useFloatingTabInset: () => 0 }));
vi.mock("@/components/pad/pad-rail-tabs", () => ({ useHasPadTabs: () => false, usePadRail: () => false }));

const { resolveNavChrome } = await import("../src/lib/use-nav-chrome");

describe("Home native header geometry", () => {
  it("keeps list controls inline until a detail or native side toolbar needs the header", () => {
    const phone = { top: 62, left: 0, right: 0, bottom: 34 };
    expect(homeUsesInlineControls(phone, false)).toBe(true);
    expect(homeUsesInlineControls(phone, true)).toBe(false);
    expect(homeUsesInlineControls({ ...phone, top: 0, left: 62, right: 62 }, false)).toBe(true);
    expect(homeUsesInlineControls({ ...phone, right: 84 }, false)).toBe(false);
    expect(homeUsesInlineControls({ ...phone, left: 84 }, false)).toBe(false);
  });
  it("clears the status bar rather than reserving a hidden root toolbar", () => {
    const phone = { top: 62, left: 0, right: 0, bottom: 83 };
    expect(homeNavigationLayout(phone, phone, 106, false)).toEqual({ headerTransparent: true, contentTop: 62 });
  });
  it("does not toggle the header while half-folded portrait metrics catch up", () => {
    const system = { top: 82, left: 0, right: 0, bottom: 83 };
    const frames = [
      { height: 869, divisions: [{ x: 0, y: 372.5, width: 669, height: 40, active: true }], top: 0 },
      { height: 951, divisions: [], top: 82 },
      { height: 869, divisions: [], top: 0 },
      { height: 951, divisions: [{ x: 0, y: 454.5, width: 669, height: 40, active: true }], top: 0 },
    ];
    expect(frames.map((frame) => workspaceLayout(669, 1, frame.divisions, frame.height).split)).toEqual([true, false, false, true]);
    for (const frame of frames) {
      expect(homeNavigationLayout({ ...system, top: frame.top }, system, 82)).toEqual({ headerTransparent: true, contentTop: 82 });
    }
  });

  it("does not turn a side toolbar height into a large top gap", () => {
    const page = { top: 0, left: 0, right: 0, bottom: 34 };
    expect(homeNavigationLayout(page, { ...page, right: 84 }, 669).contentTop).toBe(0);
    expect(homeNavigationLayout(page, { ...page, left: 84 }, 669).contentTop).toBe(0);
  });

  it("still clears a horizontal header on conventional landscape phones", () => {
    const page = { top: 0, left: 0, right: 0, bottom: 21 };
    expect(homeNavigationLayout(page, { ...page, left: 59, right: 59 }, 44).contentTop).toBe(44);
  });

  it("keeps live subagent actions inside Duo's vertical side toolbar instead of forcing a custom top bar", () => {
    const portrait = { top: 62, left: 0, right: 0, bottom: 34 };
    const landscapePhone = { top: 0, left: 59, right: 59, bottom: 21 };
    const duoRight = { top: 0, left: 0, right: 84, bottom: 0 };
    const duoLeft = { top: 0, left: 84, right: 0, bottom: 0 };

    expect(usesCustomLiveToolbarItem("ios", portrait, true)).toBe(true);
    expect(usesCustomLiveToolbarItem("ios", portrait, false)).toBe(true);
    expect(usesCustomLiveToolbarItem("ios", portrait, undefined)).toBe(false);
    expect(usesCustomLiveToolbarItem("ios", landscapePhone, true)).toBe(true);
    expect(usesCustomLiveToolbarItem("ios", duoRight, true)).toBe(false);
    expect(usesCustomLiveToolbarItem("ios", duoRight, false)).toBe(false);
    expect(usesCustomLiveToolbarItem("ios", duoLeft, true)).toBe(false);
    expect(usesCustomLiveToolbarItem("android", portrait, true)).toBe(false);
  });
});

describe("resolveNavChrome cross-device bottom & top insets", () => {
  it("reserves 49pt native tab bar + safe area on regular iPhones (SE, Face ID, landscape)", () => {
    const se = resolveNavChrome({
      platformOS: "ios",
      insets: { top: 20, right: 0, bottom: 0, left: 0 },
      systemInsets: { top: 20, right: 0, bottom: 0, left: 0 },
      floatingTabInset: 0,
      padRail: false,
      padTabs: false,
    });
    expect(se).toMatchObject({ inlineControls: true, bottomInset: 49, inlineTopPadding: 28 });

    const faceId = resolveNavChrome({
      platformOS: "ios",
      insets: { top: 59, right: 0, bottom: 34, left: 0 },
      systemInsets: { top: 59, right: 0, bottom: 34, left: 0 },
      floatingTabInset: 0,
      padRail: false,
      padTabs: false,
    });
    expect(faceId).toMatchObject({ inlineControls: true, bottomInset: 83, inlineTopPadding: 67 });

    const landscape = resolveNavChrome({
      platformOS: "ios",
      insets: { top: 0, right: 0, bottom: 21, left: 0 },
      systemInsets: { top: 0, right: 59, bottom: 21, left: 59 },
      floatingTabInset: 0,
      padRail: false,
      padTabs: false,
    });
    expect(landscape).toMatchObject({ inlineControls: true, bottomInset: 70 });
  });

  it("omits 49pt bottom tab bar on iPhone Duo with a vertical side toolbar", () => {
    const duoRight = resolveNavChrome({
      platformOS: "ios",
      insets: { top: 0, right: 0, bottom: 21, left: 0 },
      systemInsets: { top: 0, right: 84, bottom: 21, left: 0 },
      floatingTabInset: 0,
      padRail: false,
      padTabs: false,
    });
    expect(duoRight).toMatchObject({ inlineControls: false, bottomInset: 21 });

    const duoLeft = resolveNavChrome({
      platformOS: "ios",
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      systemInsets: { top: 0, right: 0, bottom: 0, left: 84 },
      floatingTabInset: 0,
      padRail: false,
      padTabs: false,
    });
    expect(duoLeft).toMatchObject({ inlineControls: false, bottomInset: 0 });
  });

  it("reserves home-indicator bottom inset in iPad rail mode and 0 in narrow in-flow bottom-bar mode", () => {
    const padFull = resolveNavChrome({
      platformOS: "ios",
      insets: { top: 24, right: 0, bottom: 20, left: 0 },
      systemInsets: { top: 24, right: 0, bottom: 20, left: 0 },
      floatingTabInset: 0,
      padRail: true,
      padTabs: true,
    });
    expect(padFull).toMatchObject({ padRail: true, padTabs: true, inlineControls: true, bottomInset: 20, inlineTopPadding: 30 });

    const padNarrow = resolveNavChrome({
      platformOS: "ios",
      insets: { top: 24, right: 0, bottom: 20, left: 0 },
      systemInsets: { top: 24, right: 0, bottom: 20, left: 0 },
      floatingTabInset: 0,
      padRail: false,
      padTabs: true,
    });
    expect(padNarrow).toMatchObject({ padRail: false, padTabs: true, inlineControls: true, bottomInset: 0, inlineTopPadding: 32 });
  });

  it("passes through floatingTabInset on Android (visible and hidden)", () => {
    const visible = resolveNavChrome({
      platformOS: "android",
      insets: { top: 32, right: 0, bottom: 24, left: 0 },
      systemInsets: { top: 32, right: 0, bottom: 24, left: 0 },
      floatingTabInset: 106,
      padRail: false,
      padTabs: false,
    });
    expect(visible).toMatchObject({ inlineControls: true, bottomInset: 106, inlineTopPadding: 40 });

    const hidden = resolveNavChrome({
      platformOS: "android",
      insets: { top: 32, right: 0, bottom: 24, left: 0 },
      systemInsets: { top: 32, right: 0, bottom: 24, left: 0 },
      floatingTabInset: 0,
      padRail: false,
      padTabs: false,
    });
    expect(hidden).toMatchObject({ inlineControls: true, bottomInset: 0 });
  });
});

describe("iPad threePane preservation and mini 6 rotation layout", () => {
  it("keeps sidebar + chat + tools all visible in threePane mode on 11\" and 13\" iPad landscape", () => {
    for (const contentWidth of [1138, 1310]) {
      const layout = workspaceLayout(contentWidth, 1, [], 834);
      expect(layout.split).toBe(true);
      const metrics = homeSplitMetrics({
        width: contentWidth,
        fontScale: 1,
        split: layout.split,
        folded: layout.folded,
        axis: layout.axis,
        before: layout.before,
        after: layout.after,
        sidebarCollapsed: false,
        showTools: true,
        showDetail: true,
        hasSelection: true,
        laptopListOpen: false,
      });
      expect(metrics.threePane).toBe(true);
      expect(metrics.showSidebar).toBe(true);
      expect(contentWidth - metrics.sidebarWidth - metrics.toolWidth).toBeGreaterThan(400);
    }
  });

  it("drops out of split on iPad mini 6 portrait (688pt) so embedded tools close cleanly without hiding chat", () => {
    const landscape = workspaceLayout(1077, 1, [], 744);
    expect(landscape.split).toBe(true);

    const portrait = workspaceLayout(688, 1, [], 1133);
    expect(portrait.split).toBe(false);
    const metrics = homeSplitMetrics({
      width: 688,
      fontScale: 1,
      split: portrait.split,
      folded: portrait.folded,
      axis: portrait.axis,
      before: portrait.before,
      after: portrait.after,
      sidebarCollapsed: false,
      showTools: false,
      showDetail: true,
      hasSelection: true,
      laptopListOpen: false,
    });
    expect(metrics.threePane).toBe(false);
    expect(metrics.showSidebar).toBe(false);
  });

  it("collapses sidebar cleanly on unfolded iPhone Duo landscape (~867pt) when right tool pane opens", () => {
    const contentWidth = 867;
    const layout = workspaceLayout(contentWidth, 1, [], 669);
    expect(layout.split).toBe(true);
    expect(layout.folded).toBe(false);
    expect(layout.axis).toBe("row");

    const metrics = homeSplitMetrics({
      width: contentWidth,
      fontScale: 1,
      split: layout.split,
      folded: layout.folded,
      axis: layout.axis,
      before: layout.before,
      after: layout.after,
      sidebarCollapsed: false,
      showTools: true,
      showDetail: true,
      hasSelection: true,
      laptopListOpen: false,
    });
    expect(metrics.threePane).toBe(false);
    expect(metrics.showSidebar).toBe(false);
    expect(metrics.toolWidth).toBeGreaterThanOrEqual(340);
    expect(contentWidth - 12 - 12 - 12 - metrics.toolWidth).toBeGreaterThanOrEqual(300);
  });
});
