import { router, useLocalSearchParams } from "expo-router";
import { errorCode } from "@/lib/action-error";
import { describeActionError, useLocale } from "@/lib/locale";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { HostLink, TunnelSocket } from "@linkshell/client-core";
import type { MachineInfo } from "@linkshell/wire";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { usePageInsets } from "@/components/adaptive-page";
import { Text, TextInput } from "@/components/fixed-text";
import { SheetHeader } from "@/components/sheet-header";
import { COMPUTER_NAME_LIMIT, renameComputer, syncComputerName, useComputerNames } from "@/lib/computer-names";
import { listComputers, relayFor, useComputers } from "@/lib/computers";
import { accessToken, useConnection } from "@/lib/client";
import { mobileChannelCodec } from "@/lib/channel-codec";
import { deviceIdentity } from "@/lib/identity";
import { createSocket } from "@/lib/socket";
import { haptics } from "@/lib/haptics";
import { colors } from "@/theme/colors";
import { listLayout, radius, type } from "@/theme/type";

export function RenameComputerScreen() {
  const { computer: key } = useLocalSearchParams<{ computer: string }>();
  return <ComputerNameForm key={key} computerKey={key} />;
}

function ComputerNameForm({ computerKey }: { computerKey: string }) {
  const insets = usePageInsets();
  const { pick, t } = useLocale();
  const names = useComputerNames((state) => state.names);
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const computer = listComputers({ saved, live }).find((item) => item.key === computerKey);
  const active = useConnection();
  const [value, setValue] = useState(() => names[computerKey] ?? "");
  const [error, setError] = useState("");
  const [machine, setMachine] = useState<MachineInfo>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const target = useRef<HostLink | undefined>(undefined);
  useEffect(() => {
    if (!computer) { setLoading(false); return; }
    let cancelled = false;
    const shared = active.computer.key === computer.key;
    const link = shared ? active.link : computer.kind === "direct"
      ? new HostLink({ url: computer.url, createSocket, accessToken: accessToken(computer) })
      : new HostLink({ url: computer.key, accessToken: accessToken(computer),
        createSocket: () => new TunnelSocket(relayFor(computer.gateway), deviceIdentity(), computer.machine, { codec: mobileChannelCodec() }) });
    target.current = link;
    setLoading(true);
    setSaving(false);
    setError("");
    setMachine(undefined);
    if (!shared) link.start();
    void link.call("machine.info", {}, 15_000).then((info) => {
      if (cancelled) return;
      setMachine(info);
      setValue(info.naming?.configured ? info.naming.customName ?? "" : names[computerKey] ?? "");
      syncComputerName(computer, info);
      if (!info.naming) setError(pick({ zh: "请先更新这台电脑上的 LinkShell，更新后即可在所有端同步名称。", en: "Update LinkShell on this computer first. Then the name syncs everywhere.", ja: "先にこの PC の LinkShell を更新してください。更新後、名前がすべての端末で同期されます。" }));
    }).catch((reason: unknown) => {
      // Only the selected computer can be unlocked: say where to go, not just that it is locked.
      if (!cancelled) setError(errorCode(reason) === "locked" && !shared ? pick({ zh: "这台电脑设置了访问密码：先切换到它并输入密码，再改名", en: "This computer has an access password. Switch to it and enter the password, then rename it.", ja: "この PC にはアクセスパスワードがあります。切り替えてパスワードを入力してから名前を変更してください。" }) : describeActionError(reason));
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; target.current = undefined; if (!shared) link.stop(); };
    // Refreshing the display name must not replace the connection or the user's draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [computer?.key, computerKey, active.computer.key, active.link]);
  const save = async (name: string) => {
    const link = target.current;
    if (!computer || !link || !machine?.naming || saving) return;
    setSaving(true);
    setError("");
    try {
      await renameComputer(computer, name, link);
      if (target.current !== link) return;
      haptics.success();
      router.back();
    } catch (reason) {
      if (target.current !== link) return;
      haptics.error();
      setError(describeActionError(reason));
    } finally {
      if (target.current === link) setSaving(false);
    }
  };

  return <KeyboardAwareScrollView contentInsetAdjustmentBehavior="never" style={{ flex: 1, backgroundColor: colors.sheet }} contentContainerStyle={{ paddingHorizontal: listLayout.inset, paddingTop: 16, paddingBottom: insets.bottom + 24, gap: 14 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" bottomOffset={20}>
    <SheetHeader title={pick({ zh: "电脑名称", en: "Computer name", ja: "コンピュータ名" })} actions={[{ key: "save", label: saving ? pick({ zh: "同步中", en: "Syncing", ja: "同期中" }) : t("common.save"), icon: { sf: "checkmark", md: "check" }, onPress: () => void save(value), disabled: !computer || loading || saving || !machine?.naming, prominent: true }]} />
    <View style={{ backgroundColor: colors.sheetCard, borderRadius: radius.control, borderCurve: "continuous", paddingHorizontal: 16 }}>
      <TextInput value={value} onChangeText={(text) => { setValue(text); setError(""); }} autoFocus selectTextOnFocus
        accessibilityLabel={pick({ zh: "电脑名称", en: "Computer name", ja: "コンピュータ名" })} placeholder={pick({ zh: "例如：办公室 Mac mini", en: "e.g. Office Mac mini", ja: "例：オフィスの Mac mini" })} placeholderTextColor={colors.placeholder as string}
        returnKeyType="done" onSubmitEditing={() => void save(value)} maxLength={COMPUTER_NAME_LIMIT} editable={Boolean(computer && machine?.naming && !loading && !saving)}
        style={[type.body, { minHeight: 50, color: colors.label, paddingVertical: 13 }]} />
    </View>
    <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
      {computer
        ? loading
          ? pick({ zh: "正在读取电脑名称…", en: "Reading the computer's name…", ja: "コンピュータ名を読み込み中…" })
          : `${machine
            ? pick({ zh: `原名：${machine.naming?.defaultName ?? machine.hostname}`, en: `Original name: ${machine.naming?.defaultName ?? machine.hostname}`, ja: `元の名前：${machine.naming?.defaultName ?? machine.hostname}` })
            : pick({ zh: "连接电脑后可读取原名", en: "Connect to read the original name", ja: "接続すると元の名前を読み込めます" })}\n${pick({ zh: "名称保存在这台电脑上，并同步到所有端。留空可恢复原名。", en: "The name is stored on this computer and syncs everywhere. Leave it empty to restore the original.", ja: "名前はこの PC に保存され、すべての端末に同期されます。空欄にすると元の名前に戻ります。" })}`
        : pick({ zh: "这台电脑已不在设备列表中。", en: "This computer is no longer in your list.", ja: "この PC は一覧にありません。" })}
    </Text>
    {(machine?.naming?.customName || names[computerKey]) && computer ? <Pressable accessibilityRole="button" disabled={loading || saving || !machine?.naming} onPress={() => void save("")} style={({ pressed }) => ({ alignSelf: "flex-start", minHeight: 44, justifyContent: "center", opacity: pressed || loading || saving ? 0.6 : 1 })}>
      <Text style={[type.subhead, { color: colors.accent }]}>{pick({ zh: "恢复原名", en: "Restore Original Name", ja: "元の名前に戻す" })}</Text>
    </Pressable> : null}
    {error ? <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.danger }]}>{error}</Text> : null}
  </KeyboardAwareScrollView>;
}
