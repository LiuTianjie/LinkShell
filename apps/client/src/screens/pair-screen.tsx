import { CameraView, useCameraPermissions } from "expo-camera";
import { gatewayAddress } from "@/lib/gateway-address";
import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Linking, Pressable, View } from "react-native";
import { Text, TextInput } from "@/components/fixed-text";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { usePageInsets } from "@/components/adaptive-page";
import { pairByCode, pairByLink } from "@linkshell/client-core";
import { decodePairingLink, type PairingLink } from "@linkshell/wire";
import { Button } from "@/components/button";
import { Icon } from "@/components/icon";
import { DEFAULT_GATEWAY, relayFor, useComputers, dropRelayIfUnused } from "@/lib/computers";
import { useContentWidth } from "@/lib/content-width";
import { haptics } from "@/lib/haptics";
import { deviceIdentity } from "@/lib/identity";
import { useLocale } from "@/lib/locale";
import { pickLocaleText, type Locale } from "@/lib/locale-text";
import { Segmented } from "@/components/segmented";
import { SheetHeader } from "@/components/sheet-header";
import { colors } from "@/theme/colors";
import { listLayout, mono, radius, type } from "@/theme/type";

function hostOf(url: string): string {
  try {
    return new URL(url.replace(/^ws/, "http")).host;
  } catch {
    return url;
  }
}

function friendly(error: unknown, locale: Locale): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string }).code;
  if (code === "pairing_expired") return pickLocaleText(locale, { zh: "配对码不对或已过期，请在电脑上重新运行 linkshell pair", en: "The code is wrong or has expired. Run linkshell pair on the computer again.", ja: "ペアリングコードが違うか期限切れです。コンピュータで linkshell pair を再実行してください" });
  if (code === "pairing_refused") return pickLocaleText(locale, { zh: "电脑拒绝了这次配对，请确认二维码或配对码是最新的", en: "The computer refused to pair. Make sure the QR code or pairing code is the latest one.", ja: "コンピュータがペアリングを拒否しました。QR コードやペアリングコードが最新か確認してください" });
  if (code === "machine_offline") return pickLocaleText(locale, { zh: "电脑现在不在线，请确认电脑上的 LinkShell 正在运行，再重新运行 linkshell pair", en: "The computer is offline. Make sure LinkShell is running on it, then run linkshell pair again.", ja: "コンピュータがオフラインです。LinkShell が動作しているか確認し、linkshell pair を再実行してください" });
  if (code === "rate_limited") return pickLocaleText(locale, { zh: "尝试太频繁了，请稍等一分钟", en: "Too many tries. Wait a minute.", ja: "試行回数が多すぎます。1 分ほどお待ちください" });
  if (code === "offline" || code === "timeout" || code === "closed") return pickLocaleText(locale, { zh: "连不上网关，请检查网络后再试", en: "Can't reach the gateway. Check your network and try again.", ja: "ゲートウェイに接続できません。ネットワークを確認して再試行してください" });
  // What is left without a word of Chinese is a decoding error ("invalid base64"): the link itself is damaged.
  if (!/[\u4e00-\u9fff]/.test(message)) return pickLocaleText(locale, { zh: "二维码或链接的内容不完整，请在电脑上重新运行 linkshell pair", en: "The QR code or link is incomplete. Run linkshell pair on the computer again.", ja: "QR コードまたはリンクの内容が不完全です。コンピュータで linkshell pair を再実行してください" });
  return message;
}

/** A failure the same code can get past by itself (the network), unlike a code that is wrong or used up. */
function transient(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "offline" || code === "timeout" || code === "closed" || code === "rate_limited" || code === "machine_offline";
}


/**
 * Add a computer: scan the QR from `linkshell pair` (or open its link from
 * the system camera), or type the code it shows.
 */
export function PairScreen() {
  const params = useLocalSearchParams<{ g?: string; k?: string; s?: string; c?: string }>();
  const insets = usePageInsets();
  const { locale, pick } = useLocale();
  const parentWidth = useContentWidth();
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);
  // A form sheet can be much shorter than the physical screen after rotation.
  const cameraSize = Math.max(1, Math.min((viewport?.width ?? parentWidth) - 2 * listLayout.inset, 320, Math.max(150, (viewport?.height ?? 500) * 0.45)));
  const [permission, requestPermission] = useCameraPermissions();
  const [mode, setMode] = useState<"scan" | "code">("code");
  const [code, setCode] = useState("");
  const [gateway, setGateway] = useState(DEFAULT_GATEWAY);
  const [editingGateway, setEditingGateway] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const handled = useRef(false);

  const finish = useCallback((gatewayUrl: string, machine: Parameters<ReturnType<typeof useComputers.getState>["addPaired"]>[1]) => {
    const computers = useComputers.getState();
    computers.select(computers.addPaired(gatewayUrl, machine));
    haptics.success();
    router.dismissAll();
    router.navigate("/");
  }, []);

  // The QR code that just failed for good, and the last thing scanned that isn't a pairing code:
  // the camera sees the same picture many times a second, and each is answered once.
  const refused = useRef<string | null>(null);
  const notPairing = useRef<string | null>(null);
  const runLink = useCallback(
    async (link: PairingLink, scanned?: string) => {
      if (handled.current) return;
      handled.current = true;
      setError(null);
      setBusy(pickLocaleText(locale, { zh: `正在连接 ${hostOf(link.gateway)}…`, en: `Connecting to ${hostOf(link.gateway)}…`, ja: `${hostOf(link.gateway)} に接続中…` }));
      try {
        const machine = await pairByLink(relayFor(link.gateway), deviceIdentity(), link);
        finish(link.gateway, machine);
      } catch (reason) {
        haptics.error();
        setError(friendly(reason, locale));
        setBusy(null);
        // A code that is wrong or used up stays so however often it is scanned (and each try
        // counts against the gateway's limit): wait for another one. The network may come back.
        if (scanned && !transient(reason)) refused.current = scanned;
        dropRelayIfUnused(link.gateway);
        setTimeout(() => (handled.current = false), transient(reason) ? 5000 : 1500);
      }
    },
    [finish, locale],
  );

  // Opened from a link (system camera, or another app): pair straight away.
  useEffect(() => {
    if (params.g && params.k && params.s && params.c) {
      void runLink({ gateway: params.g, signKey: params.k, secret: params.s, code: params.c });
    }
  }, [params.g, params.k, params.s, params.c, runLink]);

  const runCode = async (digits: string) => {
    if (digits.length !== 6 || busy) return;
    const address = gatewayAddress(gateway);
    if (!address) {
      haptics.error();
      setError(pick({ zh: "网关地址格式不对，例如 wss://gateway.example.com", en: "Invalid gateway address, e.g. wss://gateway.example.com", ja: "ゲートウェイのアドレス形式が正しくありません（例：wss://gateway.example.com）" }));
      return;
    }
    setError(null);
    setBusy(pick({ zh: "正在配对…", en: "Pairing…", ja: "ペアリング中…" }));
    try {
      const machine = await pairByCode(relayFor(address), deviceIdentity(), digits);
      finish(address, machine);
    } catch (reason) {
      dropRelayIfUnused(address);
      haptics.error();
      setError(friendly(reason, locale));
      setBusy(null);
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.sheet }}>
      <SheetHeader title={pick({ zh: "添加电脑", en: "Add Computer", ja: "コンピュータを追加" })} />

      <KeyboardAwareScrollView
        contentInsetAdjustmentBehavior="never"
        onLayout={(event) => { const { width, height } = event.nativeEvent.layout; setViewport({ width, height }); }}
        bottomOffset={24}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: listLayout.inset, paddingTop: 10, paddingBottom: insets.bottom + 24, gap: 14 }}
      >
        <Text style={[type.subhead, { color: colors.secondaryLabel }]}>
          {pick({ zh: "在电脑终端运行 ", en: "In a terminal on your computer, run ", ja: "コンピュータのターミナルで " })}
          <Text selectable style={{ fontFamily: mono, color: colors.label }}>linkshell pair</Text>
          {pick({ zh: "，获取二维码和六位配对码。", en: " to get a QR code and a six-digit pairing code.", ja: " を実行し、QR コードと6桁のペアリングコードを取得します。" })}
        </Text>
        <Segmented
          value={mode}
          options={[
            { value: "code", label: pick({ zh: "输入配对码", en: "Enter code", ja: "コード入力" }) },
            { value: "scan", label: pick({ zh: "扫码", en: "Scan QR code", ja: "QR スキャン" }) },
          ]}
          onChange={(next) => {
            if (busy) return;
            setMode(next);
            notPairing.current = null;
            setError(null);
          }}
        />
        {mode === "scan" ? (
          <View
            style={{
              width: permission?.granted ? cameraSize : "100%",
              height: permission?.granted ? cameraSize : undefined,
              alignSelf: "center",
              borderRadius: permission?.granted ? radius.panel : radius.card,
              borderCurve: "continuous",
              overflow: "hidden",
              backgroundColor: permission?.granted ? "#000000" : "transparent",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {permission?.granted ? (
              <>
                <CameraView
                  style={{ position: "absolute", inset: 0 }}
                  facing="back"
                  barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                  onBarcodeScanned={
                    busy
                      ? undefined
                      : ({ data }) => {
                          if (data === refused.current || data === notPairing.current) return;
                          const link = decodePairingLink(data);
                          if (link) void runLink(link, data);
                          else {
                            notPairing.current = data;
                            haptics.error();
                            setError(pick({ zh: "这不是 LinkShell 的配对二维码，请扫描电脑上 linkshell pair 显示的二维码", en: "That's not a LinkShell pairing code. Scan the QR code linkshell pair shows on the computer.", ja: "LinkShell のペアリング QR コードではありません。コンピュータで linkshell pair が表示する QR コードをスキャンしてください" }));
                          }
                        }
                  }
                />
                {/* Viewfinder corners */}
                <View pointerEvents="none" style={{ width: "62%", aspectRatio: 1 }}>
                  {(["tl", "tr", "bl", "br"] as const).map((corner) => (
                    <View
                      key={corner}
                      style={{
                        position: "absolute",
                        width: 34,
                        height: 34,
                        borderColor: "#ffffff",
                        borderTopWidth: corner[0] === "t" ? 4 : 0,
                        borderBottomWidth: corner[0] === "b" ? 4 : 0,
                        borderLeftWidth: corner[1] === "l" ? 4 : 0,
                        borderRightWidth: corner[1] === "r" ? 4 : 0,
                        borderTopLeftRadius: corner === "tl" ? radius.control : 0,
                        borderTopRightRadius: corner === "tr" ? radius.control : 0,
                        borderBottomLeftRadius: corner === "bl" ? radius.control : 0,
                        borderBottomRightRadius: corner === "br" ? radius.control : 0,
                        top: corner[0] === "t" ? 0 : undefined,
                        bottom: corner[0] === "b" ? 0 : undefined,
                        left: corner[1] === "l" ? 0 : undefined,
                        right: corner[1] === "r" ? 0 : undefined,
                      }}
                    />
                  ))}
                </View>
              </>
            ) : (
              <View style={{ alignItems: "center", gap: 12, paddingHorizontal: 24, paddingVertical: 14 }}>
                <Icon sf="qrcode.viewfinder" md="qr_code_scanner" size={30} color={colors.secondaryLabel} />
                <Text style={[type.subhead, { color: colors.secondaryLabel, textAlign: "center" }]}>
                  {permission && !permission.canAskAgain ? pick({ zh: "相机权限被关闭了，请在系统设置里打开", en: "Camera access is off. Turn it on in Settings.", ja: "カメラへのアクセスがオフです。設定でオンにしてください" }) : pick({ zh: "扫码需要使用相机", en: "Scanning needs the camera", ja: "スキャンにはカメラが必要です" })}
                </Text>
                {permission?.canAskAgain !== false ? (
                  <Button title={pick({ zh: "允许使用相机", en: "Allow Camera", ja: "カメラを許可" })} variant="primary" onPress={() => void requestPermission()} />
                ) : (
                  <Button title={pick({ zh: "打开设置", en: "Open Settings", ja: "設定を開く" })} variant="tonal" onPress={() => void Linking.openSettings()} />
                )}
              </View>
            )}
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            <TextInput
              accessibilityLabel={pick({ zh: "六位配对码", en: "Six-digit pairing code", ja: "6桁のペアリングコード" })}
              value={code}
              onChangeText={(text) => {
                const digits = text.replace(/\D/g, "").slice(0, 6);
                setCode(digits);
                setError(null);
                if (digits.length === 6) void runCode(digits);
              }}
              keyboardType="number-pad"
              textContentType="oneTimeCode"
              autoComplete="one-time-code"
              maxLength={7}
              placeholder="000 000"
              placeholderTextColor={colors.placeholder as string}
              editable={!busy}
              style={{
                fontFamily: mono,
                fontSize: 28,
                letterSpacing: 10,
                textAlign: "center",
                color: colors.label,
                backgroundColor: colors.sheetCard,
                minHeight: 50,
                borderRadius: radius.control,
                borderCurve: "continuous",
                paddingVertical: 14,
              }}
            />
            {editingGateway ? (
              <TextInput
                value={gateway}
                accessibilityLabel={pick({ zh: "配对网关", en: "Pairing gateway", ja: "ペアリングゲートウェイ" })}
                editable={!busy}
                onChangeText={setGateway}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholder="wss://gateway.example.com"
                placeholderTextColor={colors.placeholder as string}
                style={[type.subhead, { fontFamily: mono, minHeight: 50, color: colors.label, backgroundColor: colors.sheetCard, borderRadius: radius.control, borderCurve: "continuous", paddingHorizontal: 16, paddingVertical: 13 }]}
              />
            ) : (
              <Pressable onPress={() => setEditingGateway(true)} accessibilityRole="button" accessibilityLabel={pick({ zh: "更改配对网关", en: "Change pairing gateway", ja: "ペアリング用ゲートウェイを変更" })} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", minHeight: 44, gap: 6, paddingVertical: 10 }}>
                <Text style={[type.footnote, { flexShrink: 1, color: colors.secondaryLabel }]}>{pick({ zh: `网关 ${hostOf(gateway)}`, en: `Gateway ${hostOf(gateway)}`, ja: `ゲートウェイ ${hostOf(gateway)}` })}</Text>
                <Text style={[type.footnote, { color: colors.accent, fontWeight: "600" }]}>{pick({ zh: "更改", en: "Change", ja: "変更" })}</Text>
              </Pressable>
            )}
            {code.length === 6 && !busy ? (
              <Button title={pick({ zh: "重新配对", en: "Pair again", ja: "再試行" })} variant="tonal" onPress={() => void runCode(code)} />
            ) : null}
          </View>
        )}
        {busy ? (
          <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <ActivityIndicator color={colors.secondaryLabel} />
            <Text style={[type.subhead, { flex: 1, color: colors.secondaryLabel }]}>{busy}</Text>
          </View>
        ) : null}
        {error ? (
          <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", gap: 8, paddingHorizontal: 16, paddingVertical: 12, borderRadius: radius.control, borderCurve: "continuous", backgroundColor: colors.dangerSoft }}>
            <View style={{ height: type.subhead.lineHeight, justifyContent: "center" }}>
              <Icon sf="exclamationmark.circle.fill" md="error" size={15} color={colors.danger} />
            </View>
            <Text style={[type.subhead, { flex: 1, color: colors.label }]}>{error}</Text>
          </View>
        ) : null}
        <Pressable
          disabled={Boolean(busy)}
          onPress={() => router.push("/connect")}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "通过局域网直接连接电脑", en: "Connect directly over LAN", ja: "LAN で直接接続" })}
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", minHeight: 44, gap: 6, paddingVertical: 10 }}
        >
          {/* The question is a caption; the words that act are the accent. */}
          <Text style={[type.footnote, { flexShrink: 1, color: colors.secondaryLabel, textAlign: "center" }]}>
            {pick({ zh: "在同一个局域网里？", en: "On the same LAN? ", ja: "同じ LAN にいますか？" })}
            <Text style={{ color: colors.accent, fontWeight: "600" }}>{pick({ zh: "直接连接", en: "Connect directly", ja: "直接接続" })}</Text>
          </Text>
        </Pressable>
      </KeyboardAwareScrollView>
    </View>
  );
}
