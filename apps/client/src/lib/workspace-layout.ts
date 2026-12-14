import type { DivisionRegion } from "../../modules/link-layout";

/** Keep controls in one usable region when the device is partially folded. */
export function workspaceLayout(width: number, fontScale = 1, divisions: DivisionRegion[] = [], height = 0) {
  const fold = divisions.find((region) => region.active);
  if (fold) {
    const vertical = fold.height > fold.width;
    const before = vertical ? fold.x : fold.y;
    const gap = vertical ? fold.width : fold.height;
    const after = (vertical ? width : height) - before - gap;
    const minimum = vertical ? Math.max(280, 240 * fontScale) : 190;
    if (before >= minimum && after >= minimum) {
      return { split: true, folded: true, gap, paneWidth: vertical ? before : width, axis: vertical ? "row" as const : "column" as const, before, after };
    }
  }
  const gap = 24;
  const minimum = Math.max(340, 300 * fontScale);
  const split = width >= minimum * 2 + gap;
  const paneWidth = split ? (width - gap) / 2 : width;
  return { split, folded: false, gap: split ? gap : 0, paneWidth, axis: "row" as const, before: paneWidth, after: paneWidth };
}

export interface HomeSplitMetrics {
  /** Large flat landscape displays (e.g. iPad 11"/13") keep sidebar, chat, and tools visible together. */
  threePane: boolean;
  showSidebar: boolean;
  sidebarWidth: number;
  toolWidth: number;
}

/**
 * Computes responsive pane widths for Home's split workspace across phones, iPhone Duo (flat & folded),
 * and iPads (11", 13", Stage Manager) while strictly preserving physical hinge boundaries when folded.
 */
export function homeSplitMetrics(params: {
  width: number;
  fontScale: number;
  split: boolean;
  folded: boolean;
  axis: "row" | "column";
  before: number;
  after: number;
  sidebarCollapsed: boolean;
  showTools: boolean;
  showDetail: boolean;
  hasSelection: boolean;
  laptopListOpen: boolean;
}): HomeSplitMetrics {
  const { width, fontScale, split, folded, axis, before, after, sidebarCollapsed, showTools, showDetail, hasSelection, laptopListOpen } = params;
  const laptop = folded && axis === "column";
  const threePane = !folded && split && axis === "row" && width >= 1120 * Math.max(1, fontScale);
  const showSidebar = laptop
    ? (!hasSelection || laptopListOpen) && !showTools
    : split
      ? !sidebarCollapsed && (threePane || !showTools)
      : !showDetail && !showTools;

  if (folded) {
    return {
      threePane: false,
      showSidebar,
      sidebarWidth: before,
      toolWidth: Math.max(0, split && axis === "row" ? after - 12 : width),
    };
  }
  if (!split) {
    return {
      threePane: false,
      showSidebar,
      sidebarWidth: width,
      toolWidth: width,
    };
  }
  const sidebarWidth = threePane
    ? showTools
      ? Math.min(300, Math.max(268, Math.round(width * 0.23)))
      : Math.min(340, Math.max(290, Math.round(width * 0.27)))
    : Math.min(340, Math.max(280, Math.round(width * 0.35)));
  const toolWidth = threePane
    ? Math.min(420, Math.max(350, Math.round(width * 0.31)))
    : Math.min(440, Math.max(340, Math.round(width * 0.44)));
  return { threePane, showSidebar, sidebarWidth, toolWidth };
}
