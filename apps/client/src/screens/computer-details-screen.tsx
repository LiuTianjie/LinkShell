import {
  formatUpgradeElapsed,
  hasHostFeature,
  isRemoteUpgradeInFlight,
  remoteUpgradeChannelLabel,
  remoteUpgradePhaseLabel,
  remoteUpgradeSteps,
  type RemoteUpgradeEntry,
} from "@linkshell/client-core";
import type { AgentInfo, GatewayStatus, SessionSummary } from "@linkshell/wire";
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Alert, Pressable, ScrollView, View } from "react-native";
import { usePageInsets } from "@/components/adaptive-page";
import { Text } from "@/components/fixed-text";
import { needsAttention, sessionTitle } from "@/lib/describe";
import { openSession } from "@/components/session-row";
import { openPreview } from "@/components/port-row";
import { usePorts } from "@/lib/ports";
import { AgentTile } from "@/components/agent-tile";
import { Icon } from "@/components/icon";
import { Button } from "@/components/button";
import { relativeTime } from "@/lib/format";
import { formatConnectionDetail } from "@/components/connection-banner";
import { ComputerArt } from "@/components/computer-art";
import { ComputerMetrics } from "@/components/computer-metrics";
import { SettingsDivider, SettingsRow, SettingsSection } from "@/components/settings-list";
import { ComputerAction, useComputerPresentation } from "@/components/computer-controls";
import { SheetHeader } from "@/components/sheet-header";
import { useClient, useConnection, useConnectionFor } from "@/lib/client";
import {
  checkMobileRemoteUpgrade,
  dismissMobileRemoteUpgrade,
  observeMobileRemoteUpgrade,
  startMobileRemoteUpgrade,
  useMobileRemoteUpgrade,
} from "@/lib/remote-upgrade-store";
import { haptics } from "@/lib/haptics";
import { useDesktopUnlockStore } from "@/lib/desktop-unlock";
import { deviceIdentity } from "@/lib/identity";
import { useLocale } from "@/lib/locale";
import { useMachineMetrics } from "@/lib/machine-metrics";
import { sheetBottom } from "@/lib/sheet-bottom";
import { agentCapabilityTags, agentLook, tierCopy } from "@/theme/agents";
import { colors } from "@/theme/colors";
import { listLayout, mono, radius, type } from "@/theme/type";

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

/** Where a row's text starts: the sheet's one text edge, past the icon column. */
const TEXT_INSET = listLayout.icon + listLayout.gap;

/** What an expanded row opened: the same rows, continuing on the text edge. */
function Nested({ children }: { children: ReactNode }) {
  return <View style={{ paddingLeft: TEXT_INSET }}>{children}</View>;
}

function AgentRow({ agent, online }: { agent: AgentInfo; online: boolean }) {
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
  // How it works with the phone leads the facts, as words: a tag per agent made the list a row of badges.
  const detail = missing
    ? (agent.auth?.hint ?? pick({ zh: "还没登录", en: "Not signed in", ja: "未ログイン" }))
    : [tierCopy[agent.tier]?.label, agent.version ? `v${agent.version.replace(/^v/i, "")}` : undefined, auth, ...capabilities]
        .filter(Boolean)
        .join(" · ") || pick({ zh: "可用", en: "Ready", ja: "利用可能" });

  return (
    <View>
      <SettingsDivider inset={TEXT_INSET} />
      <View style={{ minHeight: 52, flexDirection: "row", alignItems: "center", gap: listLayout.gap }}>
        <Pressable
          disabled={!ready}
          accessibilityRole={ready ? "button" : undefined}
          accessibilityLabel={ready ? pick({ zh: `${look.name}，新建会话`, en: `${look.name}, new session`, ja: `${look.name}、新規セッション` }) : look.name}
          onPress={() => {
            haptics.selection();
            router.replace({ pathname: "/new", params: { agent: agent.id } });
          }}
          style={({ pressed }) => ({
            flex: 1,
            minWidth: 0,
            minHeight: 52,
            paddingVertical: 10,
            flexDirection: "row",
            alignItems: "center",
            gap: listLayout.gap,
            opacity: ready && pressed ? 0.6 : 1,
          })}
        >
          <AgentTile agent={agent.id} size={listLayout.icon} dimmed={!agent.installed} />
          <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
            <Text numberOfLines={1} style={[type.callout, { color: colors.label }]}>
              {look.name}
            </Text>
            <Text numberOfLines={2} style={[type.footnote, { color: missing ? colors.waiting : colors.secondaryLabel }]}>
              {detail}
            </Text>
          </View>
        </Pressable>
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
          <Icon sf="chevron.right" md="chevron_right" size={13} color={colors.quaternaryLabel} weight="semibold" />
        ) : null}
      </View>
      {missing && login ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            marginLeft: TEXT_INSET,
            marginBottom: 10,
            paddingLeft: 12,
            paddingRight: 4,
            borderRadius: radius.control,
            borderCurve: "continuous",
            backgroundColor: colors.code,
          }}
        >
          <Text selectable style={{ flex: 1, fontFamily: mono, fontSize: 13, color: colors.codeText }}>
            {login}
          </Text>
          <Button
            title={copied ? t("common.copied") : t("common.copy")}
            size="small"
            variant="plain"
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
  );
}

function CatalogAgentRow({ agent }: { agent: AgentInfo }) {
  const { t, pick } = useLocale();
  const look = agentLook(agent.id, agent.label);
  const [copied, setCopied] = useState(false);
  const install = look.install;

  return (
    <View>
      <SettingsDivider inset={TEXT_INSET} />
      <View style={{ minHeight: 52, paddingVertical: 4, flexDirection: "row", alignItems: "center", gap: listLayout.gap }}>
        <AgentTile agent={agent.id} size={listLayout.icon} dimmed />
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text numberOfLines={1} style={[type.callout, { color: colors.label }]}>
            {look.name}
          </Text>
          <Text
            numberOfLines={1}
            style={[
              install ? { fontFamily: mono, fontSize: 12, lineHeight: 16 } : type.footnote,
              { color: colors.tertiaryLabel },
            ]}
          >
            {install ??
              pick({ zh: "在电脑安装后自动识别", en: "Auto-detected once installed", ja: "インストール後に自動検出" })}
          </Text>
        </View>
        {install ? (
          <Button
            title={copied ? t("common.copied") : t("common.copy")}
            accessibilityLabel={`${t("common.copy")} ${look.name}`}
            size="small"
            variant="plain"
            onPress={() => {
              void Clipboard.setStringAsync(install);
              haptics.success();
              setCopied(true);
              setTimeout(() => setCopied(false), 1800);
            }}
          />
        ) : null}
      </View>
    </View>
  );
}

function CatalogGroup({ title, agents }: { title: string; agents: AgentInfo[] }) {
  if (!agents.length) return null;
  return (
    <View>
      <Text style={[type.footnote, { color: colors.secondaryLabel, paddingLeft: TEXT_INSET, paddingTop: 10, paddingBottom: 6 }]}>
        {title}
      </Text>
      {agents.map((agent) => (
        <CatalogAgentRow key={agent.id} agent={agent} />
      ))}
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

  if (!agents.length) return null;

  return (
    <View>
      <SettingsDivider inset={TEXT_INSET} />
      <ComputerAction
        icon={{ sf: "square.and.arrow.down", md: "download" }}
        label={pick({ zh: "更多支持的 Agent", en: "More supported agents", ja: "その他の対応 Agent" })}
        detail={pick({ zh: `未安装 ${agents.length}`, en: `${agents.length} not installed`, ja: `未導入 ${agents.length}` })}
        expanded={open}
        onPress={() => setOpen((value) => !value)}
      />
      {open ? (
        <>
          <CatalogGroup title={pick({ zh: "国产主流", en: "Chinese Coding Agents", ja: "中国主要 Agent" })} agents={domestic} />
          <CatalogGroup title={pick({ zh: "国际与开源", en: "Global & Open Source", ja: "グローバル / OSS" })} agents={global} />
        </>
      ) : null}
    </View>
  );
}

type PairedDevice = GatewayStatus["devices"][number];

function DeviceRow({ device, own, onRemove }: { device: PairedDevice; own: boolean; onRemove: () => void }) {
  const { t, pick } = useLocale();
  const name = device.name || pick({ zh: "手机", en: "Device", ja: "デバイス" });
  return (
    <View>
      <SettingsDivider inset={TEXT_INSET} />
      <SettingsRow
        icon={{ sf: "iphone", md: "smartphone" }}
        title={name}
        detail={[
          own ? pick({ zh: "本机", en: "This device", ja: "この端末" }) : undefined,
          device.online ? t("connection.online") : t("connection.offline"),
          relativeTime(device.pairedAt),
        ].filter(Boolean).join(" · ")}
        accessory={
          <Pressable
            onPress={onRemove}
            accessibilityRole="button"
            accessibilityLabel={`${pick({ zh: "移除", en: "Remove", ja: "削除" })} ${name}`}
            hitSlop={12}
            style={({ pressed }) => ({ minHeight: 32, justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
          >
            <Text style={[type.subhead, { color: colors.danger }]}>{pick({ zh: "移除", en: "Remove", ja: "削除" })}</Text>
          </Pressable>
        }
      />
    </View>
  );
}

function ComputerPanel({ title, children, expanded, onToggle, detail, icon }: {
  title: string;
  children: ReactNode;
  expanded: boolean;
  onToggle: () => void;
  detail?: string;
  icon: React.ComponentProps<typeof SettingsRow>["icon"];
}) {
  return (
    <View>
      <SettingsRow icon={icon} title={title} value={detail} expanded={expanded} onPress={onToggle} />
      {expanded ? children : null}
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
  const own = deviceIdentity().id;
  const state = gateway.status === "online"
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
    <>
    <SettingsDivider inset={TEXT_INSET} />
    <ComputerPanel
      icon={{ sf: "antenna.radiowaves.left.and.right", md: "cell_tower" }}
      // The row reports the computer's link to its relay and the phones paired through it, not this phone's connection.
      title={pick({ zh: "中继与配对设备", en: "Relay & Paired Devices", ja: "中継とペアリング端末" })}
      expanded={expanded}
      onToggle={() => {
        haptics.selection();
        setExpanded((value) => !value);
      }}
      detail={
        gateway.devices.length > 0
          ? pick({ zh: `${gateway.devices.length} 台设备`, en: `${gateway.devices.length} paired`, ja: `${gateway.devices.length} 台` })
          : off
            ? pick({ zh: "未启用中继", en: "Relay off", ja: "中継オフ" })
            : undefined
      }
    >
      <SettingsDivider inset={TEXT_INSET} />
      <Nested>
        <SettingsRow
          title={off ? t("connection.lanDirect") : hostOf(gateway.url ?? "")}
          detail={
            off
              ? pick({ zh: "未启用中继，仅限同一局域网直连", en: "No relay: local network only", ja: "中継なし：同一ネットワーク内のみ" })
              : pick({ zh: `中继${state}`, en: `Relay: ${state}`, ja: `中継：${state}` })
          }
        />
      </Nested>
      {gateway.devices.map((device) => (
        <View key={device.id} style={{ opacity: removing === device.id ? 0.4 : 1 }}>
          <DeviceRow device={device} own={device.id === own} onRemove={() => remove(device)} />
        </View>
      ))}
    </ComputerPanel>
    </>
  );
}

function RemoteUpgradeStatus({
  entry,
  name,
  onStart,
  onRecheck,
  onDismiss,
}: {
  entry: RemoteUpgradeEntry;
  name: string;
  onStart: () => void;
  onRecheck: () => void;
  onDismiss: () => void;
}) {
  const { locale, t, pick } = useLocale();
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const inFlight = isRemoteUpgradeInFlight(entry.stage);

  useEffect(() => {
    if (!inFlight) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [inFlight, entry.startedAt]);

  const title = remoteUpgradePhaseLabel(entry, locale);
  const showVersionDelta = Boolean(
    entry.fromVersion &&
      entry.targetVersion &&
      entry.fromVersion !== entry.targetVersion &&
      entry.stage !== "up_to_date",
  );
  const versionText = showVersionDelta
    ? `v${entry.fromVersion} → v${entry.targetVersion}`
    : entry.targetVersion
      ? `v${entry.targetVersion}`
      : entry.fromVersion
        ? `v${entry.fromVersion}`
        : undefined;
  const channelLabel =
    entry.channel && entry.channel !== "unknown"
      ? remoteUpgradeChannelLabel(entry.channel, locale)
      : undefined;

  const pct = Math.max(0, Math.min(100, Math.round(entry.progress)));
  const showProgressBar =
    entry.stage === "checking" ||
    entry.stage === "starting" ||
    entry.stage === "running" ||
    entry.stage === "reconnecting" ||
    entry.stage === "succeeded" ||
    (entry.stage === "failed" && entry.progress > 0);
  const showSteps =
    entry.mode !== "interactive" &&
    (entry.stage === "starting" ||
      entry.stage === "running" ||
      entry.stage === "reconnecting" ||
      entry.stage === "succeeded" ||
      (entry.stage === "failed" && entry.progress > 0));
  const steps = showSteps ? remoteUpgradeSteps(entry, locale) : [];

  const elapsed = inFlight
    ? formatUpgradeElapsed(entry.startedAt, now, locale)
    : entry.finishedAt && entry.startedAt && entry.stage === "succeeded"
      ? formatUpgradeElapsed(entry.startedAt, entry.finishedAt, locale)
      : undefined;
  const statsParts: string[] = [];
  if (entry.stage === "starting" || entry.stage === "running" || entry.stage === "reconnecting") {
    statsParts.push(`${pct}%`);
  }
  if (elapsed) {
    statsParts.push(elapsed);
  }

  const canDismiss =
    entry.stage !== "starting" &&
    entry.stage !== "running" &&
    entry.stage !== "reconnecting";
  const hasLogs = Boolean(entry.logTail && entry.logTail.length > 0);
  const latestDetail = entry.detail ?? entry.logTail?.at(-1);

  const tintColor =
    entry.stage === "succeeded" || entry.stage === "up_to_date"
      ? colors.ok
      : entry.stage === "failed"
        ? colors.danger
        : entry.stage === "unsupported" ||
            entry.stage === "reconnecting" ||
            entry.stage === "interactive"
          ? colors.waiting
          : colors.accent;

  const description = (() => {
    if (entry.stage === "available" && entry.fromVersion && entry.targetVersion) {
      if (entry.mode === "interactive") {
        return pick({
          zh: `将在 ${name} 上打开 LinkShell 更新窗口（v${entry.fromVersion} → v${entry.targetVersion}）。Mac 桌面独立版需在目标电脑确认安装；原账号登录态与设备配对会保留。`,
          en: `Open the LinkShell updater on ${name} (v${entry.fromVersion} → v${entry.targetVersion}). Standalone Mac apps require confirming installation on that Mac; sign-in and pairings stay intact.`,
          ja: `${name} で LinkShell 更新ウィンドウ（v${entry.fromVersion} → v${entry.targetVersion}）を開きます。Mac 単体版は本体で確認が必要です（ログイン状態とペアリングは保持されます）。`,
        });
      }
      if ((entry.activeTurns ?? 0) > 0) {
        return pick({
          zh: `当前有 ${entry.activeTurns} 个正在运行的对话会被中断；更新前会校验本地登录凭据，保留原账号登录态与设备配对，完成后自动重连。`,
          en: `${entry.activeTurns} active conversation(s) will be interrupted. Local credentials are verified first so sign-in and pairings stay intact, and it reconnects automatically.`,
          ja: `実行中の ${entry.activeTurns} 件の会話は中断されます。認証情報を事前検証し、ログイン状態とペアリングを保持して自動再接続します。`,
        });
      }
      return pick({
        zh: "更新前会校验本地登录凭据，保留原账号登录态与设备配对，完成后自动重连。",
        en: "Local credentials are verified beforehand so sign-in and paired devices stay intact, and it reconnects automatically.",
        ja: "認証情報を事前検証し、ログイン状態とペアリングを保持したまま自動で再接続します。",
      });
    }
    if (entry.stage === "reconnecting") {
      return pick({
        zh: "Host 重启期间会短暂断开连接（通常 5–15 秒），完成后将自动重连。",
        en: "The host disconnects briefly while restarting (usually 5–15s) and reconnects automatically.",
        ja: "ホスト再起動中は一時的に切断されます（通常 5〜15 秒）。完了後に自動で再接続します。",
      });
    }
    if (entry.stage === "interactive") {
      return (
        entry.message ??
        pick({
          zh: "请在目标 Mac 的 LinkShell 窗口确认安装；完成后此页面将自动同步新版本。",
          en: "Confirm installation in the LinkShell window on that Mac; this view updates automatically once it restarts.",
          ja: "対象の Mac 上でインストールを確認してください。再起動後に新バージョンが自動で反映されます。",
        })
      );
    }
    if (entry.stage === "succeeded") {
      return (
        entry.message ??
        pick({
          zh: "已保留原账号登录态与设备配对。",
          en: "Account sign-in and device pairings were preserved.",
          ja: "ログイン状態とペアリングは保持されました。",
        })
      );
    }
    if (entry.stage === "unsupported") return entry.message;
    if (entry.stage === "failed") return entry.error ?? entry.message;
    return undefined;
  })();

  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: listLayout.gap }}>
        <View style={{ width: listLayout.icon, alignItems: "center" }}>
          {inFlight ? (
            <ActivityIndicator size="small" color={tintColor} />
          ) : (
            <Icon
              sf={
                entry.stage === "succeeded" || entry.stage === "up_to_date"
                  ? "checkmark.circle.fill"
                  : entry.stage === "available"
                    ? "arrow.down.circle.fill"
                    : entry.stage === "unsupported"
                      ? "exclamationmark.triangle.fill"
                      : "exclamationmark.circle.fill"
              }
              md={
                entry.stage === "succeeded" || entry.stage === "up_to_date"
                  ? "check_circle"
                  : entry.stage === "available"
                    ? "system_update"
                    : entry.stage === "unsupported"
                      ? "warning"
                      : "error"
              }
              size={19}
              color={tintColor}
            />
          )}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={[type.callout, { color: colors.label }]}>{title}</Text>
          {versionText || channelLabel || statsParts.length > 0 ? (
            <Text style={[type.footnote, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
              {[versionText, channelLabel].filter(Boolean).join(" · ")}
              {statsParts.length > 0 ? (
                <Text style={{ color: tintColor, fontWeight: "600" }}>
                  {versionText || channelLabel ? " · " : ""}{statsParts.join(" · ")}
                </Text>
              ) : null}
            </Text>
          ) : null}
        </View>
        {canDismiss ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("common.close")}
            hitSlop={12}
            onPress={() => {
              haptics.selection();
              onDismiss();
            }}
            style={({ pressed }) => ({ width: 20, height: 20, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
          >
            <Icon sf="xmark" md="close" size={14} color={colors.secondaryLabel} weight="semibold" />
          </Pressable>
        ) : null}
      </View>

      {showProgressBar ? (
        <View
          accessibilityRole="progressbar"
          accessibilityValue={{ min: 0, max: 100, now: pct }}
          style={{
            height: 6,
            borderRadius: 3,
            backgroundColor: colors.fill,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              height: "100%",
              width: `${Math.max(inFlight ? 12 : 0, pct)}%`,
              borderRadius: 3,
              backgroundColor: tintColor,
            }}
          />
        </View>
      ) : null}

      {steps.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          {steps.map((step) => {
            const dotColor =
              step.state === "done"
                ? colors.ok
                : step.state === "active"
                  ? colors.accent
                  : step.state === "failed"
                    ? colors.danger
                    : colors.separator;
            const textColor =
              step.state === "active"
                ? colors.label
                : step.state === "failed"
                  ? colors.danger
                  : step.state === "done"
                    ? colors.secondaryLabel
                    : colors.tertiaryLabel;
            return (
              <View key={step.id} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dotColor }} />
                <Text
                  style={[
                    type.caption,
                    { color: textColor, fontWeight: step.state === "active" ? "600" : "400" },
                  ]}
                >
                  {step.label}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}

      {entry.stage === "available" && entry.priorFailure ? (
        <View
          style={{
            padding: 10,
            borderRadius: radius.control,
            borderCurve: "continuous",
            backgroundColor: colors.dangerSoft,
          }}
        >
          <Text style={[type.footnote, { color: colors.danger }]}>{entry.priorFailure}</Text>
        </View>
      ) : null}

      {description ? (
        <Text style={[type.footnote, { color: entry.stage === "failed" ? colors.danger : colors.secondaryLabel }]}>
          {description}
        </Text>
      ) : null}

      {latestDetail || hasLogs ? (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                fontFamily: mono,
                fontSize: 11,
                lineHeight: 15,
                color: colors.tertiaryLabel,
              }}
            >
              {latestDetail ?? ""}
            </Text>
            {hasLogs ? (
              <Pressable
                accessibilityRole="button"
                hitSlop={14}
                onPress={() => {
                  haptics.selection();
                  setLogsExpanded((v) => !v);
                }}
                style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
              >
                <Text style={[type.caption, { color: colors.accent, fontWeight: "600" }]}>
                  {logsExpanded
                    ? pick({ zh: "收起日志", en: "Hide Logs", ja: "ログを隠す" })
                    : pick({ zh: "查看日志", en: "View Logs", ja: "ログを見る" })}
                </Text>
              </Pressable>
            ) : null}
          </View>
          {logsExpanded && hasLogs ? (
            <View
              style={{
                padding: 10,
                borderRadius: radius.control,
                backgroundColor: colors.code,
              }}
            >
              <Text
                selectable
                style={{
                  fontFamily: mono,
                  fontSize: 11,
                  lineHeight: 16,
                  color: colors.codeText,
                }}
              >
                {entry.logTail!.join("\n")}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Dismissing is the x in the corner at every stage; the row below holds the one thing to do next. */}
      {entry.stage === "available" ? (
        <Button
          title={
            entry.mode === "interactive"
              ? pick({ zh: "在远端打开更新", en: "Open Updater", ja: "Mac で開く" })
              : pick({ zh: "立即更新", en: "Update Now", ja: "今すぐ更新" })
          }
          variant="primary"
          size="small"
          icon={{ sf: "arrow.down.circle", md: "system_update" }}
          onPress={onStart}
        />
      ) : entry.stage === "interactive" ? (
        <Button
          title={pick({ zh: "重新检查", en: "Check Again", ja: "再確認" })}
          variant="tonal"
          size="small"
          icon={{ sf: "arrow.clockwise", md: "refresh" }}
          onPress={onRecheck}
        />
      ) : entry.stage === "failed" ? (
        <Button
          title={pick({ zh: "重试", en: "Retry", ja: "再試行" })}
          variant="primary"
          size="small"
          icon={{ sf: "arrow.clockwise", md: "refresh" }}
          onPress={onRecheck}
        />
      ) : null}
    </View>
  );
}

function priority(s: SessionSummary) {
  return needsAttention(s) ? 2 : s.state === "running" ? 1 : 0;
}
function featured(sessions: Record<string, SessionSummary>) {
  let best: SessionSummary | undefined;
  for (const s of Object.values(sessions)) {
    if (s.archived) continue;
    if (!best || priority(s) > priority(best) || (priority(s) === priority(best) && s.updatedAt > best.updatedAt))
      best = s;
  }
  return best;
}

/** One glyph for a web server on the computer, wherever a row leads to one. */
const PORT_ICON = { sf: "globe", md: "language" } as const;

function RecentWork() {
  const { pick, t } = useLocale();
  const sessions = useClient((s) => s.sessions);
  const session = useMemo(() => featured(sessions), [sessions]);
  const { ports } = usePorts();
  return (
    <>
      {session ? (
        <>
          <ComputerAction label={sessionTitle(session)} icon={{ sf: "bubble.left", md: "chat_bubble" }}
            detail={pick({ zh: "会话", en: "Session", ja: "セッション" })} onPress={() => openSession(session.id)} />
          <SettingsDivider inset={TEXT_INSET} />
        </>
      ) : null}
      {ports?.slice(0, 2).map((port) => (
        <View key={port.port}>
          <ComputerAction label={port.title || "localhost"} icon={PORT_ICON}
            detail={`:${port.port}`} onPress={() => openPreview(port.port, port.title)} />
          <SettingsDivider inset={TEXT_INSET} />
        </View>
      ))}
      <ComputerAction label={t("nav.ports")} icon={PORT_ICON}
        detail={ports ? String(ports.length) : undefined} onPress={() => router.push("/ports")} />
    </>
  );
}

export function ComputerDetailsScreen() {
  const { computer } = useConnection();
  return <Details key={computer.key} />;
}

function Details() {
  const { t, pick, locale } = useLocale();
  const { computer, name, machine, profile, description, modelDetail, transport } = useComputerPresentation();
  const { link, store } = useConnectionFor(computer.key);
  const online = useClient((s) => s.status === "online");
  const statusDetail = useClient((s) => s.statusDetail);
  const connectionError = !online ? formatConnectionDetail(statusDetail, locale) : undefined;
  const [agentsExpanded, setAgentsExpanded] = useState(false);
  const insets = usePageInsets();
  const data = useMachineMetrics();
  const upgradeEntry = useMobileRemoteUpgrade(computer.key);
  const upgradeBusy =
    upgradeEntry?.stage !== "interactive" &&
    isRemoteUpgradeInFlight(upgradeEntry?.stage);
  const supportsRemoteUpgrade = online && hasHostFeature(machine, "remoteUpgrade");
  const desktopUnlockMeta = useDesktopUnlockStore((s) => s.entries[computer.key]);
  const desktopUnlockDetail = desktopUnlockMeta?.configured
    ? desktopUnlockMeta.autoPrompt
      ? pick({ zh: "自动唤起", en: "Auto", ja: "自動" })
      : pick({ zh: "已保存", en: "Saved", ja: "保存済み" })
    : pick({ zh: "未设置", en: "Off", ja: "未設定" });

  useEffect(() => {
    return observeMobileRemoteUpgrade({
      computerKey: computer.key,
      displayName: name,
      link,
      store,
    });
  }, [computer.key, name, link, store]);

  const handleRemoteUpgradeCheck = () => {
    if (upgradeBusy || !online) return;
    haptics.selection();
    void checkMobileRemoteUpgrade(
      { computerKey: computer.key, displayName: name, link, store },
      machine?.hostVersion,
    );
  };

  const handleRemoteUpgradeStart = () => {
    void startMobileRemoteUpgrade({
      computerKey: computer.key,
      displayName: name,
      link,
      store,
    });
  };
  const agents = useMemo(
    () => [...(machine?.agents ?? [])].sort((a, b) => Number(b.installed) - Number(a.installed)),
    [machine],
  );
  const installedAgents = useMemo(() => agents.filter((agent) => agent.installed), [agents]);
  const uninstalledAgents = useMemo(() => agents.filter((agent) => !agent.installed), [agents]);
  const agentPanel = (
    <ComputerPanel
      icon={{ sf: "terminal", md: "terminal" }}
      title={pick({ zh: "Agent 列表", en: "Agent list", ja: "Agent 一覧" })}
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
          : "0"
      }
    >
      {installedAgents.length === 0 ? (
        <>
          <SettingsDivider inset={TEXT_INSET} />
          <Nested>
            <Text style={[type.footnote, { color: colors.secondaryLabel, paddingVertical: 12 }]}>
              {pick({
                zh: "这台电脑上还没有检测到已安装的 Agent，可展开下方列表复制安装命令。",
                en: "No coding agents detected yet. Expand the list below for install commands.",
                ja: "導入済み Agent がありません。下の一覧からインストールコマンドをコピーできます。",
              })}
            </Text>
          </Nested>
        </>
      ) : (
        installedAgents.map((agent) => <AgentRow key={agent.id} agent={agent} online={online} />)
      )}

      <UninstalledAgentsCatalog agents={uninstalledAgents} />

      <SettingsDivider inset={TEXT_INSET} />
      <ComputerAction
        icon={{ sf: "plus.circle", md: "add_circle" }}
        label={pick({ zh: "自定义 ACP 连接", en: "Custom ACP Agents", ja: "カスタム ACP 設定" })}
        onPress={() => router.push("/acp")}
      />
    </ComputerPanel>
  );

  return (
    <View onAccessibilityEscape={() => router.back()} style={{ flex: 1, backgroundColor: colors.sheet }}>
      {/* Outside the scroll view: the title and the close button stay put on Android too. */}
      <SheetHeader title={pick({ zh: "主机详情", en: "Computer details", ja: "コンピュータの詳細" })} />
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: listLayout.inset,
          paddingTop: 16,
          paddingBottom: sheetBottom(insets.bottom),
          gap: listLayout.sectionGap,
        }}
      >
        <View style={{ gap: 10 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
            <ComputerArt profile={profile} />
            <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <Text style={[type.headline, { color: colors.label }]}>{name}</Text>
              {description ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{description}</Text> : null}
              {modelDetail ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{modelDetail}</Text> : null}
              {machine?.naming?.defaultName && machine.naming.defaultName !== name ? (
                <Text selectable style={[type.footnote, { color: colors.tertiaryLabel }]}>
                  {machine.naming.defaultName}
                </Text>
              ) : null}
            </View>
          </View>
          {connectionError && connectionError !== t("connection.offline") ? (
            <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{connectionError}</Text>
          ) : null}
        </View>
        {online ? (
          <>
            {/* docs/design/visual-system.md: resources are plain rows, the history stays folded until asked for. */}
            <ComputerMetrics data={data} />
            <SettingsSection title={pick({ zh: "会话与预览", en: "Sessions & previews", ja: "セッションとプレビュー" })}>
              <RecentWork />
            </SettingsSection>
            <SettingsSection title="Agent">
              {agentPanel}
              <SettingsDivider inset={TEXT_INSET} />
              <ComputerAction
                label={t("nav.usage")}
                icon={{ sf: "chart.bar", md: "bar_chart" }}
                onPress={() => router.push("/usage")}
              />
            </SettingsSection>
          </>
        ) : null}
        <SettingsSection title={pick({ zh: "电脑设置", en: "Computer settings", ja: "コンピュータ設定" })}>
          <ComputerAction
            label={pick({ zh: "电脑名称", en: "Computer name", ja: "コンピュータ名" })}
            detail={name}
            icon={{ sf: "pencil", md: "edit" }}
            onPress={() => router.push({ pathname: "/rename-computer", params: { computer: computer.key } })}
          />
          <SettingsDivider inset={TEXT_INSET} />
          <ComputerAction
            label={pick({ zh: "连接方式", en: "Connection", ja: "接続方式" })}
            detail={transport}
            icon={{ sf: "link", md: "link" }}
            onPress={() => router.push("/connect")}
          />
          <SettingsDivider inset={TEXT_INSET} />
          <ComputerAction
            label={pick({ zh: "锁屏自动解锁", en: "Auto-unlock lock screen", ja: "ロック画面の自動解除" })}
            detail={desktopUnlockDetail}
            icon={{ sf: "faceid", md: "fingerprint" }}
            onPress={() => router.push("/desktop-unlock")}
          />
          {online ? <DevicesSection defaultExpanded={false} /> : null}
          {online && hasHostFeature(machine, "live") ? (
            <>
              <SettingsDivider inset={TEXT_INSET} />
              <ComputerAction label={pick({ zh: "Dive 设置", en: "Dive settings", ja: "Dive 設定" })}
                icon={{ sf: "waveform", md: "graphic_eq" }} onPress={() => router.push("/dive-settings")} />
            </>
          ) : null}
          {supportsRemoteUpgrade && !upgradeEntry ? (
            <>
              <SettingsDivider inset={TEXT_INSET} />
              <ComputerAction
                label={pick({ zh: "远程检查更新", en: "Check & update host", ja: "リモート更新を確認" })}
                detail={machine?.hostVersion ? `v${machine.hostVersion}` : undefined}
                icon={{ sf: "arrow.triangle.2.circlepath", md: "system_update" }}
                onPress={handleRemoteUpgradeCheck}
              />
            </>
          ) : null}
          {upgradeEntry ? (
            <>
              <SettingsDivider inset={TEXT_INSET} />
              <View style={{ paddingVertical: 12 }}>
                <RemoteUpgradeStatus
                  entry={upgradeEntry}
                  name={name}
                  onStart={handleRemoteUpgradeStart}
                  onRecheck={handleRemoteUpgradeCheck}
                  onDismiss={() => dismissMobileRemoteUpgrade(computer.key)}
                />
              </View>
            </>
          ) : null}
        </SettingsSection>
        {machine?.hostVersion ? (
          <Text style={[type.footnote, { textAlign: "center", color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>
            LinkShell Host · v{machine.hostVersion}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}
