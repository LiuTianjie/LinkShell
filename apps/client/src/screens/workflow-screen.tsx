import { workflowIsLive, type WorkflowRecords } from "@linkshell/client-core";
import { Stack, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { AdaptiveGrid, usePageInsets } from "@/components/adaptive-page";
import { ScrollableState } from "@/components/scrollable-state";
import { EmptyState, LoadingState } from "@/components/state-views";
import { WorkflowCardContent, WorkflowPhaseSection, WorkflowSummary } from "@/components/workflow";
import { useActions, useClient, useSessionSubscription } from "@/lib/client";
import { useLocale } from "@/lib/locale";
import { workflowGroups } from "@/lib/workflows";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";

const gallery: WorkflowRecords = __DEV__ ? require("@/dev/workflow-fixtures").galleryWorkflows : {};

function useWorkflows(sessionId: string) {
  const demo = sessionId === "gallery";
  const { loadSubagents } = useActions();
  const records = useClient((state) => state.workflows[sessionId]);
  const ready = useClient((state) => !!state.ready[sessionId]);
  const online = useClient((state) => state.status === "online");
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string>();
  useSessionSubscription(sessionId, !demo);
  const reload = useCallback(() => {
    setError(undefined);
    return loadSubagents(sessionId).then(() => setLoaded(true)).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason));
    });
  }, [loadSubagents, sessionId]);
  useEffect(() => {
    if (!demo && ready && online) void reload();
  }, [demo, ready, online, reload]);
  return { records: demo ? gallery : records, loaded: demo || loaded, error, online, reload };
}

export function WorkflowScreen() {
  const { id, call } = useLocalSearchParams<{ id: string; call: string }>();
  const insets = usePageInsets();
  const { records, loaded, error, online, reload } = useWorkflows(id);
  const record = records?.[call];
  const { pick } = useLocale();
  const [taskOpen, setTaskOpen] = useState(false);
  const groups = useMemo(() => record ? workflowGroups(record.workflow) : [], [record]);
  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Stack.Screen options={{ title: pick({ zh: "工作流", en: "Workflow", ja: "ワークフロー" }), headerShown: true, headerTransparent: false, headerShadowVisible: false, headerStyle: { backgroundColor: colors.background as string } }} />
      {!record ? (
        <ScrollableState><WorkflowMissing loaded={loaded} error={error} online={online} reload={reload} /></ScrollableState>
      ) : (
        <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ padding: 20, paddingBottom: 24 + (Platform.OS === "ios" ? 0 : insets.bottom), gap: 20 }}>
          <WorkflowSummary record={record} />
          {record.task && record.task !== record.workflow.name ? (
            <Pressable onPress={() => setTaskOpen((value) => !value)} accessibilityRole="button" accessibilityState={{ expanded: taskOpen }} accessibilityLabel={pick({ zh: "工作流任务说明", en: "Workflow task", ja: "ワークフローのタスク" })} style={{ minHeight: 44, justifyContent: "center" }}>
              <Text numberOfLines={taskOpen ? undefined : 3} selectable={taskOpen} style={[type.subhead, { color: colors.secondaryLabel }]}>{record.task}</Text>
            </Pressable>
          ) : null}
          <View style={{ height: 0.5, backgroundColor: colors.separator }} />
          {groups.length ? groups.map((group) => <WorkflowPhaseSection key={group.id} group={group} sessionId={id} />) : (
            <EmptyState icon={{ sf: "point.3.connected.trianglepath.dotted", md: "account_tree" }} title={workflowIsLive(record.workflow) ? pick({ zh: "等待 Agent 加入", en: "Waiting for agents", ja: "Agent の参加待ち" }) : pick({ zh: "没有 Agent 过程记录", en: "No agent records", ja: "Agent の記録はありません" })} message={workflowIsLive(record.workflow) ? pick({ zh: "流程推进时，Agent 和阶段会显示在这里。", en: "Agents and phases appear here as the workflow runs.", ja: "ワークフローの進行に合わせて、Agent とフェーズがここに表示されます。" }) : pick({ zh: "当前运行没有提供可查看的 Agent 记录。", en: "This run has no agent records to show.", ja: "この実行には表示できる Agent の記録がありません。" })} />
          )}
          {workflowIsLive(record.workflow) && groups.length > 0 ? <Text style={[type.caption, { color: colors.tertiaryLabel }]}>{pick({ zh: "Agent 会随流程推进继续加入。", en: "More agents join as the workflow runs.", ja: "ワークフローの進行に合わせて Agent が追加されます。" })}</Text> : null}
        </ScrollView>
      )}
    </View>
  );
}

export function WorkflowsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const insets = usePageInsets();
  const { records, loaded, error, online, reload } = useWorkflows(id);
  const { pick } = useLocale();
  const runs = useMemo(() => Object.values(records ?? {}).sort((a, b) => Number(workflowIsLive(b.workflow)) - Number(workflowIsLive(a.workflow)) || b.startedAt - a.startedAt), [records]);
  return (
    <View style={{ flex: 1, backgroundColor: colors.plain }}>
      <Stack.Screen options={{ title: pick({ zh: "工作流", en: "Workflows", ja: "ワークフロー" }), headerShown: true, headerTransparent: false, headerShadowVisible: false }} />
      {!runs.length ? <ScrollableState><WorkflowMissing loaded={loaded} error={error} online={online} reload={reload} /></ScrollableState> : (
        <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ padding: 16, paddingBottom: 24 + (Platform.OS === "ios" ? 0 : insets.bottom), gap: 14 }}>
          <AdaptiveGrid>{runs.map((record) => <WorkflowCardContent key={record.toolCallId} record={record} sessionId={id} />)}</AdaptiveGrid>
        </ScrollView>
      )}
    </View>
  );
}

function WorkflowMissing({ loaded, error, online, reload }: { loaded: boolean; error?: string; online: boolean; reload: () => Promise<unknown> }) {
  const { pick, t } = useLocale();
  if (error) return <EmptyState icon={{ sf: "exclamationmark.triangle", md: "warning" }} title={pick({ zh: "读取失败", en: "Couldn't load", ja: "読み込めませんでした" })} message={error} action={{ title: t("common.retry"), onPress: () => void reload() }} />;
  if (!online && !loaded) return <EmptyState icon={{ sf: "laptopcomputer", md: "laptop_mac" }} title={pick({ zh: "等电脑连上", en: "Waiting for the computer", ja: "PC の接続待ち" })} message={pick({ zh: "连接后会继续载入工作流。", en: "Workflows load once it connects.", ja: "接続後にワークフローを読み込みます。" })} />;
  if (!loaded) return <LoadingState label={pick({ zh: "正在读取工作流…", en: "Loading workflows…", ja: "ワークフローを読み込み中…" })} />;
  return <EmptyState icon={{ sf: "point.3.connected.trianglepath.dotted", md: "account_tree" }} title={pick({ zh: "没有工作流记录", en: "No workflows", ja: "ワークフローはありません" })} message={pick({ zh: "Claude 启动 Workflow 后，会列在这里。", en: "Workflows Claude starts are listed here.", ja: "Claude が開始した Workflow はここに表示されます。" })} />;
}
