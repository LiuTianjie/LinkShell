import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, AppState, Switch, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { usePageInsets } from "@/components/adaptive-page";
import { Button } from "@/components/button";
import { Text, TextInput } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { SettingsRow, SettingsSection } from "@/components/settings-list";
import { SheetHeader } from "@/components/sheet-header";
import { useClient, useConnection } from "@/lib/client";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import {
  clearDesktopUnlockPassword,
  detectDeviceAuthKind,
  markDesktopJustUnlocked,
  saveDesktopUnlockPassword,
  setDesktopUnlockAutoPrompt,
  useDesktopUnlockStore,
  type DeviceAuthKind,
} from "@/lib/desktop-unlock";
import { describeLockUnavailableReason, deviceAuthKindLabel } from "@/lib/desktop-unlock-policy";
import { haptics } from "@/lib/haptics";
import { describeActionError, useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { listLayout, radius, type } from "@/theme/type";

/**
 * Configures the saved OS login password for the active computer so remote desktop can
 * automatically prompt the phone's configured unlock method on the computer's lock screen.
 * Refuses to enable auto-unlock if the phone itself has no lock method configured.
 */
export function DesktopUnlockScreen() {
  const insets = usePageInsets();
  const { pick } = useLocale();
  const params = useLocalSearchParams<{ unlockNow?: string }>();
  const unlockNow = params.unlockNow === "1";
  const { computer, link } = useConnection();
  const names = useComputerNames((state) => state.names);
  const machine = useClient((state) => state.machine);
  const status = useClient((state) => state.status);
  const meta = useDesktopUnlockStore((state) => state.entries[computer.key]);
  const configured = Boolean(meta?.configured);
  const autoPrompt = meta ? meta.autoPrompt : true;

  const [deviceAuthKind, setDeviceAuthKind] = useState<DeviceAuthKind>("passcode");
  const [authChecked, setAuthChecked] = useState(false);
  const [password, setPassword] = useState("");
  const [nextAutoPrompt, setNextAutoPrompt] = useState(autoPrompt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setNextAutoPrompt(meta ? meta.autoPrompt : true);
  }, [meta]);

  useEffect(() => {
    let alive = true;
    const refreshAuth = () => {
      void detectDeviceAuthKind().then((kind) => {
        if (!alive) return;
        setDeviceAuthKind(kind);
        setAuthChecked(true);
      });
    };
    refreshAuth();
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") refreshAuth();
    });
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);

  const name = computerDisplayName(computer, names);
  const noDeviceLock = authChecked && deviceAuthKind === "none";
  const authName = pick(deviceAuthKindLabel(deviceAuthKind));
  const authIcon =
    deviceAuthKind === "face_id" || deviceAuthKind === "face"
      ? ({ sf: "faceid", md: "face" } as const)
      : deviceAuthKind === "touch_id" || deviceAuthKind === "fingerprint" || deviceAuthKind === "biometric"
        ? ({ sf: "touchid", md: "fingerprint" } as const)
        : deviceAuthKind === "iris"
          ? ({ sf: "eye", md: "visibility" } as const)
          : ({ sf: "lock.open", md: "lock_open" } as const);

  const handleToggleAutoPrompt = (value: boolean) => {
    setNextAutoPrompt(value);
    if (configured) {
      haptics.selection();
      setDesktopUnlockAutoPrompt(computer.key, value);
    }
  };

  const handleSave = async () => {
    if (!password || busy || noDeviceLock) return;
    setBusy(true);
    setError("");
    try {
      const currentKind = await detectDeviceAuthKind();
      setDeviceAuthKind(currentKind);
      setAuthChecked(true);
      if (currentKind === "none") {
        haptics.error();
        setError(
          pick({
            zh: "请先在手机系统设置中配置解锁方式（面容、指纹或锁屏密码），否则仅支持手动输入。",
            en: "Set up a phone lock (biometrics or passcode) in system settings first; otherwise enter passwords manually.",
            ja: "先に端末の設定でロック解除方法を設定してください。未設定の場合は手動入力のみ利用できます。",
          }),
        );
        return;
      }

      if (unlockNow && status === "online") {
        // Verify the password unlocks the remote OS BEFORE persisting it to Keychain.
        const result = await link.call("screen.unlockDesktop", { password }, 15_000);
        if (!result.unlocked) {
          haptics.error();
          setError(
            result.message ||
              pick(describeLockUnavailableReason(result.reason ?? "still_locked", machine?.platform)),
          );
          return;
        }
        await saveDesktopUnlockPassword(computer.key, password, { autoPrompt: nextAutoPrompt });
        markDesktopJustUnlocked(computer.key);
        haptics.success();
        setPassword("");
        router.back();
        return;
      }
      await saveDesktopUnlockPassword(computer.key, password, { autoPrompt: nextAutoPrompt });
      haptics.success();
      setPassword("");
      router.back();
    } catch (reason) {
      haptics.error();
      setError(describeActionError(reason));
    } finally {
      setBusy(false);
    }
  };

  const handleClear = () => {
    Alert.alert(
      pick({ zh: "删除已保存的密码？", en: "Remove saved password?", ja: "保存済みパスワードを削除しますか？" }),
      pick({
        zh: `删除后，进入 ${name} 的锁屏页时将不再自动唤起手机解锁。`,
        en: `After removing it, LinkShell will no longer prompt to auto-unlock ${name}'s lock screen.`,
        ja: `削除すると、${name} のロック画面での自動解除は行われなくなります。`,
      }),
      [
        { text: pick({ zh: "取消", en: "Cancel", ja: "キャンセル" }), style: "cancel" },
        {
          text: pick({ zh: "删除", en: "Remove", ja: "削除" }),
          style: "destructive",
          onPress: () => {
            void clearDesktopUnlockPassword(computer.key).then(() => {
              haptics.success();
              setPassword("");
              setError("");
            });
          },
        },
      ],
    );
  };

  const saveLabel = busy
    ? unlockNow
      ? pick({ zh: "正在解锁", en: "Unlocking", ja: "解除中" })
      : pick({ zh: "正在保存", en: "Saving", ja: "保存中" })
    : unlockNow
      ? pick({ zh: "保存并解锁", en: "Save & Unlock", ja: "保存して解除" })
      : pick({ zh: "保存", en: "Save", ja: "保存" });

  return (
    <KeyboardAwareScrollView
      contentInsetAdjustmentBehavior="never"
      style={{ flex: 1, backgroundColor: colors.sheet }}
      contentContainerStyle={{
        paddingHorizontal: listLayout.inset,
        paddingTop: 16,
        paddingBottom: insets.bottom + 24,
        gap: 16,
      }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      bottomOffset={20}
    >
      <SheetHeader
        title={pick({ zh: "锁屏自动解锁", en: "Auto-Unlock Lock Screen", ja: "ロック画面の自動解除" })}
        actions={[
          {
            key: "save",
            label: saveLabel,
            icon: authIcon,
            onPress: () => void handleSave(),
            disabled: !password || busy || noDeviceLock,
            prominent: true,
          },
        ]}
      />

      {noDeviceLock ? (
        <View
          style={{
            flexDirection: "row",
            gap: listLayout.gap,
            padding: 14,
            borderRadius: radius.control,
            borderCurve: "continuous",
            backgroundColor: colors.sheetCard,
          }}
        >
          <View style={{ width: listLayout.icon, height: type.subhead.lineHeight, alignItems: "center", justifyContent: "center" }}>
            <Icon sf="exclamationmark.shield" md="gpp_maybe" size={18} color={colors.waiting} />
          </View>
          <Text style={[type.subhead, { flex: 1, color: colors.secondaryLabel }]}>
            {pick({
              zh: "当前手机尚未设置面容、指纹或锁屏密码。为了保护电脑安全，请先在手机系统设置中配置解锁方式后再启用；未配置时仅支持手动输入电脑密码。",
              en: "This phone has no biometrics or passcode configured. For security, enable a device lock in phone settings first; otherwise enter your computer password manually.",
              ja: "この端末には生体認証やパスコードが設定されていません。安全のため、先に端末設定でロック解除方法を設定してください。未設定の場合は手動入力のみ利用できます。",
            })}
          </Text>
        </View>
      ) : (
        <View style={{ flexDirection: "row", gap: listLayout.gap }}>
          <View style={{ width: listLayout.icon, height: type.subhead.lineHeight, alignItems: "center", justifyContent: "center" }}>
            <Icon sf={authIcon.sf} md={authIcon.md} size={18} color={colors.accent} />
          </View>
          <Text style={[type.subhead, { flex: 1, color: colors.secondaryLabel }]}>
            {pick({
              zh: `输入 ${name} 的系统登录密码。以后远程桌面检测到电脑处于锁屏页时，会自动唤起本机的${authName}完成解锁；桌面未锁屏时直接进入，不会打扰。`,
              en: `Enter ${name}'s OS login password. When remote desktop opens on the lock screen, your phone's ${authName} prompts automatically; unlocked desktops open directly.`,
              ja: `${name} の OS ログインパスワードを入力します。リモート画面がロック画面を検知すると端末の${authName}が自動で起動し、未ロック時はそのまま接続します。`,
            })}
          </Text>
        </View>
      )}

      <View
        style={{
          backgroundColor: colors.sheetCard,
          borderRadius: radius.control,
          borderCurve: "continuous",
          paddingHorizontal: 16,
          borderWidth: error ? 1 : 0,
          borderColor: colors.danger,
          opacity: noDeviceLock ? 0.5 : 1,
        }}
      >
        <TextInput
          value={password}
          onChangeText={(text) => {
            setPassword(text);
            setError("");
          }}
          autoFocus={!noDeviceLock && (!configured || unlockNow)}
          secureTextEntry
          textContentType="password"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel={pick({ zh: "电脑系统密码", en: "Computer login password", ja: "PC ログインパスワード" })}
          placeholder={
            configured
              ? pick({ zh: "输入新密码以更新", en: "Enter new password to update", ja: "新しいパスワードを入力" })
              : pick({ zh: "电脑系统登录密码 / PIN", en: "Computer login password / PIN", ja: "OS ログインパスワード / PIN" })
          }
          placeholderTextColor={colors.placeholder as string}
          returnKeyType="go"
          onSubmitEditing={() => void handleSave()}
          maxLength={256}
          editable={!busy && !noDeviceLock}
          style={[type.body, { minHeight: 50, color: colors.label, paddingVertical: 13 }]}
        />
      </View>

      {error ? (
        <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.danger }]}>
          {error}
        </Text>
      ) : null}

      {!noDeviceLock ? (
        <SettingsSection>
          <SettingsRow
            icon={authIcon}
            title={pick({
              zh: `锁屏页自动唤起${authName}`,
              en: `Auto-prompt ${authName} on lock screen`,
              ja: `ロック画面で${authName}を自動起動`,
            })}
            detail={pick({
              zh: "关闭后仍可在锁屏页轻点悬浮按钮手动解锁。",
              en: "When off, you can still tap the lock-screen button to unlock manually.",
              ja: "オフにしても、ロック画面上のボタンから手動で解除できます。",
            })}
            accessory={
              <Switch
                accessibilityLabel={pick({
                  zh: `锁屏页自动唤起${authName}`,
                  en: `Auto-prompt ${authName} on lock screen`,
                  ja: `ロック画面で${authName}を自動起動`,
                })}
                value={nextAutoPrompt}
                onValueChange={handleToggleAutoPrompt}
                trackColor={{ true: colors.accentFill }}
              />
            }
          />
        </SettingsSection>
      ) : null}

      <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
        {pick({
          zh: "密码仅加密保存在本机安全存储中（不随云端备份），验证手机身份后通过端到端加密通道直接输入到电脑，不会写入剪贴板或保存到电脑。",
          en: "Stored encrypted only in this device's Keychain/Keystore (never backed up to cloud). Sent over the end-to-end encrypted channel after device authentication without touching the clipboard.",
          ja: "パスワードはこの端末の安全ストレージのみに暗号化保存されます。端末認証後に E2E 暗号化通信で直接入力され、クリップボードや PC 側には保存されません。",
        })}
      </Text>

      <Text style={[type.footnote, { color: colors.tertiaryLabel }]}>
        {pick({
          zh: "支持 Windows（需开启系统控制服务）、macOS 与 Linux；具体解锁方式由当前手机已配置的生物识别或锁屏密码决定。",
          en: "Supports Windows (with System Control Service), macOS, and Linux. Uses whichever biometric or passcode unlock method is configured on this phone.",
          ja: "Windows（システム制御サービス有効時）・macOS・Linux に対応します。解除方法は端末に設定された生体認証またはパスコードに従います。",
        })}
      </Text>

      {configured ? (
        <View style={{ paddingTop: 4 }}>
          <Button
            title={pick({ zh: "删除已保存的密码", en: "Remove Saved Password", ja: "保存済みパスワードを削除" })}
            variant="destructive"
            onPress={handleClear}
            disabled={busy}
          />
        </View>
      ) : null}
    </KeyboardAwareScrollView>
  );
}
