import Storage from "expo-sqlite/kv-store";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { PanResponder, StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from "react-native-reanimated";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { PAD_SPRING_SNAPPY } from "./pad-motion";

const RATIO_KEY = "pad.tool-pane-ratio";
const PAD_MIN_TOOL_WIDTH = 320;
const PAD_MIN_DETAIL_WIDTH = 300;
const MIN_RATIO = 0.25;
const MAX_RATIO = 0.72;
const ACCESSIBILITY_STEP = 40;

const listeners = new Set<() => void>();
let storedRatio: number | null = null;
try {
  const raw = Storage.getItemSync(RATIO_KEY);
  const parsed = raw !== null ? Number(raw) : Number.NaN;
  if (Number.isFinite(parsed) && parsed >= MIN_RATIO && parsed <= MAX_RATIO) {
    storedRatio = parsed;
  }
} catch { /* Preference persistence is optional. */ }

function setStoredRatio(next: number | null) {
  const clamped =
    next === null || !Number.isFinite(next)
      ? null
      : Math.min(MAX_RATIO, Math.max(MIN_RATIO, Math.round(next * 1000) / 1000));
  if (clamped === storedRatio) return;
  storedRatio = clamped;
  try {
    if (clamped === null) Storage.removeItemSync(RATIO_KEY);
    else Storage.setItemSync(RATIO_KEY, String(clamped));
  } catch { /* Keep the selection in memory for this session. */ }
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const snapshot = () => storedRatio;

/**
 * Persists iPad's split tool-pane width as a ratio of the workspace width so rotating
 * or toggling the sidebar clamps cleanly without crushing either chat or tools.
 */
export function usePadToolWidth(enabled: boolean) {
  const ratio = useSyncExternalStore(subscribe, snapshot, snapshot);

  const resolve = useCallback(
    (fallbackWidth: number, workspaceWidth: number, availableWidth: number) => {
      if (!enabled) return { width: fallbackWidth, min: fallbackWidth, max: fallbackWidth };
      const max = Math.max(PAD_MIN_TOOL_WIDTH, availableWidth - PAD_MIN_DETAIL_WIDTH);
      const min = Math.min(PAD_MIN_TOOL_WIDTH, max);
      const target = ratio !== null ? Math.round(workspaceWidth * ratio) : fallbackWidth;
      return { width: Math.min(max, Math.max(min, target)), min, max };
    },
    [enabled, ratio],
  );

  const commit = useCallback(
    (nextWidth: number, workspaceWidth: number) => {
      if (!enabled || workspaceWidth <= 0) return;
      setStoredRatio(nextWidth / workspaceWidth);
    },
    [enabled],
  );

  const reset = useCallback(() => {
    if (!enabled) return;
    setStoredRatio(null);
  }, [enabled]);

  return { resolve, commit, reset };
}

/**
 * Draggable divider on either side of the chat. Tracks a lightweight guide line during drag and commits once on
 * release so WebViews and long chat timelines never re-layout at 120fps.
 */
export function PadPaneResizer({
  side = "right",
  left,
  top,
  height,
  toolWidth,
  minToolWidth,
  maxToolWidth,
  workspaceWidth,
  onCommit,
  onReset,
}: {
  side?: "left" | "right";
  left: number;
  top: number;
  height: number;
  toolWidth: number;
  minToolWidth: number;
  maxToolWidth: number;
  workspaceWidth: number;
  onCommit: (nextWidth: number, workspaceWidth: number) => void;
  onReset: () => void;
}) {
  const { pick } = useLocale();
  const [dragging, setDragging] = useState(false);
  const reduced = useReducedMotion();
  const guideOffset = useSharedValue(0);
  const dragProgress = useSharedValue(0);
  const lastTapRef = useRef(0);
  const dragActiveRef = useRef(false);
  const prevWorkspaceWidthRef = useRef(workspaceWidth);
  const stateRef = useRef({ toolWidth, minToolWidth, maxToolWidth, workspaceWidth, onCommit, onReset, reduced });
  stateRef.current = { toolWidth, minToolWidth, maxToolWidth, workspaceWidth, onCommit, onReset, reduced };

  // Abort an active drag if the window rotates or resizes mid-gesture so we never commit stale coordinates.
  useEffect(() => {
    if (prevWorkspaceWidthRef.current === workspaceWidth) return;
    prevWorkspaceWidthRef.current = workspaceWidth;
    if (dragActiveRef.current) {
      dragActiveRef.current = false;
      setDragging(false);
      guideOffset.value = 0;
      dragProgress.value = 0;
    }
  }, [workspaceWidth, guideOffset, dragProgress]);

  const direction = side === "left" ? 1 : -1;
  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_event, gesture) => Math.abs(gesture.dx) > 2,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        haptics.selection();
        dragActiveRef.current = true;
        guideOffset.value = 0;
        dragProgress.value = stateRef.current.reduced ? 1 : withSpring(1, PAD_SPRING_SNAPPY);
        setDragging(true);
      },
      onPanResponderMove: (_event, gesture) => {
        if (!dragActiveRef.current) return;
        const { toolWidth: start, minToolWidth: min, maxToolWidth: max } = stateRef.current;
        const target = Math.min(max, Math.max(min, start + direction * gesture.dx));
        guideOffset.value = direction * (target - start);
      },
      onPanResponderRelease: (_event, gesture) => {
        if (!dragActiveRef.current) return;
        dragActiveRef.current = false;
        const { toolWidth: start, minToolWidth: min, maxToolWidth: max, workspaceWidth: total, onCommit: commit, onReset: reset, reduced: reduce } = stateRef.current;
        setDragging(false);
        guideOffset.value = 0;
        dragProgress.value = reduce ? 0 : withSpring(0, PAD_SPRING_SNAPPY);
        if (Math.abs(gesture.dx) < 4) {
          const now = Date.now();
          if (now - lastTapRef.current < 320) {
            lastTapRef.current = 0;
            haptics.medium();
            reset();
          } else {
            lastTapRef.current = now;
          }
          return;
        }
        const nextWidth = Math.round(Math.min(max, Math.max(min, start + direction * gesture.dx)));
        haptics.selection();
        commit(nextWidth, total);
      },
      onPanResponderTerminate: () => {
        dragActiveRef.current = false;
        setDragging(false);
        guideOffset.value = 0;
        dragProgress.value = stateRef.current.reduced ? 0 : withSpring(0, PAD_SPRING_SNAPPY);
      },
    }),
  ).current;

  const guideStyle = useAnimatedStyle(() => ({
    opacity: dragProgress.value,
    transform: [{ translateX: guideOffset.value }],
  }));

  const gripStyle = useAnimatedStyle(() => ({
    transform: [
      { scaleX: 1 + dragProgress.value * 0.4 },
      { scaleY: 1 + dragProgress.value * 0.35 },
    ],
  }));

  const gripAccentStyle = useAnimatedStyle(() => ({
    opacity: dragProgress.value,
  }));

  return (
    <>
      <Animated.View
        pointerEvents="none"
        style={[
          {
            position: "absolute",
            top,
            left: left + 12 - 1,
            width: 2,
            height,
            backgroundColor: colors.accent,
            borderRadius: 1,
            zIndex: 30,
          },
          guideStyle,
        ]}
      />
      <View
        {...panResponder.panHandlers}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={side === "left" ? pick({
          zh: "调整会话栏宽度，双击恢复默认",
          en: "Resize sessions, double tap to reset",
          ja: "セッション欄の幅を調整、ダブルタップでリセット",
        }) : pick({
          zh: "调整右侧栏宽度，双击恢复默认",
          en: "Resize right pane, double tap to reset",
          ja: "右ペインの幅を調整、ダブルタップでリセット",
        })}
        accessibilityValue={{ min: minToolWidth, max: maxToolWidth, now: toolWidth }}
        accessibilityActions={[
          { name: "increment" },
          { name: "decrement" },
        ]}
        onAccessibilityAction={(event) => {
          const { actionName } = event.nativeEvent;
          if (actionName === "increment") {
            const nextWidth = Math.min(maxToolWidth, toolWidth + ACCESSIBILITY_STEP);
            if (nextWidth !== toolWidth) {
              haptics.selection();
              onCommit(nextWidth, workspaceWidth);
            }
          } else if (actionName === "decrement") {
            const nextWidth = Math.max(minToolWidth, toolWidth - ACCESSIBILITY_STEP);
            if (nextWidth !== toolWidth) {
              haptics.selection();
              onCommit(nextWidth, workspaceWidth);
            }
          }
        }}
        style={{
          position: "absolute",
          top,
          left,
          width: 24,
          height,
          alignItems: "center",
          justifyContent: "center",
          zIndex: 20,
        }}
      >
        <Animated.View
          style={[
            {
              width: 3,
              height: 36,
              borderRadius: 2,
              overflow: "hidden",
              borderWidth: dragging ? 0 : StyleSheet.hairlineWidth,
              borderColor: dragging ? "transparent" : colors.fill,
              backgroundColor: colors.fillStrong,
            },
            gripStyle,
          ]}
        >
          <Animated.View
            style={[
              StyleSheet.absoluteFill,
              {
                backgroundColor: colors.accent,
              },
              gripAccentStyle,
            ]}
          />
        </Animated.View>
      </View>
    </>
  );
}
