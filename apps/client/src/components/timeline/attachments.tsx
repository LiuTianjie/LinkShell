import { isImageResource, recordingMime } from "@linkshell/client-core";
import type { ContentBlock } from "@linkshell/wire";
import { Image } from "expo-image";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { File, Paths } from "expo-file-system";
import { Buffer } from "buffer";
import { ActivityIndicator, Alert, Modal, Pressable, StatusBar, StyleSheet, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { LayoutProbe } from "../../../modules/link-layout";
import { useLayoutGeometry } from "@/lib/use-layout-geometry";
import { safeContentInsets } from "@/lib/adaptive-insets";
import { nativeStatusBar } from "@/lib/native-status-bar";
import { useOptionalConnection } from "@/lib/client";
import { useContentWidth } from "@/lib/content-width";
import { baseName } from "@/lib/format";
import { fileTarget, localPreview, openFile, openLink, useLinkBase } from "@/lib/links";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { localText } from "@/lib/locale-text";
import { copyImageUriToClipboard, saveImageUriToPhotos, shareImageUri } from "@/lib/image-clipboard";
import {
  hostImages,
  imageRatios,
  imageRequested,
  markImageRequested,
  rememberImageRatio,
  resolvedUris,
} from "@/lib/image-cache";
import brandColors from "@/theme/brand-colors.json";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { OwnedFloatingMenu, type FloatingMenuHandle } from "../app-menu";
import { ContentBoundary } from "../content-boundary";
import { RecordingView } from "./recording";
import { Icon, type IconProps } from "../icon";
import { PressableFeedback } from "../pressable-feedback";
import { useTimelineSession } from "./context";

/** The image viewer and the picture badges sit over photos on black in both appearances: dark halves of the brand pairs. */
const VIEWER_PALETTE = {
  ok: brandColors.ok[1],
  text: "#ffffff",
  danger: brandColors.danger[0],
  surface: "rgba(24,25,30,0.84)",
  edge: "rgba(255,255,255,0.16)",
} as const;

type ImageBlock = Extract<ContentBlock, { type: "image" }>;
type AudioBlock = Extract<ContentBlock, { type: "audio" }>;
type LinkBlock = Extract<ContentBlock, { type: "resource_link" }>;

function imageSource(block: ImageBlock | AudioBlock): { uri: string } {
  return { uri: block.uri && !block.data ? block.uri : `data:${block.mimeType};base64,${block.data ?? ""}` };
}

/** A picture the host kept back: fetched from it when shown (`loadImage`). */
const REFERENCE = /^linkshell-event:/;
const DIRECT_URI = /^(?:data:|https?:\/\/)/i;

/** A row flung past unmounts before this long, and never asks the computer for its picture. */
const FETCH_DELAY = 180;

interface LoadedImage {
  /** Ready to draw; undefined while loading or after a failure. */
  uri?: string;
  /** True when the URI was already resolved before this mount (no fade-in needed). */
  cached: boolean;
  failed: boolean;
  errorMessage?: string;
  retry: () => void;
}

/**
 * What to draw for an image block. Pictures in history arrive as a reference
 * and are fetched when the row mounts: the list is virtualized, so that is
 * when they are about to be seen. Local/Windows file paths on the connected
 * computer are also fetched via `fs.read` and cached in memory.
 */
function useImage(block: ImageBlock | AudioBlock): LoadedImage {
  const sessionId = useTimelineSession();
  const connection = useOptionalConnection();
  const base = useLinkBase();
  const reference = sessionId && !block.data && block.uri && REFERENCE.test(block.uri) ? block.uri : undefined;
  const hostFile = useMemo(
    () => (!block.data && block.uri && !reference && !DIRECT_URI.test(block.uri) ? fileTarget(block.uri, base) : undefined),
    [block.data, block.uri, reference, base],
  );
  const key =
    reference && connection
      ? `event:${connection.key}\0${sessionId} ${reference}`
      : hostFile && connection
        ? `file:${connection.key}\0${hostFile.path}`
        : undefined;
  const cachedUri = key ? (reference ? resolvedUris.get(key) : hostImages.peek(key)) : undefined;
  const [loaded, setLoaded] = useState<{ key: string; uri: string } | null>(() => (key && cachedUri ? { key, uri: cachedUri } : null));
  const [failed, setFailed] = useState<{ key: string; message?: string } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!key) return;
    const hit = reference ? resolvedUris.get(key) : hostImages.peek(key);
    if (hit) {
      setLoaded((current) => (current?.key === key && current.uri === hit ? current : { key, uri: hit }));
      return;
    }
    let cancelled = false;
    const load = () => {
      markImageRequested(key);
      const task = reference && sessionId && connection
        ? connection.store.getState().loadImage(sessionId, reference).then((uri) => {
            if (!cancelled) resolvedUris.set(key, uri);
            return uri;
          })
        : hostFile && connection
          ? hostImages.load(key, connection.link, hostFile.path)
          : Promise.reject(new Error(localText({ zh: "未连接到电脑", en: "Not connected to the computer", ja: "コンピュータに接続していません" })));
      task.then(
        (uri) => {
          if (!cancelled) setLoaded({ key, uri });
        },
        (reason: unknown) => {
          imageRequested.delete(key);
          const message = reason instanceof Error && reason.message ? reason.message : undefined;
          if (!cancelled) setFailed({ key, message });
        },
      );
    };
    if (imageRequested.has(key)) {
      load();
      return () => {
        cancelled = true;
      };
    }
    const timer = setTimeout(load, FETCH_DELAY);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [sessionId, reference, hostFile, connection, key, attempt]);

  const retry = useCallback(() => {
    setFailed(null);
    setAttempt((value) => value + 1);
  }, []);

  if (!key) {
    if (!block.data && block.uri && !DIRECT_URI.test(block.uri)) {
      return { uri: undefined, cached: false, failed: true, retry };
    }
    return { uri: imageSource(block).uri, cached: true, failed: false, retry };
  }
  if (cachedUri) return { uri: cachedUri, cached: true, failed: false, retry };
  // State from another picture (a recycled row) doesn't count.
  return {
    uri: loaded?.key === key ? loaded.uri : undefined,
    cached: false,
    failed: failed?.key === key,
    errorMessage: failed?.key === key ? failed.message : undefined,
    retry,
  };
}

/** Pinch, pan and double-tap zoom; a downward swipe at 1× dismisses. */
function ZoomableImage({ image, onClose, width, height }: { image: LoadedImage; onClose: () => void; width: number; height: number }) {
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const savedX = useSharedValue(0);
  const savedY = useSharedValue(0);
  const spring = { damping: 22, stiffness: 240 };
  const { pick } = useLocale();

  // A folded or rotated viewport must not leave the zoomed picture off-screen.
  useEffect(() => {
    const limitX = width * Math.max(0, savedScale.value - 1) / 2;
    const limitY = height * Math.max(0, savedScale.value - 1) / 2;
    savedX.value = x.value = Math.max(-limitX, Math.min(limitX, x.value));
    savedY.value = y.value = Math.max(-limitY, Math.min(limitY, y.value));
  }, [width, height, savedScale, savedX, savedY, x, y]);

  const clamp = (value: number, limit: number) => {
    "worklet";
    return Math.min(Math.max(value, -limit), limit);
  };

  const pinch = Gesture.Pinch()
    .onUpdate((event) => {
      scale.value = Math.min(Math.max(savedScale.value * event.scale, 0.8), 6);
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
        x.value = clamp(savedX.value + event.translationX, (width * (savedScale.value - 1)) / 2);
        y.value = clamp(savedY.value + event.translationY, (height * (savedScale.value - 1)) / 2);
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
      const toX = zoomed ? 0 : clamp((width / 2 - event.x) * (target - 1), (width * (target - 1)) / 2);
      const toY = zoomed ? 0 : clamp((height / 2 - event.y) * (target - 1), (height * (target - 1)) / 2);
      scale.value = withSpring(target, spring);
      x.value = withSpring(toX, spring);
      y.value = withSpring(toY, spring);
      savedScale.value = target;
      savedX.value = toX;
      savedY.value = toY;
    });

  // Only these two cross into the gesture worklet, not the picture itself.
  const { failed, retry } = image;
  const singleTap = Gesture.Tap()
    .requireExternalGestureToFail(doubleTap)
    .onEnd(() => {
      if (failed) runOnJS(retry)();
      else if (savedScale.value <= 1) runOnJS(onClose)();
    });

  const imageStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }, { translateY: y.value }, { scale: scale.value }],
  }));
  const backdropStyle = useAnimatedStyle(() => ({
    opacity: savedScale.value > 1 ? 1 : Math.max(1 - y.value / 400, 0.3),
  }));

  return (
    <GestureDetector gesture={Gesture.Simultaneous(pinch, pan, Gesture.Exclusive(doubleTap, singleTap))}>
      <View style={{ flex: 1 }}>
        <Animated.View style={[{ ...StyleSheet.absoluteFill, backgroundColor: "#000000" }, backdropStyle]} />
        <Animated.View style={[{ width, height, alignItems: "center", justifyContent: "center" }, imageStyle]}>
          {image.uri ? (
            <Image source={{ uri: image.uri }} style={{ width, height }} contentFit="contain" transition={180} />
          ) : image.failed ? (
            <View style={{ alignItems: "center", gap: 10 }}>
              <Icon sf="arrow.clockwise" md="refresh" size={22} color="#ffffff" />
              <Text style={[type.subhead, { color: "#ffffff" }]}>{pick({ zh: "加载失败，点按重试", en: "Failed to load. Tap to retry", ja: "読み込みに失敗しました。タップで再試行" })}</Text>
            </View>
          ) : (
            <ActivityIndicator color="#ffffff" />
          )}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

/** Its own tap gesture: RN touchables don't reliably get touches beside the zoom gestures. */
function ViewerControlButton({
  icon,
  label,
  color = "#ffffff",
  busy = false,
  onPress,
}: {
  icon: Pick<IconProps, "sf" | "md">;
  label: string;
  color?: string;
  busy?: boolean;
  onPress: () => void;
}) {
  const tap = Gesture.Tap()
    .enabled(!busy)
    .hitSlop(8)
    .onEnd(() => {
      runOnJS(onPress)();
    });
  return (
    <GestureDetector gesture={tap}>
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ busy }}
        onAccessibilityTap={busy ? undefined : onPress}
        style={{
          width: 44,
          height: 44,
          borderRadius: 22,
          backgroundColor: "rgba(255,255,255,0.16)",
          alignItems: "center",
          justifyContent: "center",
          opacity: busy ? 0.65 : 1,
        }}
      >
        {busy ? (
          <ActivityIndicator size="small" color="#ffffff" />
        ) : (
          <Icon sf={icon.sf} md={icon.md} size={16} color={color} weight="semibold" />
        )}
      </View>
    </GestureDetector>
  );
}

const COPY_IMAGE = { zh: "复制图片", en: "Copy Image", ja: "画像をコピー" };
const SAVE_TO_PHOTOS = { zh: "保存到相册", en: "Save to Photos", ja: "写真に保存" };
const SHARE_IMAGE = { zh: "分享图片", en: "Share Image", ja: "画像を共有" };
const ACTION_FAILED = { zh: "操作失败，请重试", en: "Something went wrong. Try again", ja: "操作に失敗しました。再試行してください" };

function ViewerContent({ block, onClose }: { block: ImageBlock; onClose: () => void }) {
  const fallback = useSafeAreaInsets();
  const window = useWindowDimensions();
  const geometry = useLayoutGeometry();
  const insets = safeContentInsets(geometry.metrics, fallback);
  const image = useImage(block);
  const { pick, t } = useLocale();
  const [busyAction, setBusyAction] = useState<"copy" | "save" | "share" | null>(null);
  const [doneAction, setDoneAction] = useState<"copy" | "save" | null>(null);
  const [toast, setToast] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const doneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      if (doneTimer.current) clearTimeout(doneTimer.current);
    },
    [],
  );

  const showToast = useCallback((text: string, tone: "ok" | "error") => {
    setToast({ text, tone });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => {
      setToast(null);
      toastTimer.current = null;
    }, tone === "error" ? 2400 : 1600);
  }, []);

  const markDone = useCallback((action: "copy" | "save") => {
    setDoneAction(action);
    if (doneTimer.current) clearTimeout(doneTimer.current);
    doneTimer.current = setTimeout(() => {
      setDoneAction(null);
      doneTimer.current = null;
    }, 1600);
  }, []);

  const runAction = useCallback(
    async (action: "copy" | "save" | "share") => {
      if (!image.uri || busyAction) return;
      setBusyAction(action);
      try {
        if (action === "copy") {
          await copyImageUriToClipboard(image.uri, block.mimeType);
          haptics.success();
          markDone("copy");
          showToast(pick({ zh: "已复制图片", en: "Image copied", ja: "画像をコピーしました" }), "ok");
        } else if (action === "save") {
          await saveImageUriToPhotos(image.uri, block.mimeType);
          haptics.success();
          markDone("save");
          showToast(pick({ zh: "已保存到相册", en: "Saved to Photos", ja: "写真に保存しました" }), "ok");
        } else {
          await shareImageUri(image.uri, block.mimeType);
        }
      } catch (reason) {
        haptics.error();
        const message = reason instanceof Error && reason.message ? reason.message : pick(ACTION_FAILED);
        showToast(message, "error");
      } finally {
        setBusyAction(null);
      }
    },
    [block.mimeType, busyAction, image.uri, markDone, pick, showToast],
  );

  return (
    <GestureHandlerRootView onLayout={geometry.onLayout} style={{ flex: 1 }}>
      <LayoutProbe revision={geometry.revision} onMetrics={geometry.onMetrics} />
      <ZoomableImage image={image} onClose={onClose} width={geometry.frame.width || window.width} height={geometry.frame.height || window.height} />
      <View
        style={{
          position: "absolute",
          top: insets.top + 8,
          right: insets.right + 16,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
        }}
      >
        {image.uri ? (
          <>
            <ViewerControlButton
              icon={doneAction === "copy" ? { sf: "checkmark", md: "check" } : { sf: "doc.on.doc", md: "content_copy" }}
              label={pick(COPY_IMAGE)}
              color={doneAction === "copy" ? VIEWER_PALETTE.ok : VIEWER_PALETTE.text}
              busy={busyAction === "copy"}
              onPress={() => void runAction("copy")}
            />
            <ViewerControlButton
              icon={doneAction === "save" ? { sf: "checkmark", md: "check" } : { sf: "square.and.arrow.down", md: "file_download" }}
              label={pick(SAVE_TO_PHOTOS)}
              color={doneAction === "save" ? VIEWER_PALETTE.ok : VIEWER_PALETTE.text}
              busy={busyAction === "save"}
              onPress={() => void runAction("save")}
            />
            <ViewerControlButton
              icon={{ sf: "square.and.arrow.up", md: "share" }}
              label={pick(SHARE_IMAGE)}
              busy={busyAction === "share"}
              onPress={() => void runAction("share")}
            />
          </>
        ) : null}
        <ViewerControlButton icon={{ sf: "xmark", md: "close" }} label={t("common.close")} onPress={onClose} />
      </View>
      {toast ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 24,
            right: 24,
            bottom: insets.bottom + 28,
            alignItems: "center",
          }}
        >
          <View
            style={{
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderRadius: 999,
              backgroundColor: toast.tone === "error" ? VIEWER_PALETTE.danger : VIEWER_PALETTE.surface,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: VIEWER_PALETTE.edge,
            }}
          >
            <Text style={[type.footnote, { color: VIEWER_PALETTE.text, fontWeight: "500" }]}>{toast.text}</Text>
          </View>
        </View>
      ) : null}
    </GestureHandlerRootView>
  );
}

function Viewer({ block, onClose }: { block: ImageBlock; onClose: () => void }) {
  return (
    <Modal visible animationType="fade" transparent supportedOrientations={["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]} statusBarTranslucent navigationBarTranslucent onRequestClose={onClose}>
      {!nativeStatusBar ? <StatusBar barStyle="light-content" /> : null}
      <SafeAreaProvider><ViewerContent block={block} onClose={onClose} /></SafeAreaProvider>
    </Modal>
  );
}

/** A tappable thumbnail that opens the full-screen viewer. Its frame is the placeholder while the picture loads. */
const ImageThumb = memo(function ImageThumb({
  block,
  size,
  onRatio,
  contentFit = "cover",
  accessibilityLabel,
  onError,
}: {
  block: ImageBlock;
  size: number | { width: number; height: number };
  /** Reports the picture's width ÷ height once it has loaded. */
  onRatio?: (ratio: number) => void;
  contentFit?: "cover" | "contain";
  accessibilityLabel?: string;
  onError?: (message?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const image = useImage(block);
  const [decodeFailedUri, setDecodeFailedUri] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [badgeText, setBadgeText] = useState<string | null>(null);
  const badgeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const menuRef = useRef<FloatingMenuHandle>(null);
  const { pick, t } = useLocale();
  const menuActions = useMemo(() => [
    { id: "copy", title: pick(COPY_IMAGE), image: "doc.on.doc" },
    { id: "save", title: pick(SAVE_TO_PHOTOS), image: "square.and.arrow.down" },
    { id: "share", title: pick(SHARE_IMAGE), image: "square.and.arrow.up" },
  ], [pick]);
  const failed = image.failed || (Boolean(image.uri) && decodeFailedUri === image.uri);
  const frame = typeof size === "number" ? { width: size, height: size } : size;
  useEffect(() => {
    if (failed) onError?.(image.errorMessage);
  }, [failed, image.errorMessage, onError]);
  useEffect(
    () => () => {
      if (badgeTimer.current) clearTimeout(badgeTimer.current);
    },
    [],
  );

  const flashBadge = useCallback((label: string) => {
    setBadgeText(label);
    if (badgeTimer.current) clearTimeout(badgeTimer.current);
    badgeTimer.current = setTimeout(() => {
      setBadgeText(null);
      badgeTimer.current = null;
    }, 1400);
  }, []);

  const handleMenuAction = useCallback(
    async (actionId: string) => {
      if (!image.uri) return;
      try {
        if (actionId === "copy") {
          await copyImageUriToClipboard(image.uri, block.mimeType);
          haptics.success();
          flashBadge(t("common.copied"));
        } else if (actionId === "save") {
          await saveImageUriToPhotos(image.uri, block.mimeType);
          haptics.success();
          flashBadge(pick({ zh: "已保存", en: "Saved", ja: "保存済み" }));
        } else if (actionId === "share") {
          await shareImageUri(image.uri, block.mimeType);
        }
      } catch (reason) {
        haptics.error();
        const message = reason instanceof Error && reason.message ? reason.message : pick(ACTION_FAILED);
        Alert.alert(
          actionId === "copy"
            ? pick({ zh: "无法复制图片", en: "Couldn't copy image", ja: "画像をコピーできません" })
            : actionId === "save"
              ? pick({ zh: "无法保存图片", en: "Couldn't save image", ja: "画像を保存できません" })
              : pick({ zh: "无法分享图片", en: "Couldn't share image", ja: "画像を共有できません" }),
          message,
        );
      }
    },
    [block.mimeType, flashBadge, image.uri, pick, t],
  );

  return (
    <>
      <OwnedFloatingMenu
        handle={menuRef}
        actions={menuActions}
        onPressAction={({ nativeEvent }) => void handleMenuAction(nativeEvent.event)}
      >
        <PressableFeedback
          feedback="button"
          onPress={() => {
            haptics.selection();
            // The viewer loads the picture itself, so it opens on one that isn't here yet.
            if (failed) {
              setDecodeFailedUri(null);
              setReloadNonce((value) => value + 1);
              image.retry();
            } else {
              setOpen(true);
            }
          }}
          onLongPress={
            image.uri && !failed
              ? () => {
                  menuRef.current?.open();
                }
              : undefined
          }
          accessibilityRole="imagebutton"
          accessibilityLabel={failed ? pick({ zh: "图片加载失败，点按重试", en: "Image failed to load. Tap to retry", ja: "画像を読み込めません。タップで再試行" }) : accessibilityLabel || pick({ zh: "查看图片", en: "View image", ja: "画像を表示" })}
          accessibilityHint={failed ? undefined : pick({ zh: "长按可复制或保存图片", en: "Long press to copy or save", ja: "長押しでコピー・保存" })}
        >
          <View
            style={{
              ...frame,
              borderRadius: radius.control,
              borderCurve: "continuous",
              overflow: "hidden",
              backgroundColor: colors.fill,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {image.uri && !failed ? (
              <Image
                key={reloadNonce}
                source={{ uri: image.uri }}
                style={frame}
                contentFit={contentFit}
                autoplay
                transition={image.cached ? 0 : 120}
                onLoad={
                  onRatio
                    ? (event) => {
                        const { width: w, height: h } = event.source;
                        if (w > 0 && h > 0) onRatio(w / h);
                      }
                    : undefined
                }
                onError={() => {
                  if (image.uri) setDecodeFailedUri(image.uri);
                }}
              />
            ) : failed ? (
              <View style={{ alignItems: "center", gap: 4, paddingHorizontal: 6 }}>
                <Icon sf="arrow.clockwise" md="refresh" size={15} color={colors.secondaryLabel} />
                <Text style={[type.caption, { color: colors.secondaryLabel, textAlign: "center" }]}>{pick({ zh: "加载失败，点按重试", en: "Failed. Tap to retry", ja: "失敗。タップで再試行" })}</Text>
              </View>
            ) : (
              <ActivityIndicator size="small" color={colors.tertiaryLabel} />
            )}
            {badgeText ? (
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  top: 6,
                  right: 6,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 999,
                  backgroundColor: VIEWER_PALETTE.surface,
                }}
              >
                <Icon sf="checkmark" md="check" size={11} color={VIEWER_PALETTE.ok} weight="bold" />
                <Text style={[type.caption, { color: VIEWER_PALETTE.text, fontWeight: "600" }]}>{badgeText}</Text>
              </View>
            ) : null}
          </View>
        </PressableFeedback>
      </OwnedFloatingMenu>
      {open ? <Viewer block={block} onClose={() => setOpen(false)} /> : null}
    </>
  );
});

function linkIcon(uri: string): { sf: "globe" | "folder" | "doc"; md: "language" | "folder" | "description" } {
  if (/^https?:/i.test(uri)) return { sf: "globe", md: "language" };
  if (uri.endsWith("/")) return { sf: "folder", md: "folder" };
  return { sf: "doc", md: "description" };
}

/** A file or URL the message refers to. */
export const LinkChip = memo(function LinkChip({ block, onBubble = false }: { block: LinkBlock; onBubble?: boolean }) {
  const base = useLinkBase();
  const sessionId = useTimelineSession();
  const web = /^https?:/i.test(block.uri);
  const skill = block.kind === "skill";
  const resolved = !web && !skill ? fileTarget(block.uri, base) : undefined;
  const name = skill
    ? block.name
    : block.name && block.name !== block.uri
      ? block.name
      : web
        ? block.uri.replace(/^https?:\/\//i, "")
        : baseName(resolved?.path ?? block.uri.replace(/^file:\/\//i, ""));
  const icon = skill
    ? ({ sf: "wand.and.stars", md: "auto_fix_high" } as const)
    : block.kind === "agent"
      ? ({ sf: "person.2", md: "group" } as const)
      : linkIcon(block.uri);
  const tint = skill ? colors.accent : colors.secondaryLabel;
  const { pick } = useLocale();
  return (
    <Pressable
      onPress={() => openLink(block.uri, base, sessionId)}
      accessibilityRole="link"
      accessibilityLabel={skill ? pick({ zh: `技能 ${name}`, en: `Skill ${name}`, ja: `スキル ${name}` }) : name}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        alignSelf: "flex-start",
        maxWidth: "100%",
        minHeight: 44,
        paddingHorizontal: 9,
        paddingVertical: 5,
        borderRadius: radius.chip,
        borderCurve: "continuous",
        // On the (grey) user bubble a chip sits on the page colour; elsewhere on a fill.
        backgroundColor: onBubble ? colors.plain : skill ? colors.accentSoft : colors.fill,
      }}
    >
      <Icon sf={icon.sf} md={icon.md} size={12} color={tint} />
      <Text numberOfLines={1} style={[type.footnote, { flexShrink: 1, color: skill ? colors.accent : colors.label, fontWeight: "500" }]}>
        {name}
      </Text>
    </Pressable>
  );
});

/** Image `resource_link` (such as a >3 MB GIF kept on disk): preview inline, fall back to a file chip on error. */
function ResourceLinkImage({ block, maxWidth, maxHeight }: { block: LinkBlock; maxWidth: number; maxHeight: number }) {
  const [failed, setFailed] = useState(false);
  const { pick } = useLocale();
  const imageBlock = useMemo<ImageBlock>(
    () => ({ type: "image", mimeType: block.mimeType ?? "image/*", uri: block.uri }),
    [block.mimeType, block.uri],
  );
  if (failed || localPreview(block.uri)) return <LinkChip block={block} />;
  return (
    <SingleImage
      block={imageBlock}
      maxWidth={maxWidth}
      maxHeight={maxHeight}
      contentFit="contain"
      accessibilityLabel={block.name || pick({ zh: "查看图片", en: "View image", ja: "画像を表示" })}
      onError={() => setFailed(true)}
    />
  );
}

/** Images as a thumbnail strip, then link chips. */
/** A malformed block from the computer drops only the attachments of its own message. */
export function Attachments(props: { blocks: ContentBlock[]; align?: "start" | "end"; thumb?: number }) {
  return (
    <ContentBoundary source="attachments" resetKey={props.blocks} fallback={null}>
      <AttachmentsBody {...props} />
    </ContentBoundary>
  );
}

function AttachmentsBody({ blocks, align = "start", thumb = 120 }: { blocks: ContentBlock[]; align?: "start" | "end"; thumb?: number }) {
  const base = useLinkBase();
  const images = blocks.filter((b): b is ImageBlock => b.type === "image");
  const links = blocks.filter((b): b is LinkBlock => b.type === "resource_link");
  const media = blocks.filter((block) => block.type === "audio" || block.type === "resource");
  if (!images.length && !links.length && !media.length) return null;
  const justify = align === "end" ? "flex-end" : "flex-start";
  const singleMaxWidth = thumb >= 116 ? 240 : 200;
  const singleMaxHeight = thumb >= 116 ? 240 : 160;
  return (
    <View style={{ gap: 6, alignItems: align === "end" ? "flex-end" : "flex-start" }}>
      {images.length === 1 ? (
        <SingleImage block={images[0]!} maxWidth={singleMaxWidth} maxHeight={singleMaxHeight} />
      ) : images.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, justifyContent: justify, maxWidth: thumb * 2 + 6 }}>
          {images.map((image, index) => (
            <ImageThumb key={index} block={image} size={thumb} />
          ))}
        </View>
      ) : null}
      {links.map((link, index) =>
        link.kind !== "skill" && isImageResource(link.uri, link.mimeType) && (fileTarget(link.uri, base) || /^https?:\/\//i.test(link.uri)) ? (
          <ResourceLinkImage key={index} block={link} maxWidth={singleMaxWidth} maxHeight={singleMaxHeight} />
        ) : (
          <LinkChip key={index} block={link} />
        ),
      )}
      {media.map((block, index) => block.type === "audio" ? <AudioAttachment key={index} block={block} /> : block.type === "resource" ? <EmbeddedResource key={index} block={block} /> : null)}
    </View>
  );
}

let cachedExpoAudio: typeof import("expo-audio") | null | undefined;
function getExpoAudio(): typeof import("expo-audio") | null {
  if (cachedExpoAudio !== undefined) return cachedExpoAudio;
  try {
    cachedExpoAudio = require("expo-audio") as typeof import("expo-audio");
  } catch {
    cachedExpoAudio = null;
  }
  return cachedExpoAudio;
}

function AudioAttachment({ block }: { block: AudioBlock }) {
  const expoAudio = getExpoAudio();
  const { pick } = useLocale();
  if (!expoAudio) {
    return (
      <View style={{ minHeight: 48, borderRadius: radius.control, borderCurve: "continuous", paddingHorizontal: 14, backgroundColor: colors.fill, flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Icon sf="waveform" md="graphic_eq" size={18} color={colors.secondaryLabel} />
        <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "音频附件", en: "Audio attachment", ja: "音声の添付" })}</Text>
      </View>
    );
  }
  return <NativeAudioAttachment block={block} expoAudio={expoAudio} />;
}

function NativeAudioAttachment({ block, expoAudio }: { block: AudioBlock; expoAudio: typeof import("expo-audio") }) {
  const loaded = useImage(block);
  const player = expoAudio.useAudioPlayer(null, { updateInterval: 250 });
  const status = expoAudio.useAudioPlayerStatus(player);
  const cached = useRef<File | null>(null);
  const source = useRef<string | undefined>(undefined);
  const pending = useRef(false);
  const [error, setError] = useState<string>();
  const { pick } = useLocale();
  useEffect(() => {
    if (pending.current && status.isLoaded) { pending.current = false; player.play(); }
  }, [player, status.isLoaded]);
  useEffect(() => () => { try { cached.current?.delete(); } catch { /* Only this row's cache file is removed. */ } }, []);
  const play = async () => {
    setError(undefined);
    if (loaded.failed) { loaded.retry(); return; }
    if (!loaded.uri) return;
    try {
      await expoAudio.setAudioModeAsync({ playsInSilentMode: true, shouldPlayInBackground: false });
      if (status.playing) { player.pause(); return; }
      if (source.current !== loaded.uri) {
        let uri = loaded.uri;
        if (uri.startsWith("data:")) {
          const ext = block.mimeType.includes("wav") ? "wav" : block.mimeType.includes("mp4") || block.mimeType.includes("aac") ? "m4a" : block.mimeType.includes("ogg") ? "ogg" : "mp3";
          const file = new File(Paths.cache, `linkshell-audio-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`);
          file.create(); file.write(Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64"));
          try { cached.current?.delete(); } catch { /* A previous cached source may already have been evicted. */ }
          cached.current = file; uri = file.uri;
        }
        source.current = loaded.uri; pending.current = true; player.replace({ uri });
      } else {
        if (status.didJustFinish || status.duration > 0 && status.currentTime >= status.duration) await player.seekTo(0);
        player.play();
      }
    } catch (reason) { pending.current = false; setError(reason instanceof Error ? reason.message : pick({ zh: "音频无法播放", en: "Can't play audio", ja: "音声を再生できません" })); }
  };
  const seconds = Math.max(0, Math.floor(status.currentTime));
  return <View style={{ gap: 4, minWidth: 180, maxWidth: 300 }}>
    <Pressable onPress={() => void play()} disabled={!loaded.uri && !loaded.failed} accessibilityRole="button" accessibilityLabel={status.playing ? pick({ zh: "暂停音频", en: "Pause audio", ja: "音声を一時停止" }) : pick({ zh: "播放音频", en: "Play audio", ja: "音声を再生" })} style={{ minHeight: 48, borderRadius: radius.control, borderCurve: "continuous", paddingHorizontal: 14, backgroundColor: colors.fill, flexDirection: "row", alignItems: "center", gap: 12 }}>
      {!loaded.uri && !loaded.failed ? <ActivityIndicator size="small" color={colors.accent} /> : <Icon sf={status.playing ? "pause.fill" : "play.fill"} md={status.playing ? "pause" : "play_arrow"} size={18} color={colors.accent} />}
      <Text style={[type.footnote, { color: colors.label }]}>{loaded.failed
        ? pick({ zh: "重新加载音频", en: "Reload audio", ja: "音声を再読み込み" })
        : `${pick({ zh: "音频", en: "Audio", ja: "音声" })} · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}${status.duration ? ` / ${pick({ zh: `${Math.floor(status.duration)} 秒`, en: `${Math.floor(status.duration)}s`, ja: `${Math.floor(status.duration)} 秒` })}` : ""}`}</Text>
    </Pressable>
    {error ? <Text style={[type.caption, { color: colors.danger }]}>{error}</Text> : null}
  </View>;
}

function EmbeddedResource({ block }: { block: Extract<ContentBlock, { type: "resource" }> }) {
  const [expanded, setExpanded] = useState(false);
  const resource = block.resource;
  const mimeType = resource.mimeType ?? "application/octet-stream";
  if (/^image\//.test(mimeType) && (resource.blob || resource.assetUri)) return <SingleImage block={{ type: "image", mimeType, data: resource.blob, uri: resource.assetUri }} maxWidth={240} maxHeight={240} />;
  if (/^audio\//.test(mimeType) && (resource.blob || resource.assetUri)) return <AudioAttachment block={{ type: "audio", mimeType, data: resource.blob, uri: resource.assetUri }} />;
  let label = baseName(resource.uri);
  try { label = decodeURIComponent(label.replace(/^attachment:/, "")); } catch { /* Keep the original resource name. */ }
  return <View style={{ gap: 6, padding: 12, borderRadius: radius.control, borderCurve: "continuous", backgroundColor: colors.fill, maxWidth: 320 }}>
    <Pressable onPress={() => setExpanded((value) => !value)} accessibilityRole="button" accessibilityState={{ expanded }} style={{ minHeight: 32, flexDirection: "row", gap: 8, alignItems: "center" }}>
      <Icon sf="doc.text" md="description" size={16} color={colors.accent} /><Text numberOfLines={2} style={[type.footnote, { color: colors.label, flexShrink: 1 }]}>{label}</Text>
    </Pressable>
    <Text style={[type.caption, { color: colors.secondaryLabel }]}>{mimeType}{resource.blob ? ` · ${Math.ceil(resource.blob.length * 0.75 / 1024)} KB` : ""}</Text>
    {expanded ? <Text selectable style={[type.footnote, { color: colors.label }]}>{resource.text ?? resource.uri}</Text> : resource.text ? <Text numberOfLines={3} style={[type.footnote, { color: colors.secondaryLabel }]}>{resource.text}</Text> : null}
  </View>;
}

/** One image keeps its own aspect ratio, bounded to a comfortable size. */
function SingleImage({
  block,
  maxWidth: widest,
  maxHeight,
  widthFactor = 0.66,
  contentFit = "cover",
  accessibilityLabel,
  onError,
}: {
  block: ImageBlock;
  maxWidth: number;
  maxHeight: number;
  widthFactor?: number;
  contentFit?: "cover" | "contain";
  accessibilityLabel?: string;
  onError?: (message?: string) => void;
}) {
  const sessionId = useTimelineSession();
  const connection = useOptionalConnection();
  const known = !block.data && block.uri
    ? `${connection ? `event:${connection.key}\0` : ""}${sessionId ?? ""} ${block.uri}`
    : undefined;
  const [ratio, setRatio] = useState(() => (known ? imageRatios.get(known) : undefined) ?? 4 / 3);
  const onRatio = useCallback(
    (value: number) => {
      if (known) rememberImageRatio(known, value);
      setRatio((current) => (Math.abs(current - value) > 0.02 ? value : current));
    },
    [known],
  );
  const screen = useContentWidth();
  const maxWidth = Math.min(screen * widthFactor, widest);
  // Fit inside maxWidth × maxHeight, but never narrower than a comfortable tap target.
  const width = Math.max(Math.min(maxWidth, maxHeight * ratio), 96);
  const height = Math.min(width / ratio, maxHeight);
  return (
    <View>
      <ImageThumb
        block={block}
        size={{ width, height }}
        onRatio={onRatio}
        contentFit={contentFit}
        accessibilityLabel={accessibilityLabel}
        onError={onError}
      />
    </View>
  );
}

/**
 * Renders an image embedded in Markdown (`![alt](url)`) using `expo-image`, so
 * animated GIFs play natively and host files (`file:///D:/...`, `/path`, `./...`)
 * load over `fs.read`.
 */
export const MarkdownImage = memo(function MarkdownImage({ url, alt }: { url: string; alt?: string }) {
  const base = useLinkBase();
  const hostFile = useMemo(() => (DIRECT_URI.test(url) ? undefined : fileTarget(url, base)), [url, base]);
  const block = useMemo<ImageBlock>(() => ({ type: "image", mimeType: "image/*", uri: url }), [url]);
  const [failed, setFailed] = useState<{ message?: string } | null>(null);
  const { pick, t } = useLocale();

  useEffect(() => {
    setFailed(null);
  }, [url]);

  // A loopback image belongs to the computer. Open it through the port forward on demand.
  if (localPreview(url) || (failed && /^https?:/i.test(url))) {
    return <LinkChip block={{ type: "resource_link", uri: url, name: alt || url }} />;
  }
  const mime = hostFile && recordingMime(hostFile.path);
  if (mime && hostFile) {
    return <RecordingView key={hostFile.path} path={hostFile.path} label={alt?.trim()} mime={mime} />;
  }

  if (failed && hostFile) {
    const label = alt?.trim() || baseName(hostFile.path);
    return (
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Pressable
            onPress={() => openFile(hostFile)}
            accessibilityRole="link"
            accessibilityLabel={pick({ zh: `打开文件 ${label}`, en: `Open file ${label}`, ja: `ファイルを開く ${label}` })}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              minHeight: 40,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: radius.chip,
              borderCurve: "continuous",
              backgroundColor: colors.fill,
              maxWidth: "100%",
            }}
          >
            <Icon sf="photo" md="image" size={14} color={colors.secondaryLabel} />
            <Text numberOfLines={1} style={[type.footnote, { flexShrink: 1, color: colors.label, fontWeight: "500" }]}>
              {label}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setFailed(null)}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "重试加载图片", en: "Retry loading image", ja: "画像を再読み込み" })}
            style={{ minHeight: 36, justifyContent: "center", paddingHorizontal: 6 }}
          >
            <Text style={[type.footnote, { color: colors.accent, fontWeight: "500" }]}>{t("common.retry")}</Text>
          </Pressable>
        </View>
        {failed.message ? (
          <Text numberOfLines={2} style={[type.caption, { color: colors.secondaryLabel }]}>
            {failed.message}
          </Text>
        ) : null}
      </View>
    );
  }

  return (
    <SingleImage
      block={block}
      maxWidth={480}
      maxHeight={320}
      widthFactor={1}
      contentFit="contain"
      accessibilityLabel={alt?.trim() || (hostFile ? baseName(hostFile.path) : pick({ zh: "查看图片", en: "View image", ja: "画像を表示" }))}
      onError={(message) => setFailed({ message })}
    />
  );
});
