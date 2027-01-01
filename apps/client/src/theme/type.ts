import { Platform, type TextStyle } from "react-native";

// Fixed point sizes shared by the app's text styles.
export const type = {
  /** Large standalone titles. Main tabs use title1. */
  largeTitle: { fontSize: 34, lineHeight: 41, fontWeight: "700" },
  title1: { fontSize: 28, lineHeight: 34, fontWeight: "700" },
  title: { fontSize: 22, lineHeight: 28, fontWeight: "700" },
  title3: { fontSize: 20, lineHeight: 25, fontWeight: "600" },
  headline: { fontSize: 17, lineHeight: 22, fontWeight: "600" },
  body: { fontSize: 17, lineHeight: 22 },
  chat: { fontSize: 16, lineHeight: 23 },
  callout: { fontSize: 16, lineHeight: 21 },
  subhead: { fontSize: 15, lineHeight: 20 },
  footnote: { fontSize: 13, lineHeight: 18 },
  caption: { fontSize: 12, lineHeight: 16 },
  caption2: { fontSize: 11, lineHeight: 13 },
} satisfies Record<string, TextStyle>;

export const mono = Platform.select({ ios: "Menlo", android: "monospace", default: "ui-monospace, Menlo, monospace" });

/**
 * The only corner radii (continuous corners): chip for badges, tags and inline
 * code; control for inputs, segmented controls and small tiles; card for list
 * groups and cards; panel for split panes and large overlays. Buttons are
 * capsules (half their height), dots and avatars circles.
 */
export const radius = { chip: 8, control: 12, card: 16, panel: 24 } as const;

// Full-width mobile lists use the same reading edge and icon column.
// Split panes have their own compact layout.
export const listLayout = { inset: 20, icon: 22, gap: 12, sectionGap: 24 } as const;
export const groupTitle = { ...type.subhead, fontWeight: "600" } as const;
