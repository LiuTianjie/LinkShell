import { AgentTile } from "@/components/agent-tile";
import { UsageDashboard } from "@/components/usage-dashboard";
import type { UsageQuery, UsageReport } from "@linkshell/wire";
import { useFocusEffect } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { RefreshControl, ScrollView, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { usePageInsets } from "@/components/adaptive-page";
import { AppMenu } from "@/components/app-menu";
import { HeaderActions } from "@/components/header-actions";
import { Icon } from "@/components/icon";
import { Segmented } from "@/components/segmented";
import { EmptyState, LoadingState } from "@/components/state-views";
import { useConnection } from "@/lib/client";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { agentLook } from "@/theme/agents";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";

export function UsageScreen() {
  const { link } = useConnection();
  const { t, pick } = useLocale();
  const insets = usePageInsets();
  const [days, setDays] = useState<UsageQuery["days"]>(7);
  const [agent, setAgent] = useState<UsageQuery["agent"]>("all");
  const [agents, setAgents] = useState<NonNullable<UsageReport["agents"]>>([]);
  const [report, setReport] = useState<UsageReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [pulled, setPulled] = useState(false);
  const generation = useRef(0);

  const ranges = useMemo(
    () =>
      [
        { value: 1, label: t("usage.days1") },
        { value: 7, label: t("usage.days7") },
        { value: 30, label: t("usage.days30") },
      ] as const,
    [t],
  );

  const refresh = useCallback(async () => {
    const request = ++generation.current;
    setLoading(true);
    setError(null);
    try {
      const next = await link.call("usage.summary", { days, agent }, 120_000);
      if (generation.current === request) {
        setReport(next);
        setAgents(next.agents ?? []);
      }
    } catch (reason) {
      if (generation.current === request) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (generation.current === request) {
        setLoading(false);
        setPulled(false);
      }
    }
  }, [link, days, agent]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
      return () => {
        generation.current++;
      };
    }, [refresh]),
  );

  const current = report && report.days === days && report.agent === agent ? report : null;
  const empty = current?.totals.records === 0 && (current?.remoteStats?.remoteTurns ?? 0) === 0 && (current?.remoteStats?.remoteApprovals ?? 0) === 0;
  const chosen = agents.find((entry) => entry.id === agent);

  return (
    <>
      <HeaderActions
        actions={[
          {
            kind: "button",
            key: "refresh",
            icon: { sf: "arrow.clockwise", md: "refresh" },
            label: t("common.refresh"),
            onPress: () => void refresh(),
          },
        ]}
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        refreshControl={
          <RefreshControl
            refreshing={pulled}
            onRefresh={() => {
              setPulled(true);
              void refresh();
            }}
          />
        }
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: insets.bottom + 28, gap: 18 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Segmented label={t("usage.title")} options={ranges} value={days} onChange={setDays} />
          </View>
          {agents.length > 1 ? (
            <AppMenu
              title="Agent"
              shouldOpenOnLongPress={false}
              onOpenMenu={() => haptics.selection()}
              actions={[
                {
                  id: "all",
                  title: t("session.outlineAll"),
                  state: agent === "all" ? "on" : "off",
                },
                ...agents.map((entry) => ({
                  id: entry.id,
                  title: agentLook(entry.id, entry.label).short,
                  state: agent === entry.id ? ("on" as const) : ("off" as const),
                })),
              ]}
              onPressAction={({ nativeEvent }) => setAgent(nativeEvent.event as UsageQuery["agent"])}
            >
              <View
                accessibilityRole="button"
                accessibilityLabel={
                  chosen
                    ? `Agent: ${agentLook(chosen.id, chosen.label).short}`
                    : `Agent: ${t("session.outlineAll")}`
                }
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  height: 36,
                  paddingHorizontal: 11,
                  borderRadius: radius.control,
                  borderCurve: "continuous",
                  backgroundColor: colors.fill,
                }}
              >
                {chosen ? <AgentTile agent={chosen.id} size={18} /> : null}
                <Text numberOfLines={1} style={[type.footnote, { color: colors.label, fontWeight: "600", maxWidth: 96 }]}>
                  {chosen ? agentLook(chosen.id, chosen.label).short : t("session.outlineAll")}
                </Text>
                <Icon sf="chevron.up.chevron.down" md="unfold_more" size={11} color={colors.tertiaryLabel} />
              </View>
            </AppMenu>
          ) : null}
        </View>

        {error ? <Text selectable style={[type.footnote, { color: colors.danger, paddingHorizontal: 4 }]}>{error}</Text> : null}

        {!report && loading ? (
          <LoadingState label={t("common.loading")} />
        ) : empty ? (
          <EmptyState
            icon={{ sf: "chart.bar", md: "bar_chart" }}
            title={pick({ zh: "暂无用量记录", en: "No usage records in this range", ja: "この期間の利用記録はありません" })}
            message={
              chosen && chosen.status === "no_data"
                ? chosen.note
                : pick({
                    zh: "这里统计本机 Agent 日志记录的 Token 与远程协作次数。",
                    en: "Tracks agent token logs and remote turns/approvals on this computer.",
                    ja: "Agent のトークンログおよびリモート実行・承認回数を集計します。",
                  })
            }
          />
        ) : report ? (
          <View style={{ gap: 18, opacity: current ? 1 : 0.45 }}>
            <UsageDashboard key={`${report.days}-${report.agent}`} report={report} />
            <View style={{ gap: 6, paddingHorizontal: 4 }}>
              {report.warnings.map((warning) => (
                <Text key={warning} style={[type.footnote, { color: colors.waiting }]}>
                  {warning}
                </Text>
              ))}
              <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
                {new Date(report.generatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · {t("usage.subscriptionReferenceNote")}
              </Text>
            </View>
          </View>
        ) : null}
      </ScrollView>
    </>
  );
}
