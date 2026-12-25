import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Platform, Pressable, StyleSheet, TextInput, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { isLiveSessionActive, type LiveProfileConfig, type LiveProfileView } from "@linkshell/client-core";
import { usePageInsets } from "@/components/adaptive-page";
import { Button } from "@/components/button";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { SheetHeader } from "@/components/sheet-header";
import { useActions, useClient } from "@/lib/client";
import { useDiveAccess } from "@/lib/dive-access";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { sheetBottom } from "@/lib/sheet-bottom";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";

function toProfileConfig(view: LiveProfileView): LiveProfileConfig {
  return {
    id: view.id,
    label: view.label,
    provider: view.provider,
    model: view.model,
    ...(view.voice ? { voice: view.voice } : {}),
    ...(view.baseUrl ? { baseUrl: view.baseUrl } : {}),
    ...(view.region ? { region: view.region } : {}),
    ...(view.apiKeyEnv ? { apiKeyEnv: view.apiKeyEnv } : {}),
    ...(typeof view.budgetUsd === "number" ? { budgetUsd: view.budgetUsd } : {}),
  };
}

function splitProfileLabel(label: string): { title: string; subtitle?: string } {
  const match = label.match(/^(.+?)\s*\((.+)\)\s*$/);
  if (match) {
    return { title: match[1]!.trim(), subtitle: match[2]!.trim() };
  }
  return { title: label.trim() };
}

function keySourceLabel(
  profile: LiveProfileView,
  pick: (map: { zh: string; en: string; ja: string }) => string,
): string {
  if (!profile.configured) {
    return pick({ zh: "未配置密钥", en: "Key not set", ja: "キー未設定" });
  }
  const source =
    profile.keySource === "keychain"
      ? pick({ zh: "钥匙串", en: "Keychain", ja: "キーチェーン" })
      : pick({ zh: "环境变量", en: "Env", ja: "環境変数" });
  return profile.hint ? `${source} ${profile.hint}` : source;
}

export function DiveSettingsScreen() {
  const insets = usePageInsets();
  const { pick } = useLocale();
  const actions = useActions();
  const online = useClient((state) => state.status === "online");
  const live = useClient((state) => state.live);
  const liveActive = isLiveSessionActive(live);
  const diveAccess = useDiveAccess();

  const [loading, setLoading] = useState(false);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | undefined>();

  const loadProfiles = useCallback(async () => {
    if (!online) return;
    setLoading(true);
    setError(undefined);
    try {
      await actions.liveGetProfiles();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [actions, online]);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  const profiles = live.profiles;
  const activeProfileId = live.defaultProfileId ?? profiles[0]?.id;
  const selectedProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) ?? profiles[0],
    [profiles, activeProfileId],
  );
  const runningModelDiffers = Boolean(
    liveActive && selectedProfile && live.model && live.model !== selectedProfile.model,
  );

  const selectProfile = async (profile: LiveProfileView) => {
    if (!online || savingId || profile.id === activeProfileId) return;
    haptics.selection();
    setSavingId(profile.id);
    setError(undefined);
    setSavedNotice(undefined);
    try {
      await actions.liveSetProfile(profiles.map(toProfileConfig), profile.id);
      haptics.success();
      setSavedNotice(
        liveActive
          ? pick({
              zh: "已设为默认模型，点击下方“重启 Dive”即可立即生效",
              en: "Saved as default. Restart Dive below to switch now.",
              ja: "デフォルトに設定しました。下のボタンで Dive を再起動できます。",
            })
          : pick({
              zh: "已切换默认模型，下次开启 Dive 立即生效",
              en: "Default model updated for your next Dive session.",
              ja: "モデルを切り替えました。次回の Dive から反映されます。",
            }),
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingId(null);
    }
  };

  const restartLiveWithSelected = async () => {
    if (!online || !selectedProfile || restarting) return;
    haptics.medium();
    setRestarting(true);
    setError(undefined);
    try {
      await actions.liveStop();
      await actions.liveStart({
        ...(live.displayId ? { display: live.displayId } : {}),
        profileId: selectedProfile.id,
        mode: live.mode ?? "copilot",
        voiceEnabled: true,
      });
      haptics.success();
      setSavedNotice(
        pick({
          zh: `Dive 已切换到 ${splitProfileLabel(selectedProfile.label).title}`,
          en: `Dive restarted on ${splitProfileLabel(selectedProfile.label).title}`,
          ja: `Dive を ${splitProfileLabel(selectedProfile.label).title} に切り替えました`,
        }),
      );
    } catch (err: unknown) {
      Alert.alert(
        pick({ zh: "重启 Dive 失败", en: "Restart failed", ja: "再起動に失敗しました" }),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setRestarting(false);
    }
  };

  const saveApiKey = async () => {
    if (!online || !selectedProfile || savingKey) return;
    const trimmed = apiKeyDraft.trim();
    if (!trimmed) return;
    haptics.medium();
    setSavingKey(true);
    setError(undefined);
    try {
      await actions.liveSetSecret(selectedProfile.id, trimmed);
      setApiKeyDraft("");
      haptics.success();
      setSavedNotice(
        pick({
          zh: "API 密钥已安全存入电脑钥匙串",
          en: "API key saved to your Mac Keychain.",
          ja: "API キーを Mac のキーチェーンに保存しました。",
        }),
      );
    } catch (err: unknown) {
      Alert.alert(
        pick({ zh: "保存密钥失败", en: "Save failed", ja: "保存に失敗しました" }),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setSavingKey(false);
    }
  };

  return (
    <KeyboardAwareScrollView
      style={{ flex: 1, backgroundColor: colors.sheet }}
      contentInsetAdjustmentBehavior="never"
      contentContainerStyle={{
        paddingTop: Platform.OS === "android" ? 20 : 12,
        paddingBottom: sheetBottom(insets.bottom, { floating: true }),
        paddingLeft: Math.max(16, insets.left + 16),
        paddingRight: Math.max(16, insets.right + 16),
      }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
    >
      <View collapsable={false} style={{ width: "100%", maxWidth: 680, alignSelf: "center", gap: 16 }}>
        <SheetHeader title={pick({ zh: "Dive 设置", en: "Dive Settings", ja: "Dive 設定" })} />

        {diveAccess.status === "pro_required" ? (
          <View style={[styles.card, { backgroundColor: colors.sheetCard, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.separator }]}>
            <View style={[styles.paddedRow, { gap: 4 }]}>
              <Text style={[type.callout, { fontWeight: "600", color: colors.waiting }]}>
                {pick({
                  zh: "Pro 会员专属功能",
                  en: "LinkShell Pro Feature",
                  ja: "Pro 会員専用機能",
                })}
              </Text>
              <Text style={[type.footnote, { color: colors.secondaryLabel, lineHeight: 19 }]}>
                {pick({
                  zh: "LinkShell Dive 向 LinkShell Pro 会员开放，开通后自备 Gemini API Key 即可使用。请在电脑端管理会员。",
                  en: "LinkShell Dive is available to LinkShell Pro members with your own Gemini API key. Manage membership on desktop.",
                  ja: "LinkShell Dive は Pro 会員向け機能です（ご自身の Gemini API キーを使用）。会員管理はデスクトップで行えます。",
                })}
              </Text>
            </View>
          </View>
        ) : diveAccess.status === "sign_in_required" ? (
          <View style={[styles.card, { backgroundColor: colors.sheetCard }]}>
            <View style={[styles.paddedRow, { gap: 10 }]}>
              <Text style={[type.subhead, { color: colors.secondaryLabel }]}>
                {pick({
                  zh: "登录 LinkShell Pro 账号后即可使用 Dive，并使用自己的 Gemini API Key。",
                  en: "Sign in to your LinkShell Pro account to use Dive with your own Gemini API key.",
                  ja: "Dive の利用には LinkShell Pro アカウントへのログインが必要です。",
                })}
              </Text>
              <Button
                title={pick({ zh: "前往账号登录", en: "Sign In", ja: "ログイン" })}
                size="small"
                variant="tonal"
                onPress={() => router.push("/account")}
              />
            </View>
          </View>
        ) : null}

        {!online ? (
          <View style={[styles.card, { backgroundColor: colors.sheetCard }]}>
            <View style={styles.paddedRow}>
              <Text style={[type.callout, { color: colors.secondaryLabel }]}>
                {pick({
                  zh: "电脑当前离线，连上后可切换 Dive 模型与密钥。",
                  en: "Computer is offline. Connect to manage Dive models.",
                  ja: "コンピュータがオフラインです。接続後に設定できます。",
                })}
              </Text>
            </View>
          </View>
        ) : null}

        {error ? (
          <View style={{ gap: 8 }}>
            <Text style={[type.footnote, { color: colors.danger, paddingHorizontal: 4 }]}>{error}</Text>
            <Button
              title={pick({ zh: "重试读取模型", en: "Retry", ja: "再試行" })}
              size="small"
              onPress={() => void loadProfiles()}
            />
          </View>
        ) : null}

        {/* Model Selection Section */}
        <View style={{ gap: 8 }}>
          <Text style={[styles.sectionHeader, { color: colors.secondaryLabel }]}>
            {pick({ zh: "语音与操作模型", en: "Model", ja: "モデル" })}
          </Text>
          <View style={[styles.card, { backgroundColor: colors.sheetCard }]}>
            {profiles.length > 0 ? (
              profiles.map((profile, index) => {
                const selected = profile.id === activeProfileId;
                const { title, subtitle } = splitProfileLabel(profile.label);
                const busy = savingId === profile.id;
                return (
                  <Pressable
                    key={profile.id}
                    disabled={!online || Boolean(savingId)}
                    accessibilityRole="radio"
                    accessibilityState={{ selected, disabled: !online || Boolean(savingId) }}
                    onPress={() => void selectProfile(profile)}
                    style={({ pressed }) => [
                      styles.modelRow,
                      index > 0 && [styles.rowDivider, { borderTopColor: colors.separator }],
                      pressed && { backgroundColor: colors.fill },
                    ]}
                  >
                    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <Text
                          numberOfLines={1}
                          style={[type.callout, { fontWeight: "600", color: colors.label, flexShrink: 1 }]}
                        >
                          {title}
                        </Text>
                        <View
                          style={[
                            styles.badge,
                            { backgroundColor: profile.configured ? colors.okSoft : colors.waitingSoft },
                          ]}
                        >
                          <Text
                            style={[
                              type.caption,
                              {
                                fontWeight: "600",
                                color: profile.configured ? colors.ok : colors.waiting,
                              },
                            ]}
                          >
                            {profile.configured
                              ? pick({ zh: "可用", en: "Ready", ja: "利用可" })
                              : pick({ zh: "缺 Key", en: "No key", ja: "未設定" })}
                          </Text>
                        </View>
                      </View>
                      {subtitle ? (
                        <Text numberOfLines={2} style={[type.footnote, { color: colors.secondaryLabel }]}>
                          {subtitle}
                        </Text>
                      ) : null}
                      <Text numberOfLines={1} style={[styles.monoMeta, { color: colors.tertiaryLabel }]}>
                        {profile.model}
                      </Text>
                    </View>
                    <View style={{ width: 24, alignItems: "center", justifyContent: "center" }}>
                      <Icon
                        sf={selected ? "checkmark.circle.fill" : "circle"}
                        md={selected ? "check_circle" : "radio_button_unchecked"}
                        size={22}
                        color={selected ? colors.accent : busy ? colors.secondaryLabel : colors.tertiaryLabel}
                      />
                    </View>
                  </Pressable>
                );
              })
            ) : (
              <View style={styles.paddedRow}>
                <Text style={[type.subhead, { color: colors.secondaryLabel }]}>
                  {loading
                    ? pick({ zh: "正在读取电脑上的 Dive 模型…", en: "Loading models…", ja: "読み込み中…" })
                    : pick({ zh: "暂无可用模型配置", en: "No profiles available", ja: "モデル設定がありません" })}
                </Text>
              </View>
            )}
          </View>
        </View>

        {savedNotice ? (
          <Text style={[type.footnote, { color: colors.ok, paddingHorizontal: 4 }]}>{savedNotice}</Text>
        ) : null}

        {runningModelDiffers ? (
          <Button
            title={
              restarting
                ? pick({ zh: "正在切换…", en: "Switching…", ja: "切り替え中…" })
                : pick({ zh: "立即重启 Dive 应用新模型", en: "Restart Dive with New Model", ja: "Dive を再起動して適用" })
            }
            icon={{ sf: "arrow.clockwise", md: "refresh" }}
            variant="primary"
            busy={restarting}
            onPress={() => void restartLiveWithSelected()}
          />
        ) : null}

        {/* API Key Section */}
        {selectedProfile ? (
          <View style={{ gap: 8 }}>
            <Text style={[styles.sectionHeader, { color: colors.secondaryLabel }]}>
              {pick({ zh: "Gemini API 密钥（BYOK · 全档位共享）", en: "Gemini API Key (Shared)", ja: "Gemini API キー（共通）" })}
            </Text>
            <View style={[styles.card, { backgroundColor: colors.sheetCard }]}>
              <View style={[styles.paddedRow, { gap: 10 }]}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text style={[type.subhead, { color: colors.label, fontWeight: "500" }]}>
                    {pick({ zh: "我的 Gemini API Key", en: "Your Gemini API Key", ja: "Gemini API キー" })}
                  </Text>
                  <Text
                    style={[
                      type.footnote,
                      {
                        color: selectedProfile.configured ? colors.ok : colors.waiting,
                        fontVariant: ["tabular-nums"],
                      },
                    ]}
                  >
                    {keySourceLabel(selectedProfile, pick)}
                  </Text>
                </View>
                <View style={styles.keyRow}>
                  <TextInput
                    value={apiKeyDraft}
                    onChangeText={setApiKeyDraft}
                    placeholder={pick({
                      zh: "粘贴您的 Gemini API Key（一次填写，4 档通用）",
                      en: "Paste your Gemini API key (shared across all models)",
                      ja: "Gemini API キーを入力（全モデル共通）",
                    })}
                    placeholderTextColor={colors.tertiaryLabel}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={online && !savingKey}
                    style={[type.subhead, styles.keyInput, { color: colors.label, backgroundColor: colors.fill }]}
                  />
                  <Button
                    title={pick({ zh: "保存", en: "Save", ja: "保存" })}
                    size="small"
                    variant="tonal"
                    disabled={!online || !apiKeyDraft.trim() || savingKey}
                    busy={savingKey}
                    onPress={() => void saveApiKey()}
                  />
                </View>
                <Text style={[type.caption, { color: colors.secondaryLabel, lineHeight: 17 }]}>
                  {pick({
                    zh: "密钥仅加密存储在您电脑的 macOS 钥匙串中，绝不上传至中转服务器。",
                    en: "Stored exclusively in your Mac Keychain and never sent to any relay server.",
                    ja: "キーは Mac のキーチェーンのみに安全に保存されます。",
                  })}
                </Text>
              </View>
            </View>
          </View>
        ) : null}

        <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4, lineHeight: 19 }]}>
          {pick({
            zh: "模型选择会同步保存到电脑端配置，默认立即用于下一次开启的 Dive 会话；远程屏幕内无需退出桌面，直接点击工具栏 Dive 图标即可开关。",
            en: "Model selection syncs directly to your computer and applies on your next Dive session.",
            ja: "選択したモデルはコンピュータに保存され、次回の Dive セッションから適用されます。",
          })}
        </Text>
      </View>
    </KeyboardAwareScrollView>
  );
}

const styles = StyleSheet.create({
  sectionHeader: {
    ...type.footnote,
    fontWeight: "600",
    paddingHorizontal: 4,
  },
  card: {
    borderRadius: radius.card,
    borderCurve: "continuous",
    overflow: "hidden",
  },
  paddedRow: {
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  modelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 13,
    minHeight: 64,
  },
  rowDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  badge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.chip,
    borderCurve: "continuous",
  },
  monoMeta: {
    fontFamily: mono,
    fontSize: 11,
    lineHeight: 15,
  },
  keyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  keyInput: {
    flex: 1,
    minHeight: 38,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radius.control,
    borderCurve: "continuous",
  },
});
