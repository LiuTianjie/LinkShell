import { router } from "expo-router";
import { describeActionError, useLocale } from "@/lib/locale";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { usePageInsets } from "@/components/adaptive-page";
import { Text, TextInput } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { SheetHeader } from "@/components/sheet-header";
import { useClient, useConnection } from "@/lib/client";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { haptics } from "@/lib/haptics";
import { colors } from "@/theme/colors";
import { listLayout, radius, type } from "@/theme/type";

/** Asks for the current computer's access password (its status is `locked`). */
export function UnlockScreen() {
  const insets = usePageInsets();
  const { pick } = useLocale();
  const { computer } = useConnection();
  const names = useComputerNames((state) => state.names);
  const status = useClient((state) => state.status);
  const unlock = useClient((state) => state.unlock);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const name = computerDisplayName(computer, names);

  // Unlocked (here, or by a saved token on reconnect), or switched away: nothing left to ask.
  useEffect(() => {
    if (status === "online") router.back();
  }, [status]);

  const submit = async () => {
    if (!password || busy) return;
    setBusy(true);
    setError("");
    try {
      await unlock(password);
      haptics.success();
    } catch (reason) {
      haptics.error();
      // A wrong password and "too many tries" come from the computer in its own words.
      setError(describeActionError(reason));
      setPassword("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAwareScrollView contentInsetAdjustmentBehavior="never" style={{ flex: 1, backgroundColor: colors.sheet }} contentContainerStyle={{ paddingHorizontal: listLayout.inset, paddingTop: 16, paddingBottom: insets.bottom + 24, gap: 14 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" bottomOffset={20}>
      <SheetHeader title={pick({ zh: "访问密码", en: "Access Password", ja: "アクセスパスワード" })} actions={[{ key: "unlock", label: busy ? pick({ zh: "正在解锁", en: "Unlocking", ja: "解除中" }) : pick({ zh: "解锁", en: "Unlock", ja: "解除" }), icon: { sf: "lock.open", md: "lock_open" }, onPress: () => void submit(), disabled: !password || busy || status !== "locked", prominent: true }]} />
      <View style={{ flexDirection: "row", gap: listLayout.gap }}>
        {/* As tall as the first line, so the lock sits on it when the sentence wraps. */}
        <View style={{ width: listLayout.icon, height: type.subhead.lineHeight, alignItems: "center", justifyContent: "center" }}>
          <Icon sf="lock.fill" md="lock" size={16} color={colors.secondaryLabel} />
        </View>
        <Text style={[type.subhead, { flex: 1, color: colors.secondaryLabel }]}>{pick({ zh: `${name} 设置了访问密码，输入后继续。`, en: `${name} has an access password. Enter it to continue.`, ja: `${name} にはアクセスパスワードがあります。入力して続行してください。` })}</Text>
      </View>
      <View style={{ backgroundColor: colors.sheetCard, borderRadius: radius.control, borderCurve: "continuous", paddingHorizontal: 16, borderWidth: error ? 1 : 0, borderColor: colors.danger }}>
        <TextInput value={password} onChangeText={(text) => { setPassword(text); setError(""); }} autoFocus secureTextEntry
          textContentType="password" autoComplete="current-password" autoCapitalize="none" autoCorrect={false}
          accessibilityLabel={pick({ zh: "访问密码", en: "Access password", ja: "アクセスパスワード" })} placeholder={pick({ zh: "访问密码", en: "Access password", ja: "アクセスパスワード" })} placeholderTextColor={colors.placeholder as string}
          returnKeyType="go" onSubmitEditing={() => void submit()} maxLength={128} editable={!busy}
          style={[type.body, { minHeight: 50, color: colors.label, paddingVertical: 13 }]} />
      </View>
      {error ? <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.danger }]}>{error}</Text> : null}
      <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "密码在那台电脑上设置。解锁后这台手机会记住 7 天，期间重新连接不用再输。", en: "The password is set on that computer. Once unlocked, this phone remembers it for 7 days, so reconnecting won't ask again.", ja: "パスワードはそのコンピュータで設定します。解除後 7 日間はこのスマホが記憶するため、再接続時に再入力は不要です。" })}</Text>
    </KeyboardAwareScrollView>
  );
}
