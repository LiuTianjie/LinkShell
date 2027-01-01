import { Pressable, View } from "react-native";
import { useStore, type StoreApi } from "zustand";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { Text } from "@/components/fixed-text";
import { COMPOSER_BUTTON_SIZE } from "@/lib/composer-layout";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { Icon } from "./icon";
import { StatusDot } from "./status";

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

interface VoiceInputBarProps {
  elapsedSeconds: number;
  levels: StoreApi<number[]>;
  canceling?: boolean;
  processing?: boolean;
  finishing?: boolean;
  hasText: boolean;
  onCancel: () => void;
  onFinish: () => void;
  onSendNow?: () => void;
  /** Optional quick demo phrases when testing on Simulator without a physical mic. */
  onInjectPhrase?: (phrase: string) => void;
}

const QUICK_VOICE_PHRASES = [
  "帮我检查一下当前改动的测试有没有通过",
  "重构刚才这个函数，保持类型安全",
  "总结一下目前完成了哪些工作",
];

/**
 * Replaces only the bottom toolbar row inside Composer while keeping the
 * TextInput mounted above it, avoiding keyboard flicker or layout jumps.
 */
export function VoiceInputBar({
  elapsedSeconds,
  levels: meter,
  canceling = false,
  processing = false,
  finishing = false,
  hasText,
  onCancel,
  onFinish,
  onSendNow,
  onInjectPhrase,
}: VoiceInputBarProps) {
  const { pick } = useLocale();
  const levels = useStore(meter);
  return (
    <Animated.View
      entering={FadeIn.duration(180)}
      exiting={FadeOut.duration(140)}
      style={{ gap: 6, paddingTop: 2 }}
    >
      {__DEV__ && onInjectPhrase ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 4 }}>
          {QUICK_VOICE_PHRASES.map((phrase) => (
            <Pressable
              key={phrase}
              accessibilityRole="button"
              accessibilityLabel={`模拟语音：${phrase}`}
              onPress={() => onInjectPhrase(phrase)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: radius.chip,
                borderCurve: "continuous",
                backgroundColor: colors.fill,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <Icon sf="mic" md="mic" size={11} color={colors.secondaryLabel} />
              <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel }]}>
                “{phrase.slice(0, 12)}…”
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: 44,
          paddingHorizontal: 4,
        }}
      >
        <Pressable
          onPress={onCancel}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "取消语音输入", en: "Cancel voice input", ja: "音声入力をキャンセル" })}
          hitSlop={6}
          style={({ pressed }) => ({
            width: COMPOSER_BUTTON_SIZE,
            height: COMPOSER_BUTTON_SIZE,
            borderRadius: COMPOSER_BUTTON_SIZE / 2,
            backgroundColor: canceling ? colors.danger : colors.fill,
            opacity: pressed ? 0.6 : 1,
            alignItems: "center",
            justifyContent: "center",
          })}
        >
          <Icon sf="xmark" md="close" size={16} color={canceling ? colors.onAccent : colors.secondaryLabel} weight="bold" />
        </Pressable>

        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            height: COMPOSER_BUTTON_SIZE,
            paddingHorizontal: 12,
            borderRadius: COMPOSER_BUTTON_SIZE / 2,
            backgroundColor: canceling ? colors.dangerSoft : colors.accentSoft,
          }}
        >
          {/* A hint takes the dot and timer's room: beside them it got ~28pt at 320pt and wrapped inside the capsule. */}
          {processing || canceling ? null : (
            <>
              <StatusDot color={colors.accent} />
              <Text style={[type.caption, { fontWeight: "600", color: colors.accent, fontVariant: ["tabular-nums"], minWidth: 32 }]}>
                {formatDuration(elapsedSeconds)}
              </Text>
            </>
          )}

          {processing ? (
            <Text accessibilityLiveRegion="polite" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75} style={[type.caption, { flex: 1, color: colors.secondaryLabel, textAlign: "center" }]}>{finishing ? pick({ zh: "正在校正…", en: "Refining…", ja: "修正中…" }) : pick({ zh: "准备听写…", en: "Starting…", ja: "準備中…" })}</Text>
          ) : canceling ? (
            <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75} style={[type.caption, { flex: 1, color: colors.danger, fontWeight: "600", textAlign: "center" }]}>
              {pick({ zh: "松开手指取消录音", en: "Release to cancel", ja: "指を離すとキャンセル" })}
            </Text>
          ) : (
            <View
              accessibilityLabel={pick({ zh: "正在聆听语音波形", en: "Listening", ja: "音声を聞き取り中" })}
              style={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                height: 24,
                gap: 2,
              }}
            >
              {levels.map((level, index) => {
                const barHeight = Math.max(4, Math.round(level * 22));
                return (
                  <View
                    key={index}
                    style={{
                      width: 3,
                      flexShrink: 1,
                      height: barHeight,
                      borderRadius: 1.5,
                      backgroundColor: colors.accent,
                      opacity: 0.45 + level * 0.55,
                    }}
                  />
                );
              })}
            </View>
          )}
        </View>

        <Pressable
          onPress={onFinish}
          disabled={processing}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "完成语音转写", en: "Finish dictation", ja: "音声入力を完了" })}
          hitSlop={6}
          style={({ pressed }) => ({
            minHeight: COMPOSER_BUTTON_SIZE,
            opacity: processing ? 0.5 : pressed ? 0.6 : 1,
            paddingHorizontal: 12,
            borderRadius: COMPOSER_BUTTON_SIZE / 2,
            backgroundColor: colors.fill,
            alignItems: "center",
            justifyContent: "center",
          })}
        >
          <Text style={[type.footnote, { color: colors.label, fontWeight: "600" }]}>{pick({ zh: "完成", en: "Done", ja: "完了" })}</Text>
        </Pressable>

        {onSendNow ? (
          <Pressable
            onPress={onSendNow}
            disabled={!hasText || processing}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "结束录音并发送", en: "Stop and send", ja: "録音を終えて送信" })}
            hitSlop={6}
            style={({ pressed }) => ({
              width: COMPOSER_BUTTON_SIZE,
              height: COMPOSER_BUTTON_SIZE,
              borderRadius: COMPOSER_BUTTON_SIZE / 2,
              backgroundColor: hasText ? colors.accentFill : colors.fillStrong,
              alignItems: "center",
              justifyContent: "center",
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Icon sf="arrow.up" md="arrow_upward" size={17} color={hasText ? colors.onAccent : colors.tertiaryLabel} weight="bold" />
          </Pressable>
        ) : null}
      </View>
    </Animated.View>
  );
}
