import { isHostOutdated, isPairingRefusal, socketErrorKind, translateSocketError } from "@linkshell/client-core";
import { router } from "expo-router";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { useLocale } from "@/lib/locale";
import { currentLocale, pickLocaleText, type Locale, type LocalizedTriplet } from "@/lib/locale-text";
import { useClient, useConnection, useConnectionSettling, useConnectionStatus } from "@/lib/client";
import { reconnectRelays, useComputers } from "@/lib/computers";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";
import { Icon } from "./icon";
import { PressableFeedback } from "./pressable-feedback";

type Copy = LocalizedTriplet;

const NO_ANSWER_COMPUTER: Copy = { zh: "电脑没有响应", en: "The computer isn't responding", ja: "コンピュータが応答しません" };
const DISCONNECTED: Copy = { zh: "连接已断开", en: "Disconnected", ja: "切断されました" };
const NETWORK_ERROR: Copy = { zh: "网络连接异常，请检查网络设置", en: "Network error. Check your network settings", ja: "ネットワークエラーです。ネットワーク設定を確認してください" };
// Refusals that retrying cannot get past (`needsRepairing`).
const BAD_IDENTITY: Copy = { zh: "电脑的身份校验没有通过，请重新配对", en: "The computer's identity check failed. Pair again", ja: "コンピュータの本人確認に失敗しました。再ペアリングしてください" };
const NOT_PAIRED: Copy = { zh: "这台电脑不再信任这台设备，请重新配对", en: "This computer no longer trusts this device. Pair again", ja: "このコンピュータはこの端末を信頼していません。再ペアリングしてください" };
const NOT_ALLOWED: Copy = { zh: "没有权限连接这台电脑", en: "Not allowed to connect to this computer", ja: "このコンピュータに接続する権限がありません" };

/** Normalizes transport/relay/LAN errors into user-facing text without raw socket noise. */
export function formatConnectionDetail(detail?: string, locale: Locale = currentLocale()): string | undefined {
  const raw = detail?.trim();
  if (!raw) return undefined;
  const say = (copy: Copy) => pickLocaleText(locale, copy);
  // The RPC layer's own words for the same two things, with the method name and the limit in them.
  if (/^请求超时（/.test(raw)) return say(NO_ANSWER_COMPUTER);
  if (/^(?:连接已断开|正在重新连接|连接已停止)\s*[（(]/.test(raw)) return say(DISCONNECTED);
  const kind = socketErrorKind(raw);
  if (kind === "bad_identity") return say(BAD_IDENTITY);
  if (kind === "not_paired") return say(NOT_PAIRED);
  if (kind === "not_allowed") return say(NOT_ALLOWED);
  if (kind) return translateSocketError(raw, locale);
  // Not a transport failure client-core knows: the relay's and the LAN's own codes, and the OS's words.
  if (/^not_admitted$/i.test(raw)) return say({ zh: "电脑当前未获网关准入", en: "The gateway hasn't admitted this computer", ja: "このコンピュータはゲートウェイに許可されていません" });
  if (/^accounts_disabled$/i.test(raw)) return say({ zh: "当前网关未开启账号登录，请扫码配对", en: "This gateway has no account sign-in. Pair with a QR code", ja: "このゲートウェイはアカウントログイン非対応です。QR コードでペアリングしてください" });
  if (/^(?:invalid_lan_frame|lan_decrypt_failed)$/i.test(raw)) return say({ zh: "局域网加密握手失败，正在重连", en: "LAN encryption handshake failed. Reconnecting", ja: "LAN の暗号化ハンドシェイクに失敗しました。再接続中" });
  if (/^(?:lan_error|gateway_fallback_failed)$/i.test(raw)) return say({ zh: "局域网或网关连接切换失败", en: "Couldn't switch between LAN and gateway", ja: "LAN とゲートウェイの切り替えに失敗しました" });
  if (/^(?:closed|connection (?:closed|lost)|stopped)$/i.test(raw)) return say(DISCONNECTED);
  if (/^not connected to the gateway$/i.test(raw)) return say({ zh: "没有连上网关", en: "Not connected to the gateway", ja: "ゲートウェイに接続していません" });
  if (/^no answer from the gateway$/i.test(raw)) return say({ zh: "网关没有响应", en: "The gateway isn't responding", ja: "ゲートウェイが応答しません" });
  if (/^no answer from the computer$/i.test(raw)) return say(NO_ANSWER_COMPUTER);
  if (/could not connect to the server|cannot connect to host/i.test(raw)) {
    return say({ zh: "无法连接到服务器，请检查网络设置", en: "Can't connect to the server. Check your network settings", ja: "サーバーに接続できません。ネットワーク設定を確認してください" });
  }
  if (/hostname could not be found|dns/i.test(raw)) {
    return say({ zh: "找不到服务器地址，请检查网络设置", en: "Can't find the server. Check your network settings", ja: "サーバーのアドレスが見つかりません。ネットワーク設定を確認してください" });
  }
  if (/operation couldn['’]t be completed|NWError|POSIXError|kCFStreamError|NSURLErrorDomain|OSStatus/i.test(raw)) {
    return say(NETWORK_ERROR);
  }
  if (!/[\u4e00-\u9fff]/.test(raw)) {
    return say(NETWORK_ERROR);
  }
  return raw;
}

/** A refusal that retrying cannot get past: the computer or the gateway no longer accepts this phone. Reads the raw status detail. */
export function needsRepairing(detail?: string): boolean {
  const raw = detail?.trim();
  if (!raw) return false;
  if (isPairingRefusal(socketErrorKind(raw))) return true;
  // Text the host or the gateway worded itself.
  return /重新配对|没有权限连接/.test(raw);
}

/**
 * Suppresses transient "正在连接电脑…" banners during the initial launch/resume settle window
 * when cached sessions are already on screen, while keeping locked/refusal banners immediate.
 */
export function shouldHideConnectionBanner(input: {
  status: string;
  /** The raw status detail, as `needsRepairing` reads it. */
  detail?: string;
  settling: boolean;
  loaded: boolean;
}): boolean {
  if (input.status === "online" || input.status === "idle") return true;
  if (input.status === "locked") return false;
  if (needsRepairing(input.detail)) return false;
  return input.loaded && input.settling && input.status === "connecting";
}

/** Shown while the host is unreachable; tapping opens the connection sheet. */
export function ConnectionBanner() {
  const status = useConnectionStatus();
  const settling = useConnectionSettling();
  const loaded = useClient((state) => state.sessionsLoaded);
  const detail = useClient((state) => state.statusDetail);
  const { locale, pick, t } = useLocale();
  const formattedDetail = formatConnectionDetail(detail, locale);
  const { computer, link } = useConnection();
  const membershipExpired = useComputers((state) =>
    computer.kind === "relay" && state.relayMembershipActive[computer.gateway] === false,
  );
  // Non-blocking upgrade notice whenever an unlocked host lags behind `HOST_PROTOCOL` (v5).
  const outdated = useClient((state) => isHostOutdated(state.machine));
  const hairline = StyleSheet.hairlineWidth ?? 0.5;
  const cardBorder = { borderWidth: hairline, borderColor: colors.separator };
  if (status === "online" && outdated) {
    return (
      <View style={{ marginTop: 8, flexDirection: "row", alignItems: "center", gap: 12, padding: 14, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.card, ...cardBorder }}>
        <Icon sf="arrow.down.circle" md="system_update" size={18} color={colors.secondaryLabel} />
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>{pick({ zh: "电脑上的 LinkShell 比 App 旧", en: "LinkShell on the computer is older than the app", ja: "PC の LinkShell がアプリより古いです" })}</Text>
          <Text numberOfLines={3} style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "部分新功能暂时用不了：桌面版会自动更新，命令行版在电脑上运行 linkshell upgrade", en: "Some new features won't work yet. The desktop app updates itself; for the CLI, run linkshell upgrade on the computer", ja: "一部の新機能はまだ使えません。デスクトップ版は自動更新されます。CLI 版は PC で linkshell upgrade を実行してください" })}</Text>
        </View>
      </View>
    );
  }
  if (status !== "online" && status !== "idle" && membershipExpired) {
    return (
      <PressableFeedback
        onPress={() => router.push("/connect")}
        accessibilityRole="button"
        accessibilityHint={pick({ zh: "打开连接设置", en: "Open connection settings", ja: "接続設定を開く" })}
        outerStyle={{ marginTop: 8 }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          padding: 14,
          borderRadius: radius.card,
          borderCurve: "continuous",
          backgroundColor: colors.card,
          ...cardBorder,
          overflow: "hidden",
        }}
      >
        <Icon sf="exclamationmark.triangle.fill" md="warning" size={20} color={colors.danger} />
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>{pick({ zh: "iTool 会员已到期", en: "iTool membership expired", ja: "iTool メンバーシップの期限切れ" })}</Text>
          <Text numberOfLines={2} style={[type.footnote, { color: colors.secondaryLabel }]}>
            {pick({ zh: "电脑端无法接入官方网关，请在电脑端或官网续费后重连", en: "The computer can't use the official gateway. Renew on the computer or the website, then reconnect", ja: "PC が公式ゲートウェイを利用できません。PC または公式サイトで更新してから再接続してください" })}
          </Text>
        </View>
        <Pressable
          onPress={(event) => {
            event.stopPropagation?.();
            reconnectRelays({ force: true });
            link.reconnectNow(true);
          }}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "刷新会员状态并重连", en: "Refresh membership and reconnect", ja: "メンバーシップを更新して再接続" })}
          style={({ pressed }) => ({
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: radius.control ?? 6,
            borderCurve: "continuous",
            backgroundColor: pressed ? colors.fillStrong : colors.fill,
          })}
        >
          <Text style={[type.caption, { color: colors.label, fontWeight: "600" }]}>{t("common.retry")}</Text>
        </Pressable>
      </PressableFeedback>
    );
  }
  if (shouldHideConnectionBanner({ status, detail, settling, loaded })) return null;
  if (status === "locked") {
    return (
      <PressableFeedback
        onPress={() => router.push("/unlock")}
        accessibilityRole="button"
        accessibilityHint={pick({ zh: "输入访问密码", en: "Enter the access password", ja: "アクセスパスワードを入力" })}
        outerStyle={{ marginTop: 8 }}
        style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 14, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.card, ...cardBorder, overflow: "hidden" }}
      >
        <Icon sf="lock.fill" md="lock" size={18} color={colors.secondaryLabel} />
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>{pick({ zh: "这台电脑设置了访问密码", en: "This computer has an access password", ja: "このコンピュータにはパスワードがあります" })}</Text>
          <Text numberOfLines={2} style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "轻点输入密码后继续", en: "Tap to enter it and continue", ja: "タップしてパスワードを入力" })}</Text>
        </View>
        <Icon sf="chevron.right" md="chevron_right" size={13} color={colors.tertiaryLabel} weight="semibold" />
      </PressableFeedback>
    );
  }
  const connecting = status === "connecting";
  const reconnecting = status === "reconnecting";
  // Refused, not unreachable: retrying changes nothing, and the next step is pairing again.
  const repair = !connecting && needsRepairing(detail);
  return (
    <PressableFeedback
      onPress={() => router.push(repair ? "/pair" : "/connect")}
      onLongPress={() => {
        reconnectRelays({ force: true });
        link.reconnectNow(true);
      }}
      accessibilityRole="button"
      accessibilityHint={repair ? pick({ zh: "重新配对这台电脑", en: "Pair this computer again", ja: "このコンピュータを再ペアリング" }) : pick({ zh: "打开连接设置", en: "Open connection settings", ja: "接続設定を開く" })}
      outerStyle={{ marginTop: 8 }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        padding: 14,
        borderRadius: radius.card,
        borderCurve: "continuous",
        backgroundColor: colors.card,
        ...cardBorder,
        overflow: "hidden",
      }}
    >
      {/* A connection that fails is an error (danger), not something waiting on the user (amber). */}
      {connecting || reconnecting ? (
        <ActivityIndicator color={colors.secondaryLabel} />
      ) : (
        <Icon sf="wifi.exclamationmark" md="wifi_off" size={20} color={colors.danger} />
      )}
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>
          {connecting
            ? pick({ zh: "正在连接电脑…", en: "Connecting to the computer…", ja: "コンピュータに接続中…" })
            : repair
              ? pick({ zh: "需要重新配对", en: "Pair again", ja: "再ペアリングが必要" })
              : reconnecting
                ? pick({ zh: "正在恢复连接…", en: "Reconnecting…", ja: "再接続中…" })
                : pick({ zh: "电脑暂时连不上", en: "Can't reach the computer", ja: "コンピュータに接続できません" })}
        </Text>
        <Text numberOfLines={2} style={[type.footnote, { color: colors.secondaryLabel }]}>
          {connecting
            ? pick({ zh: "稍等片刻", en: "One moment", ja: "しばらくお待ちください" })
            : repair
              ? `${formattedDetail} · ${pick({ zh: "轻点重新配对", en: "Tap to pair again", ja: "タップして再ペアリング" })}`
              : `${formattedDetail ? `${formattedDetail} · ` : ""}${pick({ zh: "会自动重试，轻点查看连接设置", en: "Retrying automatically. Tap for connection settings", ja: "自動で再試行します。タップで接続設定" })}`}
        </Text>
      </View>
      {!connecting && !repair ? (
        <Pressable
          onPress={(event) => {
            event.stopPropagation?.();
            reconnectRelays({ force: true });
            link.reconnectNow(true);
          }}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "立即重试连接", en: "Retry connection now", ja: "今すぐ再接続" })}
          style={({ pressed }) => ({
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: radius.control ?? 6,
            borderCurve: "continuous",
            backgroundColor: pressed ? colors.fillStrong : colors.fill,
          })}
        >
          <Text style={[type.caption, { color: colors.label, fontWeight: "600" }]}>{t("common.retry")}</Text>
        </Pressable>
      ) : (
        <Icon sf="chevron.right" md="chevron_right" size={13} color={colors.tertiaryLabel} weight="semibold" />
      )}
    </PressableFeedback>
  );
}
