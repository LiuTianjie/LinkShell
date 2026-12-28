import {
  decodeXmlEntities,
  peekMermaidSvg,
  renderMermaidSvg,
  type MermaidTheme,
  type RenderedMermaidSvg,
} from "@linkshell/client-core";
import * as Clipboard from "expo-clipboard";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  View,
} from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { parse as parseSvgXml, SvgAst, type JsxAST, type XmlAST } from "react-native-svg";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { useContentWidth } from "@/lib/content-width";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { nativeStatusBar } from "@/lib/native-status-bar";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import type { Palette } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";

const CANVAS_BG: Record<MermaidTheme, string> = {
  light: "#fcfbf8",
  dark: "#171715",
};

function mapDominantBaseline(value: string): string | undefined {
  switch (value) {
    case "central":
    case "middle":
      return "middle";
    case "hanging":
    case "text-before-edge":
      return "text-before-edge";
    case "alphabetic":
    case "auto":
      return "alphabetic";
    case "ideographic":
      return "ideographic";
    case "mathematical":
      return "mathematical";
    default:
      return undefined;
  }
}

/**
 * Adapts Mermaid v13's pure static SVG AST for `react-native-svg`:
 * - Removes CSS `style` objects containing `px` units (e.g. `max-width: 426px`) that RN rejects.
 * - Drops web-only `data-*`/`aria-*`/`role`/`xmlns`/`xml:space` props and CSS font stacks so
 *   CoreText (iOS) and Skia (Android) fall back seamlessly across Latin and CJK glyphs.
 * - Maps `dominantBaseline` to `alignmentBaseline` and decodes XML character references in text.
 */
export function sanitizeMermaidAstForRnSvg(node: XmlAST): XmlAST {
  const props = node.props;
  delete props.style;
  delete props.class;
  delete props.className;
  delete props.role;
  delete props.ariaRoledescription;
  delete props.dataAst;
  delete props.dataId;
  delete props.dataMermaidVersion;
  delete props.xmlSpace;
  delete props.xmlns;

  if (node.tag === "svg") {
    delete props.width;
    delete props.height;
  }
  if (typeof props.fontFamily === "string") {
    delete props.fontFamily;
  }
  if (typeof props.fontSize === "string" && /^\d+(?:\.\d+)?px$/i.test(props.fontSize.trim())) {
    props.fontSize = String(Number.parseFloat(props.fontSize));
  }
  if (typeof props.dominantBaseline === "string") {
    const mapped = mapDominantBaseline(props.dominantBaseline.trim());
    if (mapped) props.alignmentBaseline = mapped;
    delete props.dominantBaseline;
  }

  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i];
    if (typeof child === "string") {
      node.children[i] = decodeXmlEntities(child);
    } else if (child && typeof child === "object") {
      sanitizeMermaidAstForRnSvg(child);
    }
  }
  return node;
}

function parseMermaidSvgAst(svg: string): JsxAST | null {
  try {
    return parseSvgXml(svg, sanitizeMermaidAstForRnSvg);
  } catch {
    return null;
  }
}

function ZoomableMermaidStage({
  ast,
  diagramWidth,
  diagramHeight,
  viewportWidth,
  viewportHeight,
  onClose,
}: {
  ast: JsxAST;
  diagramWidth: number;
  diagramHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  onClose: () => void;
}) {
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const savedX = useSharedValue(0);
  const savedY = useSharedValue(0);
  const spring = { damping: 22, stiffness: 240 };

  const pad = 24;
  const maxW = Math.max(120, viewportWidth - pad * 2);
  const maxH = Math.max(120, viewportHeight - 140);
  const fitRatio = Math.min(maxW / Math.max(1, diagramWidth), maxH / Math.max(1, diagramHeight), 2);
  const fitWidth = Math.max(1, Math.round(diagramWidth * fitRatio));
  const fitHeight = Math.max(1, Math.round(diagramHeight * fitRatio));

  // Keep zoomed diagram within bounds after orientation or window resize.
  useEffect(() => {
    const limitX = (viewportWidth * Math.max(0, savedScale.value - 1)) / 2 + 80;
    const limitY = (viewportHeight * Math.max(0, savedScale.value - 1)) / 2 + 80;
    savedX.value = x.value = Math.max(-limitX, Math.min(limitX, x.value));
    savedY.value = y.value = Math.max(-limitY, Math.min(limitY, y.value));
  }, [viewportWidth, viewportHeight, savedScale, savedX, savedY, x, y]);

  const clamp = (value: number, limit: number) => {
    "worklet";
    return Math.min(Math.max(value, -limit), limit);
  };

  const pinch = Gesture.Pinch()
    .onUpdate((event) => {
      scale.value = Math.min(Math.max(savedScale.value * event.scale, 0.75), 6);
    })
    .onEnd(() => {
      if (scale.value < 1) {
        scale.value = withSpring(1, spring);
        x.value = withSpring(0, spring);
        y.value = withSpring(0, spring);
      }
      savedScale.value = Math.max(scale.value, 1);
    });

  const pan = Gesture.Pan()
    .averageTouches(true)
    .onUpdate((event) => {
      if (savedScale.value > 1) {
        x.value = clamp(savedX.value + event.translationX, (viewportWidth * (savedScale.value - 1)) / 2 + 80);
        y.value = clamp(savedY.value + event.translationY, (viewportHeight * (savedScale.value - 1)) / 2 + 80);
      } else {
        y.value = Math.max(event.translationY, 0);
      }
    })
    .onEnd((event) => {
      if (savedScale.value <= 1) {
        if (event.translationY > 120 || event.velocityY > 900) runOnJS(onClose)();
        else y.value = withSpring(0, spring);
        return;
      }
      savedX.value = x.value;
      savedY.value = y.value;
    });

  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd((event) => {
      const zoomed = savedScale.value > 1;
      const target = zoomed ? 1 : 2.5;
      const toX = zoomed ? 0 : clamp((viewportWidth / 2 - event.x) * (target - 1), (viewportWidth * (target - 1)) / 2);
      const toY = zoomed ? 0 : clamp((viewportHeight / 2 - event.y) * (target - 1), (viewportHeight * (target - 1)) / 2);
      scale.value = withSpring(target, spring);
      x.value = withSpring(toX, spring);
      y.value = withSpring(toY, spring);
      savedScale.value = target;
      savedX.value = toX;
      savedY.value = toY;
    });

  const stageStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }, { translateY: y.value }, { scale: scale.value }],
  }));

  return (
    <GestureDetector gesture={Gesture.Simultaneous(pinch, pan, doubleTap)}>
      <View style={styles.modalStage}>
        <Animated.View style={[styles.modalCanvas, stageStyle]}>
          <SvgAst ast={ast} override={{ width: fitWidth, height: fitHeight }} />
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

function FullscreenMermaidModal({
  visible,
  ast,
  rendered,
  code,
  theme,
  colors,
  onClose,
}: {
  visible: boolean;
  ast: JsxAST;
  rendered: RenderedMermaidSvg;
  code: string;
  theme: MermaidTheme;
  colors: Palette;
  onClose: () => void;
}) {
  const { pick, t } = useLocale();
  const window = useWindowDimensions();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = useCallback(() => {
    void Clipboard.setStringAsync(code);
    haptics.success();
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1400);
  }, [code]);

  return (
    <Modal
      visible={visible}
      animationType="fade"
      supportedOrientations={["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]}
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      {!nativeStatusBar ? <StatusBar barStyle={theme === "dark" ? "light-content" : "dark-content"} /> : null}
      <SafeAreaProvider>
        <FullscreenMermaidModalBody
          ast={ast}
          rendered={rendered}
          theme={theme}
          colors={colors}
          copied={copied}
          viewportWidth={window.width}
          viewportHeight={window.height}
          onCopy={handleCopy}
          onClose={onClose}
          copyLabel={pick({ zh: "复制源码", en: "Copy source", ja: "ソースをコピー" })}
          closeLabel={t("common.close")}
        />
      </SafeAreaProvider>
    </Modal>
  );
}

function FullscreenMermaidModalBody({
  ast,
  rendered,
  theme,
  colors,
  copied,
  viewportWidth,
  viewportHeight,
  onCopy,
  onClose,
  copyLabel,
  closeLabel,
}: {
  ast: JsxAST;
  rendered: RenderedMermaidSvg;
  theme: MermaidTheme;
  colors: Palette;
  copied: boolean;
  viewportWidth: number;
  viewportHeight: number;
  onCopy: () => void;
  onClose: () => void;
  copyLabel: string;
  closeLabel: string;
}) {
  const insets = useSafeAreaInsets();
  const bg = CANVAS_BG[theme];

  return (
    <GestureHandlerRootView style={[styles.modalRoot, { backgroundColor: bg }]}>
      <ZoomableMermaidStage
        ast={ast}
        diagramWidth={rendered.width}
        diagramHeight={rendered.height}
        viewportWidth={viewportWidth}
        viewportHeight={viewportHeight}
        onClose={onClose}
      />
      <View
        style={[
          styles.modalTopBar,
          {
            top: insets.top + 8,
            right: insets.right + 16,
          },
        ]}
      >
        <Pressable
          onPress={onCopy}
          accessibilityRole="button"
          accessibilityLabel={copyLabel}
          style={({ pressed }) => [
            styles.modalBtn,
            {
              backgroundColor: colors.code,
              borderColor: colors.codeBorder,
              opacity: pressed ? 0.65 : 1,
            },
          ]}
        >
          <Icon
            sf={copied ? "checkmark" : "doc.on.doc"}
            md={copied ? "check" : "content_copy"}
            size={16}
            color={copied ? colors.accent : colors.label}
          />
        </Pressable>
        <Pressable
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={closeLabel}
          style={({ pressed }) => [
            styles.modalBtn,
            {
              backgroundColor: colors.code,
              borderColor: colors.codeBorder,
              opacity: pressed ? 0.65 : 1,
            },
          ]}
        >
          <Icon sf="xmark" md="close" size={16} color={colors.label} weight="semibold" />
        </Pressable>
      </View>
    </GestureHandlerRootView>
  );
}

/**
 * Native zero-WebView Mermaid diagram renderer for iOS and Android powered by Mermaid v13's
 * DOM-free SVG pipeline + `react-native-svg`, with Source toggle, Copy, and pinch-to-zoom modal.
 */
export const MermaidBlock = memo(function MermaidBlock({
  code,
  colors,
  dark,
}: {
  code: string;
  colors: Palette;
  dark: boolean;
}) {
  const { pick } = useLocale();
  const contentWidth = useContentWidth();
  const theme: MermaidTheme = dark ? "dark" : "light";
  const trimmedCode = useMemo(() => code.replace(/\n$/, ""), [code]);
  const renderKey = `${theme}\0${trimmedCode}`;

  const [cardWidth, setCardWidth] = useState<number>(0);
  const [mode, setMode] = useState<"diagram" | "source">("diagram");
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [state, setState] = useState<{
    key: string;
    rendered?: RenderedMermaidSvg;
    error?: string;
  } | null>(() => {
    const hit = peekMermaidSvg(trimmedCode, { theme, deterministic: true });
    return hit ? { key: renderKey, rendered: hit } : null;
  });

  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (!trimmedCode.trim()) return;
    const hit = peekMermaidSvg(trimmedCode, { theme, deterministic: true });
    if (hit) {
      setState((prev) =>
        prev?.key === renderKey && prev.rendered === hit
          ? prev
          : { key: renderKey, rendered: hit },
      );
      return;
    }

    let cancelled = false;
    void renderMermaidSvg(trimmedCode, { theme, deterministic: true }).then(
      (rendered) => {
        if (!cancelled) setState({ key: renderKey, rendered });
      },
      (reason: unknown) => {
        if (!cancelled) {
          const message = reason instanceof Error && reason.message ? reason.message : "Syntax error";
          setState({ key: renderKey, error: message });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [renderKey, theme, trimmedCode]);

  const active = state?.key === renderKey ? state : null;
  const rendered = active?.rendered ?? peekMermaidSvg(trimmedCode, { theme, deterministic: true });
  const renderError = active?.error;

  const ast = useMemo(() => (rendered ? parseMermaidSvgAst(rendered.svg) : null), [rendered]);
  const failed = Boolean(renderError) || (Boolean(rendered) && !ast);
  const showingSource = mode === "source" || failed;

  const handleCopy = useCallback(() => {
    void Clipboard.setStringAsync(trimmedCode);
    haptics.success();
    setCopied(true);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => {
      setCopied(false);
      copyTimer.current = null;
    }, 1400);
  }, [trimmedCode]);

  const availableWidth = Math.max(220, (cardWidth > 0 ? cardWidth : contentWidth - 32) - 24);
  const displayDims = useMemo(() => {
    if (!rendered) return null;
    const naturalW = Math.max(1, rendered.width);
    const naturalH = Math.max(1, rendered.height);
    if (naturalW <= availableWidth) {
      return { width: naturalW, height: naturalH, scrollable: false };
    }
    if (naturalW <= availableWidth * 1.45) {
      const ratio = availableWidth / naturalW;
      return {
        width: Math.round(naturalW * ratio),
        height: Math.max(1, Math.round(naturalH * ratio)),
        scrollable: false,
      };
    }
    const scaledW = Math.max(availableWidth, Math.round(naturalW * 0.85));
    const ratio = scaledW / naturalW;
    return {
      width: scaledW,
      height: Math.max(1, Math.round(naturalH * ratio)),
      scrollable: true,
    };
  }, [availableWidth, rendered]);

  return (
    <View
      onLayout={(event) => {
        const w = Math.round(event.nativeEvent.layout.width);
        if (w > 0 && w !== cardWidth) setCardWidth(w);
      }}
      style={[
        styles.card,
        {
          borderColor: colors.codeBorder,
          backgroundColor: CANVAS_BG[theme],
        },
      ]}
    >
      <View
        style={[
          styles.header,
          {
            backgroundColor: colors.code,
            borderBottomColor: colors.codeBorder,
          },
        ]}
      >
        <Text style={[styles.lang, { color: colors.tertiaryLabel }]}>mermaid</Text>
        <View style={styles.actions}>
          {!failed ? (
            <Pressable
              onPress={() => {
                haptics.selection();
                setMode((prev) => (prev === "diagram" ? "source" : "diagram"));
              }}
              accessibilityRole="button"
              accessibilityLabel={
                showingSource
                  ? pick({ zh: "查看图表", en: "View diagram", ja: "図を表示" })
                  : pick({ zh: "查看源码", en: "View source", ja: "ソースを表示" })
              }
              style={({ pressed }) => [styles.actionPill, { opacity: pressed ? 0.6 : 1 }]}
            >
              <Text style={[type.caption, { color: colors.secondaryLabel, fontWeight: "500" }]}>
                {showingSource
                  ? pick({ zh: "图表", en: "Diagram", ja: "図" })
                  : pick({ zh: "源码", en: "Source", ja: "ソース" })}
              </Text>
            </Pressable>
          ) : null}
          {!showingSource && ast && rendered ? (
            <Pressable
              onPress={() => {
                haptics.selection();
                setFullscreen(true);
              }}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: "放大查看", en: "Zoom preview", ja: "拡大表示" })}
              style={({ pressed }) => [styles.iconBtn, { opacity: pressed ? 0.6 : 1 }]}
            >
              <Icon sf="arrow.up.left.and.arrow.down.right" md="open_in_full" size={13} color={colors.secondaryLabel} />
            </Pressable>
          ) : null}
          <Pressable
            onPress={handleCopy}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "复制源码", en: "Copy source", ja: "ソースをコピー" })}
            style={({ pressed }) => [styles.iconBtn, { opacity: pressed ? 0.6 : 1 }]}
          >
            <Icon
              sf={copied ? "checkmark" : "doc.on.doc"}
              md={copied ? "check" : "content_copy"}
              size={13}
              color={copied ? colors.accent : colors.secondaryLabel}
            />
          </Pressable>
        </View>
      </View>

      {failed ? (
        <View style={[styles.errorBar, { borderBottomColor: colors.codeBorder }]}>
          <Text style={[type.caption, { color: colors.secondaryLabel }]}>
            {pick({
              zh: "图表语法有误，已显示源码",
              en: "Invalid diagram syntax — showing source",
              ja: "図の構文エラーのためソースを表示しています",
            })}
          </Text>
        </View>
      ) : null}

      {showingSource ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={[styles.codeScroll, { backgroundColor: colors.code }]}
        >
          <Text selectable style={[styles.codeText, { color: colors.codeText }]}>
            {trimmedCode}
          </Text>
        </ScrollView>
      ) : ast && rendered && displayDims ? (
        <ScrollView
          horizontal={displayDims.scrollable}
          showsHorizontalScrollIndicator={displayDims.scrollable}
          contentContainerStyle={styles.canvasContent}
        >
          <Pressable
            onPress={() => {
              haptics.selection();
              setFullscreen(true);
            }}
            accessibilityRole="imagebutton"
            accessibilityLabel={pick({ zh: "放大查看流程图", en: "Inspect diagram", ja: "図を拡大表示" })}
            style={styles.canvasPress}
          >
            <SvgAst
              ast={ast}
              override={{ width: displayDims.width, height: displayDims.height }}
            />
          </Pressable>
        </ScrollView>
      ) : (
        <View style={styles.loading}>
          <ActivityIndicator size="small" color={colors.tertiaryLabel} />
          <Text style={[type.caption, { color: colors.tertiaryLabel }]}>
            {pick({ zh: "正在渲染图表…", en: "Rendering diagram…", ja: "図を描画中…" })}
          </Text>
        </View>
      )}

      {fullscreen && ast && rendered ? (
        <FullscreenMermaidModal
          visible={fullscreen}
          ast={ast}
          rendered={rendered}
          code={trimmedCode}
          theme={theme}
          colors={colors}
          onClose={() => setFullscreen(false)}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: radius.control,
    borderWidth: 1,
    overflow: "hidden",
    marginVertical: 4,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 34,
    paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  lang: {
    fontFamily: mono,
    fontSize: 12,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  actionPill: {
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  iconBtn: {
    width: 26,
    height: 26,
    alignItems: "center",
    justifyContent: "center",
  },
  errorBar: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  codeScroll: {
    padding: 12,
    minWidth: "100%",
  },
  codeText: {
    fontFamily: mono,
    fontSize: 13,
    lineHeight: 19,
  },
  canvasContent: {
    padding: 12,
    minWidth: "100%",
    alignItems: "center",
    justifyContent: "center",
  },
  canvasPress: {
    alignItems: "center",
    justifyContent: "center",
  },
  loading: {
    minHeight: 84,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    padding: 16,
  },
  modalRoot: {
    flex: 1,
  },
  modalStage: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  modalCanvas: {
    alignItems: "center",
    justifyContent: "center",
  },
  modalTopBar: {
    position: "absolute",
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  modalBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
});
