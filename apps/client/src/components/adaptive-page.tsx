import { Children, createContext, use, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { useColorScheme, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ContentWidth, useContentWidth } from "@/lib/content-width";
import { colors } from "@/theme/colors";
import { LayoutProbe } from "../../modules/link-layout";
import { useLayoutGeometry } from "@/lib/use-layout-geometry";
import { safeContentInsets, type ContentInsets } from "@/lib/adaptive-insets";

const PageGeometry = createContext<Pick<ReturnType<typeof useLayoutGeometry>, "frame" | "metrics" | "pending"> | null>(null);
export function usePageGeometry() {
  const geometry = use(PageGeometry);
  if (!geometry) throw new Error("Workspace requires AdaptivePage");
  return geometry;
}

const PageInsets = createContext<ContentInsets | null>(null);
export function usePageInsets() {
  const local = use(PageInsets);
  const fallback = useSafeAreaInsets();
  return local ?? fallback;
}

/** A pane placed below the native bar must not reserve its top inset again. */
export function ConsumedTopInset({ height, children }: { height: number; children: ReactNode }) {
  const insets = usePageInsets();
  const value = useMemo(() => ({ ...insets, top: Math.max(0, insets.top - height) }), [insets, height]);
  return <PageInsets value={value}>{children}</PageInsets>;
}

type Options = { maxWidth?: number; surface?: "plain" | "background" | "sheet" | "code" };

/** Native bars can move to either side; every page keeps its own readable width. */
export function AdaptivePage({ children, maxWidth, surface = "background" }: Options & { children: ReactNode }) {
  // On Android `colors.*` getters read the current scheme at render time; subscribe here so live theme switches repaint.
  useColorScheme();
  const fallback = useSafeAreaInsets();
  const geometry = useLayoutGeometry();
  const insets = safeContentInsets(geometry.metrics, fallback);
  const { frame, metrics, pending } = geometry;
  const width = Math.max(0, Math.min(maxWidth ?? Infinity, frame.width - insets.left - insets.right));
  const offset = (frame.width - insets.left - insets.right - width) / 2 + insets.left;
  const pageInsets = useMemo(() => ({ top: insets.top, bottom: insets.bottom, left: 0, right: 0 }), [insets.top, insets.bottom]);
  // Both workspaces fill this page. Translate the hinge from probe coordinates
  // once, in the same commit as safe-area padding and the pane width.
  const pageGeometry = useMemo(() => ({
    frame: { ...frame, width }, pending,
    metrics: metrics && { ...metrics, width, insets: pageInsets,
      divisions: metrics.divisions.map((region) => ({ ...region, x: region.x - offset })),
      occlusions: metrics.occlusions.map((region) => ({ ...region, x: region.x - offset })),
    },
  }), [frame, metrics, width, offset, pending, pageInsets]);
  return (
    <View onLayout={geometry.onLayout} style={{ flex: 1, backgroundColor: colors[surface] }}>
      <LayoutProbe onMetrics={geometry.onMetrics} revision={geometry.revision} />
      <View style={{ flex: 1, paddingLeft: insets.left, paddingRight: insets.right }}>
      <View style={{ flex: 1, width: "100%", maxWidth, alignSelf: "center" }}>
        <PageGeometry value={pageGeometry}>
          <PageInsets value={pageInsets}><ContentWidth value={Math.round(width)}>{children}</ContentWidth></PageInsets>
        </PageGeometry>
      </View>
      </View>
    </View>
  );
}

export function adaptiveScreen(Screen: ComponentType, options: Options = {}) {
  return function AdaptiveRoute() {
    useColorScheme();
    return <AdaptivePage {...options}><Screen /></AdaptivePage>;
  };
}

function adaptiveGridColumns(width: number, minimum = 340, gap = 16, maxColumns = 3): number {
  if (width <= 0) return 1;
  return Math.max(1, Math.min(maxColumns, Math.floor((width + gap) / (minimum + gap))));
}

export function AdaptiveGrid({ children, minimum = 340, maxColumns = 3 }: { children: ReactNode; minimum?: number; maxColumns?: number }) {
  const fallbackWidth = useContentWidth() - 32;
  const [measured, setMeasured] = useState<number | null>(null);
  const width = measured ?? fallbackWidth;
  const gap = 14;
  const columns = adaptiveGridColumns(width, minimum, gap, maxColumns);
  const items = Children.toArray(children);
  const rows: ReactNode[][] = [];
  for (let i = 0; i < items.length; i += columns) {
    rows.push(items.slice(i, i + columns));
  }
  return (
    <View
      onLayout={(event) => {
        const next = Math.round(event.nativeEvent.layout.width);
        if (next > 0) setMeasured((prev) => (prev === next ? prev : next));
      }}
      style={{ gap }}
    >
      {rows.map((row, rowIndex) => (
        <View key={rowIndex} style={{ flexDirection: "row", gap, alignItems: "stretch" }}>
          {row.map((child, colIndex) => (
            <View key={colIndex} style={{ flex: 1, minWidth: 0 }}>
              {child}
            </View>
          ))}
          {row.length < columns
            ? Array.from({ length: columns - row.length }, (_, spacerIndex) => (
                <View key={`spacer-${spacerIndex}`} style={{ flex: 1 }} />
              ))
            : null}
        </View>
      ))}
    </View>
  );
}
