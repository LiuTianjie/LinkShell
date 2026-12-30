import { hasHostFeature } from "@linkshell/client-core";
import type { AgentInfo, GatewayStatus } from "@linkshell/wire";
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { usePageInsets } from "@/components/adaptive-page";
import { Text } from "@/components/fixed-text";
import { AgentTile } from "@/components/agent-tile";
import { Icon } from "@/components/icon";
import { Button } from "@/components/button";
import { LinkDot } from "@/components/status";
import { relativeTime } from "@/lib/format";
import { ComputerArt } from "@/components/computer-art";
import { ComputerMetrics } from "@/components/computer-metrics";
import { ComputerSheetHeading, ComputerAction, useComputerPresentation } from "@/components/computer-controls";
import { useClient, useConnection } from "@/lib/client";
import { haptics } from "@/lib/haptics";
import { deviceIdentity } from "@/lib/identity";
import { useLocale } from "@/lib/locale";
import { useMachineMetrics } from "@/lib/machine-metrics";
import { AnimatedChevron, SmoothDisclosure } from "@/lib/motion";
import { sheetBottom } from "@/lib/sheet-bottom";
import { agentCapabilityTags, agentLook, tierCopy } from "@/theme/agents";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";

function hostOf(url: string): string {
  try {
    return new URL(url.replace(/^ws/, "http")).host;
  } catch {
    return url;
  }
}

const authMethod: Record<string, string> = {
  "claude.ai": "Claude",
  api_key: "API Key",
  provider: "Provider",
  access_token: "Access Token",
  oauth_token: "OAuth",
  chatgpt: "ChatGPT",
  bedrock: "Amazon Bedrock",
  vertex: "Google Vertex",
};

function AgentRow({ agent, first, online }: { agent: AgentInfo; first: boolean; online: boolean }) {
  const { locale, t, pick } = useLocale();
  const pending = useClient((state) => state.interactions[agent.id]?.length ?? 0);
  const look = agentLook(agent.id, agent.label);
  const missing = agent.auth?.state === "missing";
  const ready = online && agent.installed && !missing && agent.tier !== "terminal";
  const login = look.login;
  const [copied, setCopied] = useState(false);
  const auth =
    agent.auth?.state === "ok" && agent.auth.method ? (authMethod[agent.auth.method] ?? agent.auth.method) : null;
  const capabilities = agentCapabilityTags(agent, locale);
  const detail = missing
    ? (agent.auth?.hint ?? pick({ zh: "还没登录", en: "Not signed in", ja: "未ログイン" }))
    : [agent.version ? `v${agent.version.replace(/^v/i, "")}` : undefined, auth, ...capabilities]
        .filter(Boolean)
        .join(" · ") || pick({ zh: "可用", en: "Ready", ja: "利用可能" });
  const tierLabel = tierCopy[agent.tier]?.label;

  return (
    <View>
      {first ? null : (
        <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.separator, marginLeft: 44 }} />
      )}
      <View style={{ paddingVertical: 10, gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <Pressable
            disabled={!ready}
            accessibilityRole={ready ? "button" : undefined}
            accessibilityLabel={ready ? pick({ zh: `${look.name}，新建会话`, en: `${look.name}, new session`, ja: `${look.name}、新規セッション` }) : look.name}
            onPress={() => {
              haptics.selection();
              router.push({ pathname: "/new", params: { agent: agent.id } });
            }}
            style={({ pressed }) => ({
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              opacity: ready && pressed ? 0.65 : 1,
            })}
          >
            <AgentTile agent={agent.id} size={34} dimmed={!agent.installed} />
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text
                  numberOfLines={1}
                  style={[type.callout, { fontWeight: "600", color: colors.label, flexShrink: 1 }]}
                >
                  {look.name}
                </Text>
                {tierLabel ? (
                  <View
                    style={{
                      paddingHorizontal: 6,
                      paddingVertical: 1,
                      borderRadius: radius.chip,
                      borderCurve: "continuous",
                      backgroundColor: agent.tier === "multi_client" ? colors.accentSoft : colors.fill,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        type.caption,
                        {
                          fontWeight: "600",
                          color: agent.tier === "multi_client" ? colors.accent : colors.secondaryLabel,
                        },
                      ]}
                    >
                      {tierLabel}
                    </Text>
                  </View>
                ) : null}
              </View>
              <Text
                numberOfLines={2}
                style={[type.footnote, { color: missing ? colors.waiting : colors.secondaryLabel }]}
              >
                {detail}
              </Text>
            </View>
          </Pressable>
          {missing ? <Icon sf="exclamationmark.circle.fill" md="error" size={16} color={colors.waiting} /> : null}
          {agent.capabilities.acp ? (
            <Button
              title={
                pending ? `${pick({ zh: "等你处理", en: "Needs You", ja: "確認待ち" })} ${pending}` : t("nav.settings")
              }
              size="small"
              variant={pending ? "warning" : "plain"}
              onPress={() => router.push({ pathname: "/acp", params: { agent: agent.id } })}
            />
          ) : ready ? (
            <Icon sf="chevron.right" md="chevron_right" size={12} color={colors.tertiaryLabel} weight="semibold" />
          ) : null}
        </View>
        {missing && login ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              marginLeft: 46,
              padding: 10,
              borderRadius: radius.control,
              borderCurve: "continuous",
              backgroundColor: colors.code,
            }}
          >
            <Text
              selectable
              style={{
                flex: 1,
                fontFamily: mono,
                fontSize: 13,
                color: colors.codeText,
              }}
            >
              {login}
            </Text>
            <Button
              title={copied ? t("common.copied") : t("common.copy")}
              size="small"
              icon={{
                sf: copied ? "checkmark" : "doc.on.doc",
                md: copied ? "check" : "content_copy",
              }}
              onPress={() => {
                void Clipboard.setStringAsync(login);
                haptics.success();
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

function CatalogAgentRow({ agent, first }: { agent: AgentInfo; first: boolean }) {
  const { t, pick } = useLocale();
  const look = agentLook(agent.id, agent.label);
  const [copied, setCopied] = useState(false);
  const install = look.install;

  return (
    <View>
      {first ? null : (
        <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.separator, marginLeft: 38 }} />
      )}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 }}>
        <AgentTile agent={agent.id} size={28} dimmed />
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text numberOfLines={1} style={[type.subhead, { fontWeight: "500", color: colors.label }]}>
            {look.name}
          </Text>
          <Text
            numberOfLines={1}
            style={[
              install ? { fontFamily: mono, fontSize: 11, lineHeight: 15 } : type.caption,
              { color: colors.tertiaryLabel },
            ]}
          >
            {install ??
              pick({ zh: "在电脑安装后自动识别", en: "Auto-detected once installed", ja: "インストール後に自動検出" })}
          </Text>
        </View>
        {install ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${t("common.copy")} ${look.name}`}
            hitSlop={8}
            onPress={() => {
              void Clipboard.setStringAsync(install);
              haptics.success();
              setCopied(true);
              setTimeout(() => setCopied(false), 1800);
            }}
            style={({ pressed }) => ({
              paddingHorizontal: 9,
              paddingVertical: 4,
              borderRadius: radius.chip,
              borderCurve: "continuous",
              backgroundColor: copied ? colors.okSoft : colors.fill,
              opacity: pressed ? 0.65 : 1,
            })}
          >
            <Text style={[type.caption, { fontWeight: "600", color: copied ? colors.ok : colors.secondaryLabel }]}>
              {copied ? t("common.copied") : t("common.copy")}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function UninstalledAgentsCatalog({ agents }: { agents: AgentInfo[] }) {
  const { pick } = useLocale();
  const [open, setOpen] = useState(false);
  const domestic = useMemo(
    () => agents.filter((agent) => agentLook(agent.id, agent.label).group === "domestic"),
    [agents],
  );
  const global = useMemo(
    () => agents.filter((agent) => agentLook(agent.id, agent.label).group !== "domestic"),
    [agents],
  );
  const preview = useMemo(() => [...domestic, ...global].slice(0, 6), [domestic, global]);

  if (!agents.length) return null;

  return (
    <View>
      <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.separator }} />
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => {
          haptics.selection();
          setOpen((value) => !value);
        }}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          minHeight: 46,
          paddingVertical: 10,
          opacity: pressed ? 0.65 : 1,
        })}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text numberOfLines={1} style={[type.subhead, { fontWeight: "500", color: colors.secondaryLabel }]}>
            {pick({
              zh: `更多支持的 Agent（未安装 ${agents.length}）`,
              en: `More Supported Agents (${agents.length})`,
              ja: `その他の対応 Agent（未導入 ${agents.length}）`,
            })}
          </Text>
          {!open ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5, marginTop: 3 }}>
              {preview.map((agent) => (
                <AgentTile key={agent.id} agent={agent.id} size={20} dimmed />
              ))}
              {agents.length > preview.length ? (
                <Text
                  style={[type.caption, { color: colors.tertiaryLabel, marginLeft: 2, fontVariant: ["tabular-nums"] }]}
                >
                  +{agents.length - preview.length}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
        <AnimatedChevron open={open} size={12} color={colors.tertiaryLabel} />
      </Pressable>

      <SmoothDisclosure open={open}>
        <View style={{ paddingBottom: 8, gap: 10 }}>
          {domestic.length > 0 ? (
            <View style={{ gap: 2 }}>
              <Text
                style={[
                  type.caption,
                  { fontWeight: "600", color: colors.tertiaryLabel, paddingTop: 2, paddingBottom: 4 },
                ]}
              >
                {pick({ zh: "国产主流", en: "Chinese Coding Agents", ja: "中国主要 Agent" })}
              </Text>
              {domestic.map((agent, index) => (
                <CatalogAgentRow key={agent.id} agent={agent} first={index === 0} />
              ))}
            </View>
          ) : null}
          {global.length > 0 ? (
            <View style={{ gap: 2 }}>
              <Text
                style={[
                  type.caption,
                  { fontWeight: "600", color: colors.tertiaryLabel, paddingTop: 4, paddingBottom: 4 },
                ]}
              >
                {pick({ zh: "国际与开源", en: "Global & Open Source", ja: "グローバル / OSS" })}
              </Text>
              {global.map((agent, index) => (
                <CatalogAgentRow key={agent.id} agent={agent} first={index === 0} />
              ))}
            </View>
          ) : null}
        </View>
      </SmoothDisclosure>
    </View>
  );
}

type PairedDevice = GatewayStatus["devices"][number];

function DeviceRow({ device, own, onRemove }: { device: PairedDevice; own: boolean; onRemove: () => void }) {
  const { t, pick } = useLocale();
  return (
    <View>
      <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.separator, marginLeft: 44 }} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10 }}>
        <View
          style={{
            width: 32,
            height: 32,
            borderRadius: radius.control,
            borderCurve: "continuous",
            backgroundColor: colors.fill,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon sf="iphone" md="smartphone" size={16} color={colors.label} />
        </View>
        <View style={{ flex: 1, gap: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={[type.callout, { flexShrink: 1, fontWeight: "500", color: colors.label }]}>
              {device.name || pick({ zh: "手机", en: "Device", ja: "デバイス" })}
            </Text>
            {own ? (
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 1,
                  borderRadius: radius.chip,
                  borderCurve: "continuous",
                  backgroundColor: colors.fill,
                }}
              >
                <Text style={[type.caption, { color: colors.label, fontWeight: "600" }]}>
                  {pick({ zh: "本机", en: "This device", ja: "この端末" })}
                </Text>
              </View>
            ) : null}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <LinkDot health={device.online ? "online" : "offline"} />
            <Text numberOfLines={1} style={[type.footnote, { flex: 1, color: colors.secondaryLabel }]}>
              {device.online ? t("connection.online") : t("connection.offline")} · {relativeTime(device.pairedAt)}
            </Text>
          </View>
        </View>
        <Pressable
          onPress={onRemove}
          accessibilityRole="button"
          accessibilityLabel={t("session.delete")}
          hitSlop={10}
          style={({ pressed }) => ({ paddingHorizontal: 6, paddingVertical: 6, opacity: pressed ? 0.6 : 1 })}
        >
          <Text style={[type.subhead, { color: colors.danger }]}>{pick({ zh: "移除", en: "Remove", ja: "削除" })}</Text>
        </Pressable>
      </View>
    </View>
  );
}

function ComputerPanel({
  title,
  children,
  expanded = true,
  onToggle,
  onAdd,
  detail,
}: {
  title: string;
  children: ReactNode;
  expanded?: boolean;
  onToggle?: () => void;
  onAdd?: () => void;
  detail?: string;
}) {
  const control = (icon: ReactNode) => (
    <View
      style={{
        width: 26,
        height: 26,
        borderRadius: 13,
        backgroundColor: colors.fill,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {icon}
    </View>
  );

  if (onToggle && !expanded) {
    return (
      <View
        style={{
          backgroundColor: colors.card,
          borderRadius: radius.card,
          borderCurve: "continuous",
          overflow: "hidden",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", minHeight: 48, paddingHorizontal: 16, gap: 10 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: false }}
            onPress={onToggle}
            style={({ pressed }) => ({
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingVertical: 12,
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Text
              accessibilityRole="header"
              style={[type.callout, { flex: 1, fontWeight: "500", color: colors.label }]}
            >
              {title}
            </Text>
            {/* Capped: a long gateway error here used to take the whole row and push the chevron out. */}
            {detail ? (
              <Text numberOfLines={1} style={[type.subhead, { flexShrink: 1, maxWidth: "55%", color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
                {detail}
              </Text>
            ) : null}
            <Icon sf="chevron.down" md="expand_more" size={12} color={colors.tertiaryLabel} weight="semibold" />
          </Pressable>
          {onAdd ? (
            <Pressable
              accessibilityRole="button"
              onPress={onAdd}
              hitSlop={8}
              style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
            >
              {control(<Icon sf="plus" md="add" size={14} color={colors.accent} weight="semibold" />)}
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  }

  return (
    <View style={{ gap: 7 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12 }}>
        <Pressable
          accessibilityRole={onToggle ? "button" : "header"}
          accessibilityState={onToggle ? { expanded } : undefined}
          disabled={!onToggle}
          onPress={onToggle}
          hitSlop={6}
          style={({ pressed }) => ({
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            opacity: onToggle && pressed ? 0.6 : 1,
          })}
        >
          <Text style={[type.footnote, { flex: 1, fontWeight: "600", color: colors.secondaryLabel }]}>{title}</Text>
          {detail ? (
            <Text numberOfLines={1} style={[type.footnote, { flexShrink: 1, maxWidth: "55%", color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>
              {detail}
            </Text>
          ) : null}
          {onToggle ? (
            <Icon sf="chevron.up" md="expand_less" size={11} color={colors.tertiaryLabel} weight="semibold" />
          ) : null}
        </Pressable>
        {onAdd ? (
          <Pressable
            accessibilityRole="button"
            onPress={onAdd}
            hitSlop={8}
            style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
          >
            {control(<Icon sf="plus" md="add" size={14} color={colors.accent} weight="semibold" />)}
          </Pressable>
        ) : null}
      </View>
      <View
        style={{
          backgroundColor: colors.card,
          borderRadius: radius.card,
          borderCurve: "continuous",
          paddingHorizontal: 16,
          paddingVertical: 4,
        }}
      >
        {children}
      </View>
    </View>
  );
}

function DevicesSection({ defaultExpanded }: { defaultExpanded: boolean }) {
  const { link } = useConnection();
  const { t, pick } = useLocale();
  const online = useClient((state) => state.status === "online");
  const [gateway, setGateway] = useState<GatewayStatus | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(defaultExpanded);

  useEffect(() => {
    setExpanded(defaultExpanded);
  }, [defaultExpanded]);

  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    link
      .call("gateway.status", {})
      .then((status) => !cancelled && setGateway(status))
      .catch(() => {});
    const off = link.on("gateway.changed", setGateway);
    return () => {
      cancelled = true;
      off();
    };
  }, [link, online]);

  if (!gateway) return null;
  const off = gateway.status === "off";
  const up = gateway.status === "online";
  const own = deviceIdentity().id;
  const state = up
    ? t("connection.online")
    : gateway.status === "connecting"
      ? t("connection.connecting")
      : `${t("connection.offline")}${gateway.error ? ` · ${gateway.error.message}` : ""}`;

  const remove = (device: PairedDevice) => {
    Alert.alert(
      pick({
        zh: `移除「${device.name || "手机"}」？`,
        en: `Remove "${device.name || "Device"}"?`,
        ja: `「${device.name || "デバイス"}」を削除しますか？`,
      }),
      pick({
        zh: "移除后这台设备将无法再连接这台电脑。",
        en: "This device will no longer be able to connect to this computer.",
        ja: "削除すると、この端末からこの PC へ接続できなくなります。",
      }),
      [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: pick({ zh: "移除", en: "Remove", ja: "削除" }),
          style: "destructive",
          onPress: () => {
            setRemoving(device.id);
            link
              .call("devices.revoke", { deviceId: device.id })
              .then(() => link.call("gateway.status", {}).then(setGateway))
              .then(() => haptics.success())
              .catch((reason: unknown) => {
                haptics.error();
                Alert.alert(
                  pick({ zh: "移除失败", en: "Remove failed", ja: "削除に失敗しました" }),
                  reason instanceof Error ? reason.message : String(reason),
                );
              })
              .finally(() => setRemoving(null));
          },
        },
      ],
    );
  };

  return (
    <ComputerPanel
      title={pick({ zh: "连接与配对设备", en: "Relay & Paired Devices", ja: "中継とペアリング端末" })}
      expanded={expanded}
      onToggle={() => {
        haptics.selection();
        setExpanded((value) => !value);
      }}
      detail={gateway.devices.length > 0 ? String(gateway.devices.length) : state}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10 }}>
        <View
          style={{
            width: 32,
            height: 32,
            borderRadius: radius.control,
            borderCurve: "continuous",
            backgroundColor: colors.fill,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon
            sf="antenna.radiowaves.left.and.right"
            md="cell_tower"
            size={16}
            color={off ? colors.tertiaryLabel : colors.label}
          />
        </View>
        <View style={{ flex: 1, gap: 1 }}>
          <Text numberOfLines={1} style={[type.callout, { fontWeight: "500", color: colors.label }]}>
            {off ? t("connection.lanDirect") : hostOf(gateway.url ?? "")}
          </Text>
          {off ? (
            <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
              {pick({ zh: "仅限同一局域网直连", en: "Local Wi-Fi only", ja: "同一ネットワーク内のみ" })}
            </Text>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <LinkDot
                health={
                  up ? "online" : gateway.status === "connecting" ? "connecting" : gateway.error ? "error" : "offline"
                }
              />
              <Text numberOfLines={1} style={[type.footnote, { flex: 1, color: colors.secondaryLabel }]}>
                {state}
              </Text>
            </View>
          )}
        </View>
      </View>
      {gateway.devices.length > 0
        ? gateway.devices.map((device) => (
            <View key={device.id} style={{ opacity: removing === device.id ? 0.4 : 1 }}>
              <DeviceRow device={device} own={device.id === own} onRemove={() => remove(device)} />
            </View>
          ))
        : null}
    </ComputerPanel>
  );
}

export function ComputerDetailsScreen() {
  const { computer } = useConnection();
  return <Details key={computer.key} />;
}

function Details() {
  const { t, pick } = useLocale();
  const { link } = useConnection();
  const { computer, name, machine, profile, description, transport } = useComputerPresentation();
  const online = useClient((s) => s.status === "online");
  const [agentsExpanded, setAgentsExpanded] = useState(false);
  const [checkingUpgrade, setCheckingUpgrade] = useState(false);
  const insets = usePageInsets();
  const data = useMachineMetrics();
  const supportsRemoteUpgrade = online && hasHostFeature(machine, "remoteUpgrade");

  const handleRemoteUpgrade = async () => {
    if (checkingUpgrade || !online) return;
    haptics.selection();
    setCheckingUpgrade(true);
    try {
      const status = await link.call("machine.upgrade", { action: "check" }, 15_000);
      if (!status.supported) {
        Alert.alert(
          pick({ zh: "远程更新", en: "Remote Update", ja: "リモート更新" }),
          status.reason ?? pick({ zh: "目标电脑暂不支持远程更新。", en: "This computer does not support remote updates.", ja: "この PC はリモート更新に対応していません。" }),
        );
        return;
      }
      if (status.state === "running") {
        Alert.alert(
          pick({ zh: "正在更新", en: "Updating", ja: "更新中" }),
          status.message ?? pick({ zh: "目标电脑正在后台更新，完成后将自动重连。", en: "Update in progress. It will reconnect automatically.", ja: "更新を実行中です。完了後に自動で再接続します。" }),
        );
        return;
      }
      if (!status.latestVersion) {
        Alert.alert(
          pick({ zh: "无法获取更新信息", en: "Update Check Failed", ja: "更新を確認できません" }),
          pick({
            zh: `无法从 ${name} 连接更新源获取最新版本号，请检查目标电脑网络连接后重试。`,
            en: `Could not reach the update server from ${name}. Check its network connection and try again.`,
            ja: `${name} から更新サーバーへ接続できませんでした。ネットワーク接続を確認して再試行してください。`,
          }),
        );
        return;
      }
      if (!status.updateAvailable) {
        Alert.alert(
          pick({ zh: "已是最新版本", en: "Up to Date", ja: "最新です" }),
          pick({
            zh: `${name} 当前已是最新版本（v${status.currentVersion}）。`,
            en: `${name} is already on the latest version (v${status.currentVersion}).`,
            ja: `${name} はすでに最新バージョン（v${status.currentVersion}）です。`,
          }),
        );
        return;
      }
      const targetVersion = status.latestVersion;
      const baseBody =
        status.mode === "interactive"
          ? pick({
              zh: `将在 ${name} 上打开 LinkShell 更新窗口（v${status.currentVersion} → v${targetVersion}）。\n\n该电脑为 Mac 桌面独立版，需在目标电脑确认安装；原账号登录态与设备配对会保留。`,
              en: `Open the LinkShell updater on ${name} (v${status.currentVersion} → v${targetVersion})?\n\nStandalone Mac apps require confirming installation on that Mac; your sign-in and pairings stay intact.`,
              ja: `${name} で LinkShell 更新ウィンドウ（v${status.currentVersion} → v${targetVersion}）を開きますか？\n\nMac 単体版は本体でインストール確認が必要です（ログイン状態とペアリングは保持されます）。`,
            })
          : status.activeTurns > 0
            ? pick({
                zh: `将 ${name} 从 v${status.currentVersion} 更新至 v${targetVersion}？\n\n当前有 ${status.activeTurns} 个正在运行的对话会被中断；更新前会校验本地登录凭据，保留原账号登录态与设备配对，完成后自动重连。`,
                en: `Update ${name} from v${status.currentVersion} to v${targetVersion}?\n\n${status.activeTurns} active conversation(s) will be interrupted. Local credentials are verified first so your login and pairings stay intact.`,
                ja: `${name} を v${status.currentVersion} から v${targetVersion} に更新しますか？\n\n実行中の ${status.activeTurns} 件の会話は中断されます。認証情報を事前検証し、ログイン状態とペアリングを保持して自動再接続します。`,
              })
            : pick({
                zh: `将 ${name} 从 v${status.currentVersion} 更新至 v${targetVersion}？\n\n更新前会校验本地登录凭据，保留原账号登录态与设备配对，完成后自动重连。`,
                en: `Update ${name} from v${status.currentVersion} to v${targetVersion}?\n\nLocal credentials are verified beforehand so your account login and paired devices stay intact, and it will reconnect automatically.`,
                ja: `${name} を v${status.currentVersion} から v${targetVersion} に更新しますか？\n\n認証情報を事前検証し、ログイン状態とペアリングを保持したまま自動で再接続します。`,
              });
      const body =
        status.state === "failed" && status.message
          ? `${status.message}\n\n${baseBody}`
          : baseBody;
      Alert.alert(
        pick({ zh: "发现新版本", en: "Update Available", ja: "新しいバージョン" }),
        body,
        [
          { text: t("common.cancel"), style: "cancel" },
          {
            text: pick({ zh: "立即更新", en: "Update Now", ja: "今すぐ更新" }),
            onPress: () => {
              void link
                .call("machine.upgrade", { action: "start", force: status.activeTurns > 0 }, 20_000)
                .then((started) => {
                  haptics.success();
                  Alert.alert(
                    pick({ zh: "已开始更新", en: "Update Started", ja: "更新を開始しました" }),
                    started.message ??
                      pick({
                        zh: `${name} 正在后台更新至 v${targetVersion}（保留登录态），完成后将自动重连。`,
                        en: `${name} is updating to v${targetVersion} (login preserved) and will reconnect automatically.`,
                        ja: `${name} を v${targetVersion} に更新中です（ログイン状態は保持されます）。完了後に自動再接続します。`,
                      }),
                  );
                })
                .catch((reason: unknown) => {
                  haptics.error();
                  Alert.alert(
                    pick({ zh: "更新失败", en: "Update Failed", ja: "更新に失敗しました" }),
                    reason instanceof Error ? reason.message : String(reason),
                  );
                });
            },
          },
        ],
      );
    } catch (reason) {
      haptics.error();
      Alert.alert(
        pick({ zh: "检查更新失败", en: "Check Failed", ja: "確認に失敗しました" }),
        reason instanceof Error ? reason.message : String(reason),
      );
    } finally {
      setCheckingUpgrade(false);
    }
  };
  const agents = useMemo(
    () => [...(machine?.agents ?? [])].sort((a, b) => Number(b.installed) - Number(a.installed)),
    [machine],
  );
  const installedAgents = useMemo(() => agents.filter((agent) => agent.installed), [agents]);
  const uninstalledAgents = useMemo(() => agents.filter((agent) => !agent.installed), [agents]);
  const agentPanel = (
    <ComputerPanel
      title="Agent"
      expanded={agentsExpanded}
      onToggle={() => {
        haptics.selection();
        setAgentsExpanded((value) => !value);
      }}
      detail={
        installedAgents.length > 0
          ? pick({
              zh: `已安装 ${installedAgents.length}`,
              en: `${installedAgents.length} ready`,
              ja: `${installedAgents.length} 件利用可`,
            })
          : online
            ? "0"
            : t("connection.offline")
      }
    >
      {installedAgents.length === 0 ? (
        <Text style={[type.subhead, { color: colors.secondaryLabel, paddingTop: 10, paddingBottom: 14 }]}>
          {online
            ? pick({
                zh: "这台电脑上还没有检测到已安装的 Agent，可展开下方列表复制安装命令。",
                en: "No coding agents detected yet. Expand the list below for install commands.",
                ja: "導入済み Agent がありません。下の一覧からインストールコマンドをコピーできます。",
              })
            : t("connection.offline")}
        </Text>
      ) : (
        installedAgents.map((agent, index) => (
          <AgentRow key={agent.id} agent={agent} first={index === 0} online={online} />
        ))
      )}

      <UninstalledAgentsCatalog agents={uninstalledAgents} />

      {online ? (
        <View>
          <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.separator }} />
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              haptics.selection();
              router.push("/acp");
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              minHeight: 44,
              paddingVertical: 10,
              opacity: pressed ? 0.65 : 1,
            })}
          >
            <Icon sf="plus.circle" md="add_circle_outline" size={18} color={colors.accent} />
            <Text style={[type.subhead, { flex: 1, fontWeight: "500", color: colors.accent }]}>
              {pick({ zh: "自定义 ACP 连接", en: "Custom ACP Agents", ja: "カスタム ACP 設定" })}
            </Text>
            <Icon sf="chevron.right" md="chevron_right" size={12} color={colors.tertiaryLabel} weight="semibold" />
          </Pressable>
        </View>
      ) : null}
    </ComputerPanel>
  );

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      onAccessibilityEscape={() => router.back()}
      style={{ flex: 1, backgroundColor: colors.sheet }}
      contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: sheetBottom(insets.bottom), gap: 16 }}
    >
      <ComputerSheetHeading title={pick({ zh: "主机详情", en: "Computer details", ja: "コンピュータの詳細" })} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
        <ComputerArt profile={profile} />
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={[type.headline, { color: colors.label }]}>{name}</Text>
          {description ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{description}</Text> : null}
          {machine?.naming?.defaultName && machine.naming.defaultName !== name ? (
            <Text selectable style={[type.footnote, { color: colors.secondaryLabel }]}>
              {machine.naming.defaultName}
            </Text>
          ) : null}
        </View>
      </View>
      {online ? (
        <>
          {/* Align with docs/design/visual-system.md: mobile resources use compact info rows directly with trend history collapsed by default. */}
          <ComputerMetrics data={data} />
          {agentPanel}
          <ComputerAction
            label={t("nav.usage")}
            icon={{ sf: "chart.bar", md: "bar_chart" }}
            onPress={() => router.push("/usage")}
          />
          <DevicesSection defaultExpanded={false} />
        </>
      ) : null}
      <View style={{ borderRadius: radius.card, backgroundColor: colors.sheetCard, paddingHorizontal: 14 }}>
        <ComputerAction
          label={pick({ zh: "连接方式", en: "Connection", ja: "接続方式" })}
          detail={transport}
          icon={{ sf: "network", md: "lan" }}
          onPress={() => router.push("/connect")}
        />
        <ComputerAction
          label={pick({ zh: "电脑名称", en: "Computer name", ja: "コンピュータ名" })}
          detail={name}
          icon={{ sf: "pencil", md: "edit" }}
          onPress={() => router.push({ pathname: "/rename-computer", params: { computer: computer.key } })}
        />
        {supportsRemoteUpgrade ? (
          <ComputerAction
            label={
              checkingUpgrade
                ? pick({ zh: "正在检查更新…", en: "Checking for updates…", ja: "更新を確認中…" })
                : pick({ zh: "远程检查更新", en: "Check & update host", ja: "リモート更新を確認" })
            }
            detail={machine?.hostVersion ? `v${machine.hostVersion}` : undefined}
            icon={{ sf: "arrow.triangle.2.circlepath", md: "system_update" }}
            onPress={() => void handleRemoteUpgrade()}
          />
        ) : null}
      </View>
      {machine?.hostVersion ? (
        <Text style={[type.footnote, { textAlign: "center", color: colors.secondaryLabel }]}>
          LinkShell Host · v{machine.hostVersion}
        </Text>
      ) : null}
    </ScrollView>
  );
}
