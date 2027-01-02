import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import type { ScreenLockState } from "@linkshell/wire";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import {
  describeLockUnavailableReason,
  deviceAuthKindLabel,
  type DeviceAuthKind,
} from "@/lib/desktop-unlock-policy";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { type } from "@/theme/type";

export interface DesktopUnlockBannerProps {
  topInset: number;
  leftInset: number;
  rightInset: number;
  lockState: ScreenLockState | null;
  configured: boolean;
  deviceAuthKind: DeviceAuthKind;
  unlocking: boolean;
  justUnlocked: boolean;
  errorMessage: string | null;
  dismissed: boolean;
  onUnlock(): void;
  onConfigure(): void;
  onDismiss(): void;
}

function authGlyph(kind: DeviceAuthKind) {
  if (kind === "face_id" || kind === "face") return { sf: "faceid" as const, md: "face" as const };
  if (kind === "touch_id" || kind === "fingerprint" || kind === "biometric") {
    return { sf: "touchid" as const, md: "fingerprint" as const };
  }
  if (kind === "iris") return { sf: "eye" as const, md: "visibility" as const };
  return { sf: "lock.open.fill" as const, md: "lock_open" as const };
}

/**
 * Floating translucent dark-glass pill rendered over the remote desktop ONLY when the remote
 * OS is on its login/lock screen (or briefly after unlocking). Completely invisible on an unlocked desktop.
 */
export function DesktopUnlockBanner({
  topInset,
  leftInset,
  rightInset,
  lockState,
  configured,
  deviceAuthKind,
  unlocking,
  justUnlocked,
  errorMessage,
  dismissed,
  onUnlock,
  onConfigure,
  onDismiss,
}: DesktopUnlockBannerProps) {
  const { pick } = useLocale();

  if (justUnlocked) {
    return (
      <View
        pointerEvents="box-none"
        style={[styles.container, { top: topInset + 10, left: leftInset + 16, right: rightInset + 16 }]}
      >
        <View style={[styles.pill, styles.pillSuccess]}>
          <Icon sf="checkmark.circle.fill" md="check_circle" size={16} color="#34d399" />
          <Text numberOfLines={1} style={[type.footnote, styles.title]}>
            {pick({ zh: "电脑已解锁", en: "Computer unlocked", ja: "ロックを解除しました" })}
          </Text>
        </View>
      </View>
    );
  }

  if (!lockState?.locked || dismissed) return null;

  // Phone has no unlock method configured at all: stay out of the way so the user types manually
  // (or show a quiet notice only if a password was previously saved before removing device lock).
  if (deviceAuthKind === "none") {
    if (!configured) return null;
    return (
      <View
        pointerEvents="box-none"
        style={[styles.container, { top: topInset + 10, left: leftInset + 16, right: rightInset + 16 }]}
      >
        <View style={[styles.card, { maxWidth: 420 }]}>
          <View style={styles.row}>
            <Icon sf="lock.fill" md="lock" size={15} color="#fbbf24" />
            <Text style={[type.caption, styles.subtitle]}>
              {pick({
                zh: "手机未设置解锁方式，请手动输入电脑密码",
                en: "No phone lock is set up. Please type the computer password manually.",
                ja: "端末のロック解除方法が未設定のため、手動でパスワードを入力してください。",
              })}
            </Text>
            <Pressable
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: "关闭提示", en: "Dismiss", ja: "閉じる" })}
              onPress={() => {
                haptics.light();
                onDismiss();
              }}
              style={({ pressed }) => [styles.iconBtn, pressed && styles.pressed]}
            >
              <Icon sf="xmark" md="close" size={13} color="rgba(255,255,255,0.65)" />
            </Pressable>
          </View>
        </View>
      </View>
    );
  }

  const authName = pick(deviceAuthKindLabel(deviceAuthKind));
  const glyph = authGlyph(deviceAuthKind);

  if (unlocking) {
    return (
      <View
        pointerEvents="box-none"
        style={[styles.container, { top: topInset + 10, left: leftInset + 16, right: rightInset + 16 }]}
      >
        <View style={styles.pill}>
          <ActivityIndicator size="small" color="#ffffff" />
          <Text numberOfLines={1} style={[type.footnote, styles.title]}>
            {pick({ zh: "正在解锁电脑…", en: "Unlocking computer…", ja: "ロックを解除中…" })}
          </Text>
        </View>
      </View>
    );
  }

  if (!lockState.canUnlock) {
    const reasonText = pick(describeLockUnavailableReason(lockState.reason, lockState.platform));
    return (
      <View
        pointerEvents="box-none"
        style={[styles.container, { top: topInset + 10, left: leftInset + 16, right: rightInset + 16 }]}
      >
        <View style={[styles.card, { maxWidth: 420 }]}>
          <View style={styles.row}>
            <Icon sf="lock.fill" md="lock" size={15} color="#fbbf24" />
            <Text style={[type.caption, styles.subtitle]}>{reasonText}</Text>
            <Pressable
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: "关闭提示", en: "Dismiss", ja: "閉じる" })}
              onPress={() => {
                haptics.light();
                onDismiss();
              }}
              style={({ pressed }) => [styles.iconBtn, pressed && styles.pressed]}
            >
              <Icon sf="xmark" md="close" size={13} color="rgba(255,255,255,0.65)" />
            </Pressable>
          </View>
        </View>
      </View>
    );
  }

  if (!configured) {
    return (
      <View
        pointerEvents="box-none"
        style={[styles.container, { top: topInset + 10, left: leftInset + 16, right: rightInset + 16 }]}
      >
        <View style={styles.pill}>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              haptics.selection();
              onConfigure();
            }}
            style={({ pressed }) => [styles.mainTap, pressed && styles.pressed]}
          >
            <Icon sf={glyph.sf} md={glyph.md} size={16} color="#60a5fa" />
            <Text numberOfLines={1} style={[type.footnote, styles.title]}>
              {pick({
                zh: `检测到锁屏 · 设置${authName}自动解锁`,
                en: `Locked · Set up ${authName} unlock`,
                ja: `ロック画面 · ${authName}自動解除を設定`,
              })}
            </Text>
          </Pressable>
          <View style={styles.divider} />
          <Pressable
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "关闭提示", en: "Dismiss", ja: "閉じる" })}
            onPress={() => {
              haptics.light();
              onDismiss();
            }}
            style={({ pressed }) => [styles.iconBtn, pressed && styles.pressed]}
          >
            <Icon sf="xmark" md="close" size={13} color="rgba(255,255,255,0.65)" />
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View
      pointerEvents="box-none"
      style={[styles.container, { top: topInset + 10, left: leftInset + 16, right: rightInset + 16 }]}
    >
      <View style={[styles.card, { maxWidth: 420 }]}>
        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              haptics.selection();
              onUnlock();
            }}
            style={({ pressed }) => [styles.primaryChip, pressed && styles.pressed]}
          >
            <Icon sf={glyph.sf} md={glyph.md} size={15} color="#ffffff" />
            <Text numberOfLines={1} style={[type.footnote, styles.primaryChipText]}>
              {errorMessage
                ? pick({ zh: `重试${authName}解锁`, en: `Retry ${authName}`, ja: `${authName}で再試行` })
                : pick({ zh: `${authName}解锁电脑`, en: `Unlock with ${authName}`, ja: `${authName}で解除` })}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "修改电脑密码", en: "Edit password", ja: "パスワードを変更" })}
            onPress={() => {
              haptics.light();
              onConfigure();
            }}
            style={({ pressed }) => [styles.secondaryChip, pressed && styles.pressed]}
          >
            <Text numberOfLines={1} style={[type.caption, styles.secondaryChipText]}>
              {pick({ zh: "修改密码", en: "Edit", ja: "変更" })}
            </Text>
          </Pressable>
          <Pressable
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "关闭提示", en: "Dismiss", ja: "閉じる" })}
            onPress={() => {
              haptics.light();
              onDismiss();
            }}
            style={({ pressed }) => [styles.iconBtn, pressed && styles.pressed]}
          >
            <Icon sf="xmark" md="close" size={13} color="rgba(255,255,255,0.65)" />
          </Pressable>
        </View>
        {errorMessage ? (
          <Text style={[type.caption, styles.errorText]}>{errorMessage}</Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: "absolute",
    alignItems: "center",
    zIndex: 20,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 999,
    backgroundColor: "rgba(20, 22, 28, 0.88)",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(255, 255, 255, 0.16)",
    shadowColor: "#000000",
    shadowOpacity: 0.35,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  pillSuccess: {
    borderColor: "rgba(52, 211, 153, 0.35)",
  },
  card: {
    gap: 6,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 18,
    borderCurve: "continuous",
    backgroundColor: "rgba(20, 22, 28, 0.9)",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(255, 255, 255, 0.16)",
    shadowColor: "#000000",
    shadowOpacity: 0.38,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 4 },
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  mainTap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 1,
  },
  title: {
    color: "#ffffff",
    fontWeight: "600",
    flexShrink: 1,
  },
  subtitle: {
    color: "rgba(255, 255, 255, 0.85)",
    flex: 1,
  },
  errorText: {
    color: "#fca5a5",
    paddingHorizontal: 2,
  },
  primaryChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 999,
    backgroundColor: "#2563eb",
  },
  primaryChipText: {
    color: "#ffffff",
    fontWeight: "600",
  },
  secondaryChip: {
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 999,
    backgroundColor: "rgba(255, 255, 255, 0.1)",
  },
  secondaryChipText: {
    color: "rgba(255, 255, 255, 0.86)",
    fontWeight: "500",
  },
  divider: {
    width: StyleSheet.hairlineWidth,
    height: 14,
    backgroundColor: "rgba(255, 255, 255, 0.2)",
  },
  iconBtn: {
    padding: 4,
    borderRadius: 999,
  },
  pressed: {
    opacity: 0.65,
  },
});
