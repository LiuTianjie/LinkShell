import { router } from "expo-router";
import { SettingsDivider as Separator, SettingsMenu, SettingsRow, SettingsSection as Section } from "@/components/settings-list";
import { Image } from "expo-image";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Linking, Platform, Pressable, ScrollView, StyleSheet, useColorScheme, View } from "react-native";
import { Text, TextInput } from "@/components/fixed-text";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { usePageInsets } from "@/components/adaptive-page";
import Svg, { Path } from "react-native-svg";
import { Icon } from "@/components/icon";
import { ThemePicker } from "@/components/theme-picker";
import { AccountMembership } from "@/components/account-membership";
import { SIGN_UP_URL, useAccount, type OAuthProvider } from "@/lib/account";
import { checkForAndroidAppUpdate, currentAppVersion, openAndroidUpdateUrl } from "@/lib/app-update";
import { useContentWidth } from "@/lib/content-width";
import { haptics } from "@/lib/haptics";
import { MOBILE_LOCALE_OPTIONS, useLocale, type Locale } from "@/lib/locale";
import { useThemePreference } from "@/lib/theme-preference";
import { colors, palette } from "@/theme/colors";
import { listLayout, radius, type } from "@/theme/type";

// The width of a form's content on a wide screen: the settings home, its pages and the form sheets share it.
const FORM_WIDTH = 560;
const FIELD_INSET = 16;
const PROVIDER_HEIGHT = 48;
const SIGN_IN_HEIGHT = 52;

function localizedSignUpUrl(locale: Locale): string {
  return locale === "zh" ? SIGN_UP_URL : SIGN_UP_URL.replace("/zh/register", "/en/register");
}

const GITHUB_PATH =
  "M12 2C6.477 2 2 6.486 2 12.021c0 4.424 2.865 8.17 6.839 9.504.5.093.682-.217.682-.483 0-.237-.009-.866-.013-1.7-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.622.069-.609.069-.609 1.004.071 1.532 1.032 1.532 1.032.892 1.53 2.341 1.088 2.91.833.091-.647.35-1.088.636-1.339-2.22-.253-4.555-1.113-4.555-4.952 0-1.093.39-1.988 1.029-2.688-.103-.254-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.56 9.56 0 0 1 2.504.337c1.909-1.296 2.748-1.026 2.748-1.026.546 1.378.202 2.396.1 2.65.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.31.679.922.679 1.859 0 1.34-.012 2.419-.012 2.748 0 .268.18.58.688.481A10.019 10.019 0 0 0 22 12.021C22 6.486 17.523 2 12 2Z";

function ProviderMark({ provider, color }: { provider: OAuthProvider; color: string }) {
  if (provider === "github") {
    return (
      <Svg width={20} height={20} viewBox="0 0 24 24">
        <Path fill={color} d={GITHUB_PATH} />
      </Svg>
    );
  }
  return (
    <Svg width={19} height={19} viewBox="0 0 24 24">
      <Path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
      <Path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
      <Path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
      <Path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
    </Svg>
  );
}

function ProviderButton({ provider, busy, disabled, onPress }: { provider: OAuthProvider; busy: boolean; disabled: boolean; onPress: () => void }) {
  const dark = useColorScheme() === "dark";
  const github = provider === "github";
  const background = colors.card;
  // A plain string: the GitHub mark is an SVG fill.
  const foreground = (dark ? palette.dark : palette.light).label;
  const title = github ? "GitHub" : "Google";
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled, busy }}
      style={({ pressed }) => ({
        minHeight: PROVIDER_HEIGHT,
        paddingHorizontal: 14,
        paddingVertical: 11,
        borderRadius: PROVIDER_HEIGHT / 2,
        borderCurve: "continuous",
        backgroundColor: background,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.separator,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 10,
        opacity: disabled && !busy ? 0.5 : pressed ? 0.6 : 1,
      })}
    >
      {busy ? <ActivityIndicator color={foreground} /> : <ProviderMark provider={provider} color={foreground} />}
      <Text
        style={[
          type.callout,
          {
            color: foreground,
            fontWeight: "600",
            flexShrink: 1,
            textAlign: "center",
            ...(Platform.OS === "android" ? { paddingHorizontal: 2 } : null),
          },
        ]}
      >
        {title}
      </Text>
    </Pressable>
  );
}

function PreferencesSection() {
  const { locale, preference, setPreference, t, pick } = useLocale();
  const { theme, setTheme } = useThemePreference();
  return (
    <>
      <Section title={pick({ zh: "主题", en: "Theme", ja: "テーマ" })}>
        <ThemePicker selected={theme} onChange={setTheme} />
      </Section>
      <Section title={pick({ zh: "通用", en: "General", ja: "一般" })}>
        <SettingsMenu icon={{ sf: "globe", md: "language" }} title={t("locale.label")} selected={preference}
          options={MOBILE_LOCALE_OPTIONS.map(({ value, label }) => ({ value, label: label(locale) }))}
          onChange={setPreference} />
        <Separator inset={listLayout.icon + listLayout.gap} />
        <SettingsRow icon={{ sf: "mic", md: "mic" }}
          title={pick({ zh: "离线听写", en: "Offline dictation", ja: "オフライン音声入力" })}
          onPress={() => router.push("/dictation")} />
        {Platform.OS === "android" ? <AndroidUpdateRow /> : null}
      </Section>
    </>
  );
}

function AndroidUpdateRow() {
  const { t, pick } = useLocale();
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateStatusText, setUpdateStatusText] = useState<string | null>(null);
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);

  const checkAndroidUpdate = async () => {
    if (Platform.OS !== "android" || updateBusy) return;
    setUpdateBusy(true);
    try {
      const res = await checkForAndroidAppUpdate();
      if (!res.upToDate && res.latestVersion && res.downloadUrl) {
        setUpdateStatusText(t("android.updateAvailable", { version: `v${res.latestVersion}` }));
        setDownloadUrl(res.downloadUrl);
        Alert.alert(
          t("android.updateAvailable", { version: `v${res.latestVersion}` }),
          res.notes ||
            pick({
              zh: "发现新的 Android 安装包，是否前往下载？",
              en: "A new Android release is available. Open download page?",
              ja: "新しい Android 版が利用可能です。ダウンロードページを開きますか？",
            }),
          [
            { text: t("common.cancel"), style: "cancel" },
            { text: pick({ zh: "下载更新", en: "Download", ja: "ダウンロード" }), onPress: () => void openAndroidUpdateUrl(res.downloadUrl!) },
          ],
        );
      } else {
        setUpdateStatusText(`${t("android.upToDate")} (v${res.currentVersion})`);
        setDownloadUrl(null);
      }
    } catch {
      setUpdateStatusText(pick({ zh: "检查更新失败，请稍后重试", en: "Failed to check for updates", ja: "更新の確認に失敗しました" }));
    } finally {
      setUpdateBusy(false);
    }
  };

  return (
    <>
      <Separator inset={listLayout.icon + listLayout.gap} />
      <SettingsRow
        icon={{ sf: "arrow.down.circle", md: "system_update" }}
        title={t("android.checkForUpdate")}
        detail={updateStatusText ?? undefined}
        accessory={
          updateBusy ? (
            <ActivityIndicator size="small" color={colors.secondaryLabel} />
          ) : downloadUrl ? (
            <Icon sf="arrow.up.right" md="open_in_new" size={14} color={colors.accent} />
          ) : (
            <Icon sf="chevron.right" md="chevron_right" size={13} color={colors.quaternaryLabel} weight="semibold" />
          )
        }
        onPress={() => {
          if (downloadUrl) void openAndroidUpdateUrl(downloadUrl);
          else void checkAndroidUpdate();
        }}
      />
    </>
  );
}

export function SignInScreen() {
  const width = useContentWidth() - 2 * listLayout.inset;
  const insets = usePageInsets();
  const account = useAccount((s) => s.session);
  useEffect(() => {
    if (account) {
      if (router.canGoBack()) router.back();
      else router.replace("/account");
    }
  }, [account]);
  return (
    <KeyboardAwareScrollView keyboardShouldPersistTaps="handled" bottomOffset={24}
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={{ paddingHorizontal: listLayout.inset, paddingTop: 12, paddingBottom: Math.max(24, insets.bottom) }}>
      <SignInForm width={width} />
    </KeyboardAwareScrollView>
  );
}

function SignInForm({ width }: { width: number }) {
  const { locale, pick } = useLocale();
  const { fontScale } = useWindowDimensions();
  const providersInline = width >= 320 * fontScale;
  const signIn = useAccount((state) => state.signIn);
  const signInWith = useAccount((state) => state.signInWith);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [provider, setProvider] = useState<OAuthProvider | null>(null);
  const [error, setError] = useState<string | null>(null);
  const passwordRef = useRef<TextInput>(null);
  const working = busy || provider !== null;
  const ready = /\S+@\S+\.\S+/.test(email) && password.length > 0 && !working;
  const loginDisabled = !ready;

  const continueWith = async (next: OAuthProvider) => {
    if (working) return;
    haptics.selection();
    setProvider(next);
    setError(null);
    try {
      if (await signInWith(next)) haptics.success();
    } catch (reason) {
      haptics.error();
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setProvider(null);
    }
  };

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await signIn(email, password);
      haptics.success();
    } catch (reason) {
      haptics.error();
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const field = { ...type.body, color: colors.label, paddingHorizontal: FIELD_INSET, paddingVertical: 13, minHeight: 50 };
  return (
    <View style={{ gap: 24 }}>
      <View style={{ alignItems: "center", gap: 12, paddingTop: 8, paddingBottom: 12 }}>
        <Image source={require("../../assets/mark.png")} style={{ width: 72, height: 72 }} contentFit="contain" />
        <View style={{ alignItems: "center", gap: 8 }}>
          <Text style={[type.title1, { color: colors.label }]}>LinkShell</Text>
          <Text style={[type.subhead, { color: colors.secondaryLabel, textAlign: "center" }]}>
            {pick({
              zh: "电脑上的 Agent，随时跟进",
              en: "Follow, steer & approve your computer's agents anywhere",
              ja: "PC 上のエージェントをどこからでも操作・承認",
            })}
          </Text>
        </View>
      </View>
      <View style={{ gap: 12 }}>
        {/* One bounded field for the pair: a bottom rule alone left the text floating 16 pt in from where the rule began. */}
        <View style={{ borderRadius: radius.control, borderCurve: "continuous", backgroundColor: colors.card, overflow: "hidden" }}>
          <TextInput
            value={email}
            onChangeText={setEmail}
            accessibilityLabel={pick({ zh: "邮箱", en: "Email", ja: "メールアドレス" })}
            placeholder={pick({ zh: "iTool 账号邮箱", en: "iTool account email", ja: "iTool アカウントメール" })}
            placeholderTextColor={colors.placeholder as string}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            textContentType="username"
            autoComplete="email"
            returnKeyType="next"
            onSubmitEditing={() => passwordRef.current?.focus()}
            style={field}
          />
          <Separator inset={FIELD_INSET} />
          <TextInput
            ref={passwordRef}
            value={password}
            onChangeText={setPassword}
            accessibilityLabel={pick({ zh: "密码", en: "Password", ja: "パスワード" })}
            placeholder={pick({ zh: "密码", en: "Password", ja: "パスワード" })}
            placeholderTextColor={colors.placeholder as string}
            secureTextEntry
            textContentType="password"
            autoComplete="current-password"
            returnKeyType="go"
            onSubmitEditing={() => void submit()}
            style={field}
          />
        </View>
        {error ? <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.danger }]}>{error}</Text> : null}
        <Pressable
          onPress={() => void submit()}
          disabled={loginDisabled}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "使用邮箱登录", en: "Sign in with email", ja: "メールでサインイン" })}
          accessibilityState={{ disabled: loginDisabled, busy }}
          style={({ pressed }) => ({
            minHeight: SIGN_IN_HEIGHT,
            paddingHorizontal: 18,
            paddingVertical: 14,
            borderRadius: SIGN_IN_HEIGHT / 2,
            borderCurve: "continuous",
            backgroundColor: loginDisabled && !busy ? colors.fillStrong : colors.accentFill,
            alignItems: "center",
            justifyContent: "center",
            opacity: pressed ? 0.6 : 1,
          })}
        >
          {busy ? (
            <ActivityIndicator color={colors.onAccent} />
          ) : (
            <Text
              numberOfLines={1}
              style={[
                type.headline,
                {
                  width: "100%",
                  textAlign: "center",
                  color: loginDisabled ? colors.secondaryLabel : colors.onAccent,
                },
              ]}
            >
              {pick({ zh: "登录", en: "Sign in", ja: "サインイン" })}
            </Text>
          )}
        </Pressable>
      </View>
      <View style={{ gap: 12 }}>
        <Text style={[type.caption, { color: colors.secondaryLabel, textAlign: "center" }]}>
          {pick({ zh: "或使用以下方式登录", en: "Or continue with", ja: "または以下で続行" })}
        </Text>
        <View style={{ flexDirection: providersInline ? "row" : "column", gap: 10 }}>
          <View style={providersInline ? { flex: 1 } : undefined}>
            <ProviderButton provider="github" busy={provider === "github"} disabled={working} onPress={() => void continueWith("github")} />
          </View>
          <View style={providersInline ? { flex: 1 } : undefined}>
            <ProviderButton provider="google" busy={provider === "google"} disabled={working} onPress={() => void continueWith("google")} />
          </View>
        </View>
      </View>
      <Pressable
          onPress={() => void Linking.openURL(localizedSignUpUrl(locale))}
          accessibilityRole="link"
          style={{ alignSelf: "center", minHeight: 44, paddingHorizontal: 12, justifyContent: "center" }}
        >
          <Text style={[type.footnote, { color: colors.secondaryLabel, textAlign: "center" }]}>
            {pick({ zh: "还没有账号？", en: "New here? ", ja: "アカウントをお持ちでないですか？ " })}
            <Text style={{ color: colors.accent }}>
              {pick({ zh: "注册 iTool 账号", en: "Create iTool account", ja: "iTool アカウント作成" })}
            </Text>
          </Text>
      </Pressable>
    </View>
  );
}

const AVATAR = 52;

function AccountProfile({ userId, email }: { userId: string; email?: string }) {
  const { t, pick } = useLocale();
  const initial = email?.trim().slice(0, 1).toUpperCase();
  return (
    <View style={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom: 6, gap: 6, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.card }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        {/* The circle is drawn at once, with the glyph until there is a letter: nothing the account loads later changes its box. */}
        <View style={{ width: AVATAR, height: AVATAR, flexShrink: 0, borderRadius: AVATAR / 2, backgroundColor: colors.accentFill, alignItems: "center", justifyContent: "center" }}>
          {initial ? <Text style={[type.title, { color: colors.onAccent }]}>{initial}</Text>
            : <Icon sf="person.fill" md="person" size={24} color={colors.onAccent} />}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text numberOfLines={1} ellipsizeMode="middle" style={[type.headline, { color: colors.label }]}>
            {email || t("common.signedIn")}
          </Text>
          <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
            {pick({
              zh: "iTool 账号 · 自动同步电脑",
              en: "iTool Account · Auto-sync",
              ja: "iTool アカウント · 自動同期",
            })}
          </Text>
        </View>
      </View>
      <AccountMembership key={userId} userId={userId} />
    </View>
  );
}

function SignOutSection() {
  const { t, pick } = useLocale();
  return (
    <Pressable accessibilityRole="button"
      onPress={() =>
        Alert.alert(
          pick({ zh: "退出登录？", en: "Sign out?", ja: "サインアウトしますか？" }),
          pick({
            zh: "同一账号下的电脑会从列表里隐藏，配对过的电脑不受影响。",
            en: "Account-discovered computers will be hidden; paired computers stay on this device.",
            ja: "アカウント経由の PC は非表示になりますが、ペアリング済みの PC は残ります。",
          }),
          [
            { text: t("common.cancel"), style: "cancel" },
            { text: t("common.signOut"), style: "destructive", onPress: () => void useAccount.getState().signOut() },
          ],
        )
      }
      style={({ pressed }) => ({
        minHeight: SIGN_IN_HEIGHT, alignItems: "center", justifyContent: "center",
        borderRadius: SIGN_IN_HEIGHT / 2, borderCurve: "continuous", backgroundColor: pressed ? colors.fillStrong : colors.fill,
      })}>
      <Text style={[type.callout, { color: colors.danger, fontWeight: "500" }]}>
        {pick({ zh: "退出登录", en: "Sign out", ja: "サインアウト" })}
      </Text>
    </Pressable>
  );
}

export function AccountScreen() {
  useColorScheme();
  const { pick } = useLocale();
  const insets = usePageInsets();
  const account = useAccount((state) => state.session);
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={{
        width: "100%", maxWidth: FORM_WIDTH + 2 * listLayout.inset, alignSelf: "center", gap: listLayout.sectionGap,
        paddingHorizontal: listLayout.inset, paddingTop: 16, paddingBottom: Math.max(insets.bottom, 24) + 16,
      }}
    >
      {account ? (
        <AccountProfile userId={account.userId} email={account.email} />
      ) : (
        <Pressable accessibilityRole="button" onPress={() => router.push("/sign-in")}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 12, padding: 16, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.card, opacity: pressed ? 0.6 : 1 })}>
          <Image source={require("../../assets/mark.png")} style={{ width: 48, height: 48 }} contentFit="contain" />
          <View style={{ flex: 1, gap: 3 }}>
            <Text style={[type.headline, { color: colors.label }]}>{pick({ zh: "登录 LinkShell", en: "Sign in to LinkShell", ja: "LinkShell にサインイン" })}</Text>
            <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "同步同一账号下的电脑", en: "Sync computers on your account", ja: "アカウントの PC を同期" })}</Text>
          </View>
          <Icon sf="chevron.right" md="chevron_right" size={13} color={colors.quaternaryLabel} weight="semibold" />
        </Pressable>
      )}
      <PreferencesSection />
      <View style={{ gap: 16 }}>
        {account ? <SignOutSection /> : null}
        <Text selectable style={[type.footnote, { textAlign: "center", color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
          LinkShell v{currentAppVersion()}
        </Text>
      </View>
    </ScrollView>
  );
}
