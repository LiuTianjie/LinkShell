import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { LiveMemoryState, LivePendingConfirm } from "@linkshell/client-core";
import type { LiveVoiceMode } from "@linkshell/wire";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { useClient } from "@/lib/client";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import {
  LIVE_BUBBLE_FADE_MS,
  LIVE_HUD_PALETTE as hudPalette,
  LIVE_MEMORY_TOAST_MS,
  detectMemoryScanCompleted,
  formatLiveBubbleText,
  formatLiveCost,
  latestLiveSubtitle,
  liveStateDotColor,
  liveStateLabel,
  recentLiveBubbles,
  shouldShowCompactPillStatus,
  shouldShowLiveEntry,
  shouldShowMemoryPrompt,
} from "@/lib/live-hud-model";
import { radius, type } from "@/theme/type";

export {
  formatLiveCost,
  latestLiveSubtitle,
  liveStateDotColor,
  liveStateLabel,
  recentLiveBubbles,
  shouldShowLiveEntry,
};

interface LiveHudProps {
  voiceMode: LiveVoiceMode;
  talking: boolean;
  fullscreen?: boolean;
  bottomInset: number;
  leftInset: number;
  rightInset: number;
  onToggleVoiceMode(): void;
  onTalkStart(): void;
  onTalkEnd(): void;
  onConfirm(confirm: LivePendingConfirm, allow: boolean): void;
  onMemoryScan?(includeBookmarks: boolean): void;
  onMemoryDismiss?(): void;
  onStop(): void;
}

/**
 * Minimal floating LinkShell Dive bottom overlay.
 * The top toolbar `Dive` button acts as the clean ON/OFF toggle (matching `mic`), and
 * the Mac desktop renders the glowing Dive orb inside the stream. Outer wrappers use
 * `pointerEvents="box-none"` (and bubbles/status chips use `pointerEvents="none"`) so
 * touches pass straight through to the remote screen surface at 0 ms.
 */
export function LiveHud({
  voiceMode,
  talking,
  fullscreen = false,
  bottomInset,
  leftInset,
  rightInset,
  onToggleVoiceMode,
  onTalkStart,
  onTalkEnd,
  onConfirm,
  onMemoryScan,
  onMemoryDismiss,
  onStop,
}: LiveHudProps) {
  // Read here, not passed down: each Dive line re-renders only the HUD, not the screen page under it.
  const live = useClient((state) => state.live);
  const { locale, pick } = useLocale();
  const bubbles = recentLiveBubbles(live.transcript, 3);
  const newest = bubbles[bubbles.length - 1];
  const newestId = newest?.id;
  const newestText = newest?.text;
  const newestFinal = newest?.final;
  const newestTs = newest?.ts;
  const [bubblesVisible, setBubblesVisible] = useState(false);
  const [includeBookmarks, setIncludeBookmarks] = useState(false);
  const [memoryToast, setMemoryToast] = useState<string | null>(null);
  const prevMemoryRef = useRef<LiveMemoryState | undefined>(live.memory);
  const memoryToastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (!newestId) {
      setBubblesVisible(false);
      return;
    }
    setBubblesVisible(true);
    if (!newestFinal) return;
    const timer = setTimeout(() => setBubblesVisible(false), LIVE_BUBBLE_FADE_MS);
    return () => clearTimeout(timer);
  }, [newestId, newestText, newestFinal, newestTs]);

  useEffect(() => {
    const doneMessage = detectMemoryScanCompleted(locale, prevMemoryRef.current, live.memory);
    prevMemoryRef.current = live.memory;
    if (doneMessage) {
      setMemoryToast(doneMessage);
      clearTimeout(memoryToastTimerRef.current);
      memoryToastTimerRef.current = setTimeout(() => setMemoryToast(null), LIVE_MEMORY_TOAST_MS);
    }
  }, [live.memory, locale]);

  useEffect(() => () => clearTimeout(memoryToastTimerRef.current), []);

  const statusText = liveStateLabel(locale, live.state, live.privacyReason, live.activity, { voiceMode, talking });
  const showPillStatus = shouldShowCompactPillStatus(live.state);
  const dotColor = liveStateDotColor(live.state, live.activity);
  const confirm = live.pendingConfirm;
  const showMemoryCard =
    !confirm &&
    live.transcript.length === 0 &&
    shouldShowMemoryPrompt(live.memory) &&
    Boolean(onMemoryScan && onMemoryDismiss);

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.host,
        {
          bottom: Math.max(bottomInset, 12) + 8,
          left: leftInset + 12,
          right: rightInset + 12,
        },
      ]}
    >
      {/* 1-Tap High-Risk Confirmation Card */}
      {confirm ? (
        <View style={styles.confirmCard}>
          <View style={styles.confirmCopy}>
            <Text style={styles.confirmTitle} numberOfLines={1}>
              {confirm.summary}
            </Text>
            <Text style={styles.confirmReason} numberOfLines={1}>
              {pick({ zh: "高风险操作确认", en: "Confirm risky action", ja: "高リスク操作の確認" })}
            </Text>
          </View>
          <View style={styles.confirmActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: "拒绝操作", en: "Deny action", ja: "操作を拒否" })}
              onPress={() => {
                haptics.light();
                onConfirm(confirm, false);
              }}
              style={({ pressed }) => [styles.confirmBtn, styles.denyBtn, pressed && styles.pressed]}
            >
              <Text style={[styles.confirmBtnText, { color: hudPalette.text }]}>{pick({ zh: "拒绝", en: "Deny", ja: "拒否" })}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: "允许操作", en: "Allow action", ja: "操作を許可" })}
              onPress={() => {
                haptics.medium();
                onConfirm(confirm, true);
              }}
              style={({ pressed }) => [styles.confirmBtn, styles.allowBtn, pressed && styles.pressed]}
            >
              <Text style={[styles.confirmBtnText, { color: "#FFFFFF" }]}>{pick({ zh: "允许", en: "Allow", ja: "許可" })}</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Non-Blocking Dive Startup ("了解我") Opt-In Card */}
      {showMemoryCard ? (
        <View style={styles.memoryCard}>
          <View style={styles.memoryHeader}>
            <Text style={styles.memoryTitle}>{pick({ zh: "让 Dive 先了解一下你的工作台？", en: "Let Dive get to know your workspace?", ja: "Dive にワークスペースを把握させますか？" })}</Text>
            <Text style={styles.memoryDesc}>{pick({ zh: "后台扫描常用项目、软件与活跃会话（纯本机脱敏）", en: "Scans your projects, apps and active sessions in the background (on this computer, anonymized)", ja: "よく使うプロジェクト・アプリ・進行中のセッションをバックグラウンドで調べます（PC 内で匿名化）" })}</Text>
          </View>
          <View style={styles.memoryFooter}>
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: includeBookmarks }}
              accessibilityLabel={pick({ zh: "含浏览器书签", en: "Include bookmarks", ja: "ブックマークも含む" })}
              onPress={() => {
                haptics.selection();
                setIncludeBookmarks((prev) => !prev);
              }}
              style={({ pressed }) => [
                styles.bookmarkChip,
                includeBookmarks && styles.bookmarkChipActive,
                pressed && styles.pressed,
              ]}
            >
              <Icon
                sf={includeBookmarks ? "checkmark.circle.fill" : "circle"}
                md={includeBookmarks ? "check_circle" : "radio_button_unchecked"}
                size={13}
                color={includeBookmarks ? hudPalette.accent : hudPalette.secondary}
              />
              <Text style={[styles.bookmarkChipText, includeBookmarks && { color: hudPalette.text }]}>
                {pick({ zh: "含浏览器书签", en: "Include bookmarks", ja: "ブックマークも含む" })}
              </Text>
            </Pressable>
            <View style={styles.memoryActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: "暂不需要", en: "Not now", ja: "今はしない" })}
                onPress={() => {
                  haptics.light();
                  onMemoryDismiss?.();
                }}
                style={({ pressed }) => [styles.memoryBtn, styles.memorySecondaryBtn, pressed && styles.pressed]}
              >
                <Text style={[styles.memoryBtnText, { color: hudPalette.secondary }]}>{pick({ zh: "暂不需要", en: "Not now", ja: "今はしない" })}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: "后台了解我", en: "Scan in background", ja: "バックグラウンドで把握" })}
                onPress={() => {
                  haptics.medium();
                  onMemoryScan?.(includeBookmarks);
                }}
                style={({ pressed }) => [styles.memoryBtn, styles.memoryPrimaryBtn, pressed && styles.pressed]}
              >
                <Text style={[styles.memoryBtnText, { color: "#FFFFFF" }]}>{pick({ zh: "后台了解我", en: "Scan", ja: "把握する" })}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}

      {/* Subtle Scanning Chip / 4s Completion Toast */}
      {!confirm && !showMemoryCard && live.memory?.scanning ? (
        <View pointerEvents="none" style={styles.memoryStatusChip}>
          <View style={[styles.statusDot, { backgroundColor: hudPalette.accent }]} />
          <Text style={styles.memoryStatusText} numberOfLines={1}>
            {pick({ zh: "正在后台了解工作台…", en: "Learning your workspace…", ja: "ワークスペースを把握中…" })}
          </Text>
        </View>
      ) : !confirm && !showMemoryCard && memoryToast ? (
        <View pointerEvents="none" style={styles.memoryStatusChip}>
          <View style={[styles.statusDot, { backgroundColor: hudPalette.ok }]} />
          <Text style={styles.memoryStatusText} numberOfLines={1}>
            {memoryToast}
          </Text>
        </View>
      ) : null}

      {/* Translucent Click-Through Mini Conversation Bubble Stack */}
      {bubblesVisible && bubbles.length > 0 && !confirm ? (
        <View pointerEvents="none" style={styles.bubbleStack}>
          {bubbles.map((entry) => {
            if (entry.role === "action") {
              return (
                <View key={entry.id} style={styles.actionBubble}>
                  <Text numberOfLines={1} style={styles.actionBubbleText}>
                    {formatLiveBubbleText(locale, entry)}
                  </Text>
                </View>
              );
            }
            const isUser = entry.role === "user";
            return (
              <View
                key={entry.id}
                style={[styles.chatBubble, isUser ? styles.userBubble : styles.assistantBubble]}
              >
                <Text numberOfLines={2} style={styles.chatBubbleText}>
                  {formatLiveBubbleText(locale, entry)}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}

      {/* Featherweight Bottom Dive Voice Pill */}
      <View style={styles.pill}>
        <View style={styles.statusCluster}>
          {/* A solid dot, as everywhere: the colour and the label say what Dive is doing (no pulsing). */}
          <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
          {showPillStatus ? (
            <Text style={styles.statusText} numberOfLines={1}>
              {statusText}
            </Text>
          ) : null}
        </View>

        {voiceMode === "ptt" ? (
          <View style={styles.voiceGroup}>
            {/* Hold-to-talk button with generous pressRetentionOffset and NO onLongPress conflict */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={talking ? pick({ zh: "松开发送", en: "Release to send", ja: "離して送信" }) : pick({ zh: "按住说话", en: "Hold to talk", ja: "押して話す" })}
              pressRetentionOffset={{ top: 40, left: 40, right: 40, bottom: 40 }}
              onPressIn={() => {
                haptics.light();
                onTalkStart();
              }}
              onPressOut={() => {
                onTalkEnd();
              }}
              style={[styles.micBtn, talking && styles.micBtnTalking]}
            >
              <Icon
                sf={talking ? "mic.fill" : "hand.tap.fill"}
                md={talking ? "mic" : "touch_app"}
                size={14}
                color={talking ? hudPalette.accent : hudPalette.secondary}
              />
              <Text style={[styles.micLabel, talking && { color: hudPalette.text }]}>
                {talking ? pick({ zh: "说话中", en: "Talking", ja: "発話中" }) : pick({ zh: "按住说", en: "Hold", ja: "長押し" })}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: "切换免提模式", en: "Switch to hands-free", ja: "ハンズフリーに切替" })}
              onPress={() => {
                haptics.selection();
                onToggleVoiceMode();
              }}
              style={({ pressed }) => [styles.voiceSwitchBtn, pressed && styles.pressed]}
            >
              <Icon sf="waveform" md="graphic_eq" size={13} color={hudPalette.secondary} />
            </Pressable>
          </View>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "免提通话，轻点切换按住说话", en: "Hands-free. Tap to switch to hold to talk", ja: "ハンズフリー。タップで長押し通話に切替" })}
            onPress={() => {
              haptics.selection();
              onToggleVoiceMode();
            }}
            style={({ pressed }) => [styles.micBtn, styles.micBtnHandsfree, pressed && styles.pressed]}
          >
            <Icon sf="waveform" md="graphic_eq" size={14} color={hudPalette.accent} />
            <Text style={[styles.micLabel, { color: hudPalette.text }]}>{pick({ zh: "免提", en: "Hands-free", ja: "ハンズフリー" })}</Text>
          </Pressable>
        )}

        <Text style={styles.costText} numberOfLines={1}>
          {formatLiveCost(live.usage?.estimatedUsd)}
        </Text>

        {/* Only show stop inside pill when fullscreen hides the top toolbar Dive toggle */}
        {fullscreen ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "停止 Dive", en: "Stop Dive", ja: "Dive を停止" })}
            onPressIn={() => {
              haptics.medium();
              onStop();
            }}
            style={({ pressed }) => [styles.stopBtn, pressed && styles.pressed]}
          >
            <Icon sf="stop.fill" md="stop" size={12} color={hudPalette.danger} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  host: {
    position: "absolute",
    alignItems: "center",
    gap: 8,
  },
  pressed: {
    opacity: 0.6,
  },
  confirmCard: {
    maxWidth: 340,
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radius.card,
    backgroundColor: hudPalette.surfaceRaised,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: hudPalette.waiting,
  },
  confirmCopy: {
    flex: 1,
    gap: 2,
  },
  confirmTitle: {
    ...type.footnote,
    fontWeight: "600",
    color: hudPalette.text,
  },
  confirmReason: {
    ...type.caption,
    color: hudPalette.waiting,
  },
  confirmActions: {
    flexDirection: "row",
    gap: 6,
  },
  confirmBtn: {
    paddingHorizontal: 12,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  denyBtn: {
    backgroundColor: "rgba(255,255,255,0.10)",
  },
  allowBtn: {
    backgroundColor: hudPalette.accentFill,
  },
  confirmBtnText: {
    ...type.caption,
    fontWeight: "600",
  },
  memoryCard: {
    maxWidth: 340,
    width: "100%",
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: radius.card,
    backgroundColor: hudPalette.surfaceRaised,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: hudPalette.border,
    gap: 10,
  },
  memoryHeader: {
    gap: 3,
  },
  memoryTitle: {
    ...type.footnote,
    fontWeight: "600",
    color: hudPalette.text,
  },
  memoryDesc: {
    ...type.caption,
    color: hudPalette.secondary,
  },
  memoryFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  bookmarkChip: {
    height: 28,
    paddingHorizontal: 8,
    borderRadius: radius.chip,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: "rgba(255,255,255,0.06)",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: hudPalette.border,
  },
  bookmarkChipActive: {
    backgroundColor: hudPalette.accentSoft,
    borderColor: hudPalette.accent,
  },
  bookmarkChipText: {
    ...type.caption,
    fontWeight: "500",
    color: hudPalette.secondary,
  },
  memoryActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginLeft: "auto",
  },
  memoryBtn: {
    height: 28,
    paddingHorizontal: 11,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  memorySecondaryBtn: {
    backgroundColor: "rgba(255,255,255,0.08)",
  },
  memoryPrimaryBtn: {
    backgroundColor: hudPalette.accentFill,
  },
  memoryBtnText: {
    ...type.caption,
    fontWeight: "600",
  },
  memoryStatusChip: {
    maxWidth: 320,
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: hudPalette.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: hudPalette.border,
  },
  memoryStatusText: {
    ...type.caption,
    fontWeight: "500",
    color: hudPalette.text,
  },
  bubbleStack: {
    width: "100%",
    maxWidth: 320,
    gap: 5,
  },
  chatBubble: {
    maxWidth: "88%",
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
  },
  userBubble: {
    alignSelf: "flex-end",
    backgroundColor: "rgba(82,99,232,0.28)",
    borderColor: "rgba(141,155,255,0.42)",
  },
  assistantBubble: {
    alignSelf: "flex-start",
    backgroundColor: hudPalette.surface,
    borderColor: hudPalette.border,
  },
  chatBubbleText: {
    ...type.caption,
    color: hudPalette.text,
  },
  actionBubble: {
    alignSelf: "center",
    maxWidth: "92%",
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: radius.chip,
    backgroundColor: "rgba(28,28,30,0.72)",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(255,255,255,0.08)",
  },
  actionBubbleText: {
    ...type.caption,
    color: hudPalette.secondary,
  },
  pill: {
    // A longer status label (en, ja) shortens itself instead of pushing the stop button off the edge.
    maxWidth: "100%",
    height: 34,
    borderRadius: 17,
    paddingLeft: 10,
    paddingRight: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: hudPalette.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: hudPalette.border,
  },
  statusCluster: {
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  statusText: {
    ...type.caption,
    flexShrink: 1,
    fontWeight: "600",
    color: hudPalette.text,
  },
  voiceGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  voiceSwitchBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: "rgba(255,255,255,0.06)",
    alignItems: "center",
    justifyContent: "center",
  },
  micBtn: {
    height: 24,
    paddingHorizontal: 9,
    borderRadius: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: "rgba(255,255,255,0.06)",
  },
  micBtnHandsfree: {
    backgroundColor: hudPalette.accentSoft,
  },
  micBtnTalking: {
    backgroundColor: hudPalette.accentSoft,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: hudPalette.accent,
  },
  micLabel: {
    ...type.caption,
    fontWeight: "500",
    color: hudPalette.secondary,
  },
  costText: {
    ...type.caption,
    color: hudPalette.secondary,
    fontVariant: ["tabular-nums"],
  },
  stopBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: hudPalette.dangerSoft,
    alignItems: "center",
    justifyContent: "center",
  },
});
