import { useState, type ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { ContentWidth } from "@/lib/content-width";

export interface PaneFrame { left: number; top: number; width: number; height: number }

/**
 * Keeps workspace panes mounted for drafts, scroll positions, and previews while
 * applying exact frame geometry directly via a plain View. Avoiding animated
 * layout props (`left`/`width`/`height`) eliminates Reanimated/Fabric ShadowTree
 * commit contention, stuck mid-flight frames, and toggle/rotation jank.
 */
export function MountedMotionPane({
  children, frame, visible, style, fixedWidth,
}: {
  children: ReactNode;
  frame: PaneFrame;
  visible: boolean;
  action?: number | string;
  geometry?: string;
  style?: StyleProp<ViewStyle>;
  fixedWidth?: number;
}) {
  const { left, top, width, height } = frame;
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);

  // iOS glass cannot recover after an ancestor fades to zero. Keep panes mounted
  // for their drafts and previews, but hide their native view without fading it.
  return (
    <View
      pointerEvents={visible ? "auto" : "none"}
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? "auto" : "no-hide-descendants"}
      onLayout={
        fixedWidth === undefined
          ? (event) => {
              const next = Math.round(event.nativeEvent.layout.width);
              if (next > 0) setMeasuredWidth((prev) => (prev === next ? prev : next));
            }
          : undefined
      }
      style={[
        {
          position: "absolute",
          overflow: "hidden",
          minWidth: 0,
          left,
          top,
          width: Math.max(0, width),
          height: Math.max(0, height),
          display: visible ? "flex" : "none",
        },
        style,
      ]}
    >
      <View style={{ width: fixedWidth ?? "100%", height: "100%" }}>
        <ContentWidth value={fixedWidth ?? measuredWidth}>{children}</ContentWidth>
      </View>
    </View>
  );
}
