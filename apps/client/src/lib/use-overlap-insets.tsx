import { useCallback, useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";

/**
 * The side insets that actually reach into a sheet. The window's safe area describes the window's
 * edges (on the iPhone Duo, 84 pt of system toolbar on the right); a form sheet centred in the
 * window touches neither edge, and padding it by the window's insets left an empty band inside
 * it. Render `probe` as a full-width child: it reports where the sheet sits, and the insets
 * shrink to the overlap. Until it has, the window's insets stand, so nothing is ever drawn under
 * the toolbar first.
 */
export function useOverlapInsets() {
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const ref = useRef<View>(null);
  const [frame, setFrame] = useState<{ x: number; width: number } | null>(null);
  const measure = useCallback(() => {
    ref.current?.measureInWindow((x, _y, width) => {
      if (width <= 0) return;
      setFrame((previous) => (previous && Math.abs(previous.x - x) < 0.5 && Math.abs(previous.width - width) < 0.5 ? previous : { x, width }));
    });
  }, []);
  const left = frame ? Math.min(insets.left, Math.max(0, insets.left - frame.x)) : insets.left;
  const right = frame ? Math.min(insets.right, Math.max(0, frame.x + frame.width - (windowWidth - insets.right))) : insets.right;
  const probe = <View ref={ref} onLayout={measure} collapsable={false} pointerEvents="none" style={{ height: 0, alignSelf: "stretch" }} />;
  return { left, right, probe };
}
