import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import type { ScreenMicMode, ScreenMicStatus } from "@linkshell/wire";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { haptics } from "@/lib/haptics";

interface ScreenMicDockProps {
  status: ScreenMicStatus | null;
  mode: ScreenMicMode;
  talking: boolean;
  level: number;
  bottomInset: number;
  onTalkStart: () => void;
  onTalkEnd: () => void;
  onToggleMode: () => void;
  onInstall: () => void;
  onClose: () => void;
}

/**
 * Floating dark-glass phone microphone bar rendered above the native Metal screen surface.
 * Defaults to Push-to-Talk (with automatic downlink ducking) and switches cleanly to Hands-Free
 * with hardware VoiceProcessingIO / Android VOICE_COMMUNICATION AEC.
 */
export function ScreenMicDock({
  status,
  mode,
  talking,
  level,
  bottomInset,
  onTalkStart,
  onTalkEnd,
  onToggleMode,
  onInstall,
  onClose,
}: ScreenMicDockProps) {
  const installed = status?.installed === true;
  const installing = status?.installing === true;
  const live = installed && (mode === "handsfree" || talking);
  const clampedLevel = Math.max(0, Math.min(1, level));
  const dotScale = live ? 1 + clampedLevel * 0.75 : 1;

  return (
    <View pointerEvents="box-none" style={[styles.wrap, { bottom: Math.max(18, bottomInset + 14) }]}>
      <View style={styles.dock}>
        {!installed ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="在电脑安装虚拟麦克风驱动"
            disabled={installing}
            onPress={() => {
              haptics.medium();
              onInstall();
            }}
            style={({ pressed }) => [
              styles.mainPill,
              styles.installPill,
              pressed && !installing ? styles.pressed : null,
            ]}
          >
            {installing ? (
              <ActivityIndicator size="small" color="#ffffff" />
            ) : (
              <Icon sf="mic.fill" md="mic" size={16} color="#ffffff" />
            )}
            <Text style={styles.installText} numberOfLines={1}>
              {installing ? "请在电脑授权安装…" : "在电脑安装虚拟麦驱动"}
            </Text>
          </Pressable>
        ) : mode === "ptt" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="按住说话"
            onPressIn={() => {
              haptics.medium();
              onTalkStart();
            }}
            onPressOut={() => {
              haptics.light();
              onTalkEnd();
            }}
            style={[styles.mainPill, talking ? styles.livePill : styles.idlePill]}
          >
            <View
              style={[
                styles.dot,
                talking ? styles.dotLive : styles.dotIdle,
                { transform: [{ scale: dotScale }] },
              ]}
            />
            <Icon
              sf={talking ? "mic.fill" : "mic"}
              md={talking ? "mic" : "mic_none"}
              size={16}
              color={talking ? "#052e16" : "#ffffff"}
            />
            <Text style={[styles.mainText, talking ? styles.liveText : null]} numberOfLines={1}>
              {talking ? "正在说话…" : "按住说话"}
            </Text>
          </Pressable>
        ) : (
          <View style={[styles.mainPill, styles.livePill]}>
            <View
              style={[
                styles.dot,
                styles.dotLive,
                { transform: [{ scale: dotScale }] },
              ]}
            />
            <Icon sf="waveform" md="graphic_eq" size={16} color="#052e16" />
            <Text style={[styles.mainText, styles.liveText]} numberOfLines={1}>
              自由麦 · 可直接说话
            </Text>
          </View>
        )}

        {installed ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={mode === "ptt" ? "切换为自由麦模式" : "切换为按住说话模式"}
            onPress={() => {
              haptics.selection();
              onToggleMode();
            }}
            style={({ pressed }) => [
              styles.secondaryPill,
              mode === "handsfree" ? styles.secondaryPillActive : null,
              pressed ? styles.pressed : null,
            ]}
          >
            <Text
              style={[
                styles.secondaryText,
                mode === "handsfree" ? styles.secondaryTextActive : null,
              ]}
              numberOfLines={1}
            >
              {mode === "ptt" ? "自由麦" : "按住说"}
            </Text>
          </Pressable>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭手机麦克风"
          onPress={() => {
            haptics.light();
            onClose();
          }}
          style={({ pressed }) => [styles.closePill, pressed ? styles.pressed : null]}
        >
          <Icon sf="xmark" md="close" size={15} color="rgba(255,255,255,0.88)" />
        </Pressable>
      </View>
      {status?.error ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText} numberOfLines={2}>
            {status.error}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: "absolute",
    left: 12,
    right: 12,
    alignItems: "center",
    zIndex: 20,
  },
  dock: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    padding: 5,
    borderRadius: 28,
    backgroundColor: "rgba(28, 28, 32, 0.88)",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(255, 255, 255, 0.18)",
    shadowColor: "#000000",
    shadowOpacity: 0.42,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 10,
  },
  mainPill: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
    minHeight: 40,
    paddingHorizontal: 16,
    borderRadius: 22,
  },
  idlePill: {
    backgroundColor: "rgba(255, 255, 255, 0.14)",
  },
  livePill: {
    backgroundColor: "#4cc38a",
  },
  installPill: {
    backgroundColor: "#5263e8",
  },
  mainText: {
    color: "#ffffff",
    fontSize: 14,
    fontWeight: "600",
  },
  liveText: {
    color: "#052e16",
  },
  installText: {
    color: "#ffffff",
    fontSize: 14,
    fontWeight: "600",
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  dotIdle: {
    backgroundColor: "rgba(255, 255, 255, 0.55)",
  },
  dotLive: {
    backgroundColor: "#052e16",
  },
  secondaryPill: {
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(255, 255, 255, 0.10)",
  },
  secondaryPillActive: {
    backgroundColor: "#ffffff",
  },
  secondaryText: {
    color: "rgba(255, 255, 255, 0.9)",
    fontSize: 13,
    fontWeight: "500",
  },
  secondaryTextActive: {
    color: "#111111",
    fontWeight: "600",
  },
  closePill: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(255, 255, 255, 0.10)",
  },
  pressed: {
    opacity: 0.78,
  },
  errorBanner: {
    marginTop: 8,
    maxWidth: 320,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 12,
    backgroundColor: "rgba(200, 50, 47, 0.9)",
  },
  errorText: {
    color: "#ffffff",
    fontSize: 12,
    textAlign: "center",
  },
});
