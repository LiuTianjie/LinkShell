import {
  formatModelTriggerDisplay,
  formatQuotaRemaining,
  formatQuotaResetCountdown,
  groupModelPickerEntries,
} from "@linkshell/client-core";
import { displayModelName, type AgentInfo, type MethodResult } from "@linkshell/wire";
import type { MenuAction } from "@react-native-menu/menu";
import { router, useLocalSearchParams } from "expo-router";
import Storage from "expo-sqlite/kv-store";
import { randomUUID } from "expo-crypto";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text, TextInput } from "@/components/fixed-text";
import { usePageInsets } from "@/components/adaptive-page";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { AgentTile } from "@/components/agent-tile";
import { Icon } from "@/components/icon";
import { openSession } from "@/components/session-row";
import { useActions, useClient, useConnection, usePooledComputerStatuses } from "@/lib/client";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { listComputers, useComputers } from "@/lib/computers";
import { LinkDot } from "@/components/status";
import { baseName, shortPath } from "@/lib/format";
import { openTerminal, TerminalTile } from "@/components/terminal-row";
import { AppMenu } from "@/components/app-menu";
import { onDirectoryPicked } from "@/lib/directory-pick";
import { BROWSE_DIRECTORY_ACTION, QUICK_SESSION_ACTION, newSessionDirectory } from "@/lib/new-session-directory";
import { sessionPreferences } from "@/lib/session-preferences";
import { haptics } from "@/lib/haptics";
import { describeActionError, useLocale } from "@/lib/locale";
import { BranchTag } from "@/components/branch-tag";
import { branchLabel, branchOf, useGitInfo } from "@/lib/worktree";
import { agentCapabilityTags, agentLook, tierCopy } from "@/theme/agents";
import { SheetHeader } from "@/components/sheet-header";
import { AgentInteractions } from "./acp-screen";
import { colors } from "@/theme/colors";
import { mono, type, radius } from "@/theme/type";
import { optionLabel, valueHint, valueLabel } from "@/lib/labels";

const LAST_AGENT_KEY = "new.agent";
/** The "agent" choice that opens a plain terminal instead. */
const TERMINAL = "terminal";

/**
 * Compact neutral pill for Agent / Terminal selection docked directly at the top
 * of the launch composer card. Uses calm neutral elevation — zero thick orange borders.
 */
function AgentPill({
  selected,
  disabled = false,
  label,
  note,
  onPress,
  children,
}: {
  selected: boolean;
  disabled?: boolean;
  label: string;
  note?: string;
  onPress: () => void;
  children: React.ReactNode;
}) {
  return (
    <Pressable
      disabled={disabled}
      onPress={() => {
        haptics.selection();
        onPress();
      }}
      accessibilityRole="radio"
      accessibilityLabel={note ? `${label}，${note}` : label}
      accessibilityState={{ selected, disabled }}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 7,
        minHeight: 36,
        paddingLeft: 7,
        paddingRight: 11,
        paddingVertical: 5,
        borderRadius: radius.control,
        borderCurve: "continuous",
        backgroundColor: selected ? colors.fillStrong : pressed ? colors.fill : "transparent",
        opacity: disabled ? 0.45 : 1,
      })}
    >
      {children}
      <View style={{ gap: 0 }}>
        <Text numberOfLines={1} style={[type.footnote, { color: colors.label, fontWeight: selected ? "600" : "500" }]}>
          {label}
        </Text>
        {note ? (
          <Text numberOfLines={1} style={[type.caption2, { color: colors.tertiaryLabel }]}>
            {note}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

function lastAgent(): string | null {
  try {
    return Storage.getItemSync(LAST_AGENT_KEY);
  } catch {
    return null;
  }
}

function usable(agent: AgentInfo): boolean {
  return agent.installed && agent.auth?.state !== "missing" && agent.tier !== "terminal";
}

/**
 * Unified mobile New Session composer: Agent picker, workspace directory / worktree toggle,
 * task prompt, and model/mode controls all sit inside one cohesive launch card so picking
 * what runs, where it runs, and what to ask never feels split apart.
 */
export function NewSessionScreen() {
  const insets = usePageInsets();
  const params = useLocalSearchParams<{ cwd?: string; agent?: string; computerKey?: string }>();
  const { computer, link } = useConnection();
  const pooledStatuses = usePooledComputerStatuses();
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const lanHosts = useComputers((state) => state.lanHosts);
  const relayStatus = useComputers((state) => state.relayStatus);
  const computerNames = useComputerNames((state) => state.names);
  const computers = useMemo(() => listComputers({ saved, live, lanHosts }), [saved, live, lanHosts]);
  const appliedParamComputer = useRef(false);
  useEffect(() => {
    if (appliedParamComputer.current || !params.computerKey) return;
    appliedParamComputer.current = true;
    if (params.computerKey !== computer.key && computers.some((c) => c.key === params.computerKey)) {
      useComputers.getState().select(params.computerKey);
    }
  }, [params.computerKey, computer.key, computers]);
  const machine = useClient((state) => state.machine);
  const projects = useClient((state) => state.projects);
  const online = useClient((state) => state.status === "online");
  const { createSession, agentModels } = useActions();
  const { pick, locale } = useLocale();

  const agents = useMemo(() => (machine?.agents ?? []).filter((agent) => agent.installed && agent.tier !== "terminal"), [machine]);
  const remembered = sessionPreferences.read(machine?.machineId);
  const [agentPick, setAgentPick] = useState<{ machineId?: string; agent: string }>();
  const preferredAgent = agentPick?.machineId === machine?.machineId
    ? agentPick?.agent ?? params.agent ?? remembered.agent ?? lastAgent()
    : params.agent ?? remembered.agent ?? lastAgent();
  const agentId = preferredAgent === TERMINAL ? TERMINAL : (agents.find((a) => a.id === preferredAgent && usable(a)) ?? agents.find(usable))?.id;
  const setAgentId = (agent: string) => {
    setAgentPick({ machineId: machine?.machineId, agent });
    sessionPreferences.remember(machine?.machineId, agent);
  };
  const terminal = agentId === TERMINAL;
  const selectedAgent = terminal ? undefined : (agents.find((agent) => agent.id === agentId) ?? agents.find(usable));

  // A directory picked in the browser joins the list, selected.
  const [picked, setPicked] = useState<string | undefined>(params.cwd);
  const recent = useMemo(() => {
    const list = projects.slice(0, 6);
    if (picked && !list.some((p) => p.cwd === picked)) {
      list.unshift({ cwd: picked, name: baseName(picked), lastActiveAt: 0, sessionCount: 0 });
    }
    return list;
  }, [projects, picked]);
  const [selectedCwd, setCwd] = useState<string | undefined>(params.cwd);
  const prevComputerKey = useRef(computer.key);
  useEffect(() => {
    if (prevComputerKey.current === computer.key) return;
    prevComputerKey.current = computer.key;
    // Only reset cwd when the user switches target computer manually inside the sheet.
    if (params.computerKey !== computer.key) {
      setPicked(undefined);
      setCwd(undefined);
    }
  }, [computer.key, params.computerKey]);
  const cwd = newSessionDirectory(selectedCwd, machine?.home);
  const quick = !!machine?.home && cwd === machine.home;
  useEffect(
    () =>
      onDirectoryPicked((path) => {
        setPicked(path);
        setCwd(path);
      }),
    [],
  );
  // A git repository can give the session a worktree of its own. Off each time; nothing is remembered.
  const git = useGitInfo(cwd || undefined);
  const branch = branchOf(git);
  const [worktree, setWorktree] = useState(false);
  useEffect(() => setWorktree(false), [cwd]);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The models the agent offers a new session here, as the desktop's picker lists them.
  const [listed, setListed] = useState<{ key: string; link: typeof link; models: MethodResult<"agents.models">; error?: string }>();
  const [pickedModel, setPickedModel] = useState<{ link: typeof link; agent: string; model: string }>();
  const [configPick, setConfigPick] = useState<{ link: typeof link; key: string; values: Record<string, string> }>();
  const [modelsRevision, setModelsRevision] = useState(0);
  const agentKey = !terminal && selectedAgent && usable(selectedAgent) ? selectedAgent.id : undefined;
  const rememberedAgent = agentKey ? remembered.agents[agentKey] : undefined;
  const queryModel = pickedModel?.link === link && pickedModel.agent === agentKey ? pickedModel.model : rememberedAgent?.model;
  const modelsKey = JSON.stringify([agentKey, cwd, queryModel, modelsRevision]);
  useEffect(() => {
    if (!online || !agentKey) return;
    let alive = true;
    void agentModels(agentKey, cwd || undefined, queryModel).then(
      (models) => { if (alive) setListed({ key: modelsKey, link, models }); },
      (reason: unknown) => { if (alive) setListed({ key: modelsKey, link, models: { models: [] }, error: reason instanceof Error ? reason.message : String(reason) }); },
    );
    return () => { alive = false; };
  }, [agentModels, online, agentKey, cwd, queryModel, modelsKey, link]);
  const listing = online && agentKey && listed?.key === modelsKey && listed.link === link ? listed : undefined;
  const models = listing?.models;
  const staleRememberedProvider = Boolean(
    rememberedAgent?.configEpoch && models?.configEpoch && rememberedAgent.configEpoch !== models.configEpoch,
  );
  const selectedModel =
    pickedModel?.link === link && pickedModel.agent === agentKey
      ? pickedModel.model
      : staleRememberedProvider
        ? undefined
        : rememberedAgent?.model;
  const model = selectedModel && models?.models.some((entry) => entry.value === selectedModel) ? selectedModel : models?.current;
  const shownModel = models?.models.find((entry) => entry.value === model);
  const modelLabel = (entry: MethodResult<"agents.models">["models"][number]) => (entry.group ? `${entry.group} · ${displayModelName(entry.name)}` : displayModelName(entry.name));
  const configKey = JSON.stringify([agentKey, cwd]);
  const pickedConfig = { ...(staleRememberedProvider ? undefined : rememberedAgent?.config), ...(configPick?.link === link && configPick.key === configKey ? configPick.values : {}) };
  const configOptions = (models?.config ?? []).filter((option) => (option.category === "mode" || option.category === "effort") && option.values.length > 0).map((option) => ({
    ...option,
    current: option.values.some((value) => value.value === pickedConfig[option.id]) ? pickedConfig[option.id]! : option.current,
  }));
  const unavailableModel = selectedModel && models && !listing?.error && !models.models.some((entry) => entry.value === selectedModel);

  const notSignedIn = agents.filter((agent) => agent.auth?.state === "missing");
  const missingAuth = notSignedIn.length
    ? { names: notSignedIn.map((agent) => agentLook(agent.id, agent.label).short).join(pick({ zh: "、", en: ", ", ja: "、" })), hint: notSignedIn.length === 1 ? notSignedIn[0]!.auth?.hint : undefined }
    : undefined;
  const targetCwd = cwd;
  const ready = online && (terminal || (!!selectedAgent && usable(selectedAgent))) && targetCwd.length > 0 && !busy;

  const remember = (id: string) => {
    sessionPreferences.remember(machine?.machineId, id);
    try {
      Storage.setItemSync(LAST_AGENT_KEY, id);
    } catch {
      // Remembering the choice is only a convenience.
    }
  };

  // One id per thing asked for: after a timeout or a dropped link, tapping Start again repeats
  // the same request, which the computer answers with the session it already made.
  const createRequest = useRef<{ key: string; id: string }>(undefined);
  const starting = useRef(false);
  const start = async () => {
    if (!ready || starting.current) return;
    starting.current = true;
    try {
      await create();
    } finally {
      starting.current = false;
    }
  };
  const create = async () => {
    setBusy(true);
    setError(null);
    haptics.medium();
    if (terminal) {
      try {
        const { terminal: created } = await link.call("terminals.create", { cwd: targetCwd, command: prompt.trim() || undefined });
        remember(TERMINAL);
        router.dismiss();
        openTerminal(created.id);
      } catch (reason) {
        haptics.error();
        setError(describeActionError(reason));
        setBusy(false);
      }
      return;
    }
    if (!selectedAgent) return;
    try {
      // ACP can cache a default from another project; keep any deliberate, still-valid choice.
      const chosen = models && selectedModel && models.models.some((entry) => entry.value === selectedModel) ? selectedModel : undefined;
      const configEntries = (models?.config ?? []).filter((option) => pickedConfig[option.id] !== undefined && option.values.some((value) => value.value === pickedConfig[option.id]))
        .map((option) => [option.id, pickedConfig[option.id]!] as const);
      const text = prompt.trim();
      const input = { agent: selectedAgent.id, cwd: targetCwd, worktree: (worktree && !!git) || undefined, model: chosen, config: configEntries.length ? Object.fromEntries(configEntries) : undefined };
      const key = JSON.stringify([input, text]);
      if (createRequest.current?.key !== key) createRequest.current = { key, id: randomUUID() };
      // The first message travels with the request, so a session is never made without it.
      const session = await createSession({ ...input, requestId: createRequest.current.id, prompt: text ? [{ type: "text", text }] : undefined, clientMessageId: text ? createRequest.current.id : undefined });
      createRequest.current = undefined;
      remember(selectedAgent.id);
      router.dismiss();
      openSession(session.id);
    } catch (reason) {
      haptics.error();
      setError(describeActionError(reason));
      setBusy(false);
    }
  };

  const capabilityTags = !terminal && selectedAgent ? agentCapabilityTags(selectedAgent) : [];

  return (
    <View style={{ flex: 1 }}>
      <SheetHeader
        title={pick({ zh: "新会话", en: "New Session", ja: "新規セッション" })}
        actions={[
          {
            key: "start",
            label: terminal ? pick({ zh: "打开终端", en: "Open Terminal", ja: "ターミナルを開く" }) : pick({ zh: "开始", en: "Start", ja: "開始" }),
            icon: { sf: "arrow.up", md: "arrow_upward" },
            onPress: () => void start(),
            disabled: !ready,
            prominent: true,
          },
        ]}
      />

      {/* Wrapped: a sheet stretches a scroll view that's a direct child of the screen over the whole sheet. */}
      <View style={{ flex: 1, overflow: "hidden" }}>
        <KeyboardAwareScrollView
          contentInsetAdjustmentBehavior="never"
          bottomOffset={24}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: insets.bottom + 24, gap: 16 }}
        >
          {computers.length > 1 ? (
            <AppMenu
              title={pick({ zh: "在哪台电脑上新建", en: "Create session on", ja: "作成先のコンピュータ" })}
              shouldOpenOnLongPress={false}
              onOpenMenu={() => haptics.selection()}
              actions={computers.map((entry) => {
                const entryName = computerDisplayName(entry, computerNames);
                const pooled = pooledStatuses[entry.key];
                const entryLocked = pooled ? pooled.status === "locked" : entry.kind === "relay" && Boolean(entry.machine.locked);
                const entryOnline = pooled
                  ? pooled.status === "online"
                  : entry.key === computer.key
                    ? online
                    : entry.kind === "relay" && relayStatus[entry.gateway] === "online" && entry.machine.online;
                return {
                  id: entry.key,
                  title: entryName,
                  subtitle: entryLocked
                    ? pick({ zh: "需要密码", en: "Locked", ja: "ロック中" })
                    : entryOnline
                      ? pick({ zh: "在线", en: "Online", ja: "オンライン" })
                      : pick({ zh: "离线", en: "Offline", ja: "オフライン" }),
                  image: "laptopcomputer",
                  state: entry.key === computer.key ? ("on" as const) : ("off" as const),
                };
              })}
              onPressAction={({ nativeEvent }) => {
                if (nativeEvent.event !== computer.key) {
                  useComputers.getState().select(nativeEvent.event);
                }
              }}
            >
              <View
                accessibilityRole="button"
                accessibilityLabel={pick({
                  zh: `目标电脑：${computerDisplayName(computer, computerNames)}`,
                  en: `Target computer: ${computerDisplayName(computer, computerNames)}`,
                  ja: `作成先コンピュータ：${computerDisplayName(computer, computerNames)}`,
                })}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  alignSelf: "flex-start",
                  gap: 7,
                  minHeight: 34,
                  paddingHorizontal: 11,
                  paddingVertical: 5,
                  borderRadius: radius.control,
                  borderCurve: "continuous",
                  backgroundColor: colors.sheetCard,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.separator,
                }}
              >
                <LinkDot health={online ? "online" : "offline"} />
                <Icon sf="laptopcomputer" md="laptop_mac" size={13} color={colors.secondaryLabel} />
                <Text numberOfLines={1} style={[type.footnote, { color: colors.label, fontWeight: "600", maxWidth: 220 }]}>
                  {computerDisplayName(computer, computerNames)}
                </Text>
                <Icon sf="chevron.up.chevron.down" md="unfold_more" size={10} color={colors.tertiaryLabel} weight="semibold" />
              </View>
            </AppMenu>
          ) : null}

          {selectedAgent ? <AgentInteractions agent={selectedAgent.id} /> : null}

          {/* Unified Launch Card: Agent + Directory + Prompt + Model/Config + Start button */}
          <View
            style={{
              backgroundColor: colors.sheetCard,
              borderRadius: radius.panel,
              borderCurve: "continuous",
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: colors.separator,
              overflow: "hidden",
            }}
          >
            {/* Row 1: Agent & Terminal strip */}
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ alignItems: "center", gap: 4, paddingHorizontal: 10, paddingVertical: 8 }}
            >
              {agents.map((agent) => {
                const selected = !terminal && agent.id === selectedAgent?.id;
                const ok = usable(agent);
                return (
                  <AgentPill
                    key={agent.id}
                    selected={selected}
                    disabled={!ok}
                    label={agentLook(agent.id, agent.label).short}
                    note={ok ? undefined : pick({ zh: "未登录", en: "Signed out", ja: "未ログイン" })}
                    onPress={() => setAgentId(agent.id)}
                  >
                    <AgentTile agent={agent.id} size={22} />
                  </AgentPill>
                );
              })}
              {agents.length > 0 ? (
                <View style={{ width: StyleSheet.hairlineWidth, height: 22, backgroundColor: colors.separator, marginHorizontal: 4 }} />
              ) : null}
              <AgentPill selected={terminal} label={pick({ zh: "终端", en: "Terminal", ja: "ターミナル" })} onPress={() => setAgentId(TERMINAL)}>
                <TerminalTile size={22} />
              </AgentPill>
            </ScrollView>

            <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.separator }} />

            {/* Row 2: Workspace directory + Git branch + Worktree toggle right inside the same card */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8 }}>
              <AppMenu
                title={pick({ zh: "在哪个目录里运行", en: "Run in which folder", ja: "実行するフォルダ" })}
                shouldOpenOnLongPress={false}
                onOpenMenu={() => haptics.selection()}
                actions={[
                  {
                    id: QUICK_SESSION_ACTION,
                    title: pick({ zh: "快速会话", en: "Quick Session", ja: "クイックセッション" }),
                    subtitle: pick({ zh: "无需选择项目，在个人目录中开始", en: "No project needed: starts in your home folder", ja: "プロジェクトを選ばず、ホームフォルダで開始" }),
                    image: "bubble.left.and.bubble.right",
                    state: quick ? "on" : "off",
                    attributes: { disabled: !machine?.home },
                  },
                  ...recent.map((project) => ({
                    id: project.cwd,
                    title: project.name,
                    subtitle: shortPath(project.cwd),
                    state: project.cwd === cwd ? ("on" as const) : ("off" as const),
                  })),
                  {
                    id: BROWSE_DIRECTORY_ACTION,
                    title: pick({ zh: "浏览电脑上的目录…", en: "Browse folders on the computer…", ja: "コンピュータのフォルダを参照…" }),
                    image: "folder.badge.plus",
                  },
                ]}
                onPressAction={({ nativeEvent }) => {
                  if (nativeEvent.event === BROWSE_DIRECTORY_ACTION) router.push("/browse");
                  else if (nativeEvent.event === QUICK_SESSION_ACTION) setCwd(undefined);
                  else setCwd(nativeEvent.event);
                }}
              >
                <View
                  accessibilityRole="button"
                  accessibilityLabel={pick({
                    zh: `项目：${quick ? "快速会话" : cwd ? baseName(cwd) : "未选择"}`,
                    en: `Project: ${quick ? "Quick Session" : cwd ? baseName(cwd) : "None"}`,
                    ja: `プロジェクト：${quick ? "クイックセッション" : cwd ? baseName(cwd) : "未選択"}`,
                  })}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    minHeight: 34,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 7,
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: radius.chip,
                    borderCurve: "continuous",
                    backgroundColor: colors.fill,
                  }}
                >
                  <Icon sf="folder" md="folder_open" size={14} color={colors.secondaryLabel} />
                  <Text numberOfLines={1} style={[type.footnote, { flexShrink: 1, color: cwd ? colors.label : colors.tertiaryLabel, fontWeight: "600" }]}>
                    {quick
                      ? pick({ zh: "快速会话", en: "Quick Session", ja: "クイックセッション" })
                      : cwd
                        ? baseName(cwd)
                        : pick({ zh: "选择项目", en: "Choose Project", ja: "プロジェクトを選択" })}
                  </Text>
                  {branch ? <BranchTag branch={branch} font={type.caption2} max={14} /> : null}
                  <Icon sf="chevron.up.chevron.down" md="unfold_more" size={10} color={colors.tertiaryLabel} weight="semibold" />
                </View>
              </AppMenu>

              {git && !terminal ? (
                <Pressable
                  onPress={() => {
                    haptics.selection();
                    setWorktree((value) => !value);
                  }}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: worktree }}
                  accessibilityLabel={pick({ zh: "在新的 worktree 里开始", en: "Start in a new worktree", ja: "新しい worktree で開始" })}
                  hitSlop={4}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    minHeight: 34,
                    paddingHorizontal: 10,
                    borderRadius: radius.chip,
                    borderCurve: "continuous",
                    backgroundColor: worktree ? colors.accentSoft : colors.fill,
                    opacity: pressed ? 0.6 : 1,
                  })}
                >
                  <Icon sf="arrow.triangle.branch" md="fork_right" size={13} color={worktree ? colors.accent : colors.secondaryLabel} />
                  <Text style={[type.caption, { color: worktree ? colors.accent : colors.secondaryLabel, fontWeight: "600" }]}>
                    Worktree
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {cwd && !quick ? (
              <Text numberOfLines={1} ellipsizeMode="middle" style={[type.caption2, { color: colors.tertiaryLabel, paddingHorizontal: 16, paddingBottom: 6 }]}>
                {shortPath(cwd)}
                {worktree && git
                  ? ` · ${branch ? pick({ zh: `从 ${branchLabel(branch, 18)} 分出新目录`, en: `New branch from ${branchLabel(branch, 18)}`, ja: `${branchLabel(branch, 18)} から分離` }) : pick({ zh: "独立分支目录", en: "Isolated branch", ja: "独立ブランチ" })}${git.dirty ? pick({ zh: "（不含未提交改动）", en: " (clean)", ja: "（未コミット除外）" }) : ""}`
                  : ""}
              </Text>
            ) : null}

            <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.separator }} />

            {/* Row 3: Task / Command Input directly inside the launch card */}
            <TextInput
              value={prompt}
              onChangeText={setPrompt}
              multiline={!terminal}
              autoCapitalize={terminal ? "none" : "sentences"}
              // A command is ASCII: no input method in the way.
              keyboardType={terminal ? (Platform.OS === "android" ? "visible-password" : "ascii-capable") : "default"}
              autoCorrect={!terminal}
              spellCheck={!terminal}
              returnKeyType={terminal ? "go" : "default"}
              onSubmitEditing={terminal ? () => void start() : undefined}
              placeholder={
                terminal
                  ? pick({ zh: "输入启动命令（可选，例如 npm run dev）", en: "Command (optional, e.g. npm run dev)", ja: "起動コマンド（任意、例：npm run dev）" })
                  : pick({
                      zh: `告诉 ${selectedAgent ? agentLook(selectedAgent.id).short : "Agent"} 你想做什么（可留空直接开始）`,
                      en: `Tell ${selectedAgent ? agentLook(selectedAgent.id).short : "the agent"} what to do (or start empty)`,
                      ja: `${selectedAgent ? agentLook(selectedAgent.id).short : "Agent"} に依頼したいことを入力（空でも開始可）`,
                    })
              }
              placeholderTextColor={colors.placeholder as string}
              selectionColor={colors.accent}
              style={[
                type.callout,
                // Mono only for a typed command: the Chinese placeholder in a mono face falls back unevenly.
                terminal && prompt ? { fontFamily: mono, fontSize: 15 } : null,
                {
                  minHeight: terminal ? 58 : 116,
                  maxHeight: 220,
                  color: colors.label,
                  paddingHorizontal: 14,
                  paddingTop: 12,
                  paddingBottom: 10,
                  textAlignVertical: "top",
                },
              ]}
            />

            {/* Row 4: Integrated bottom toolbar — compact Model / Mode / Effort chips + Primary Start button */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingBottom: 10, paddingTop: 4 }}>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                style={{ flex: 1, minWidth: 0 }}
                contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6, paddingRight: 6 }}
              >
                {!terminal && online && agentKey && !listing ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 8, height: 32 }}>
                    <ActivityIndicator size="small" color={colors.tertiaryLabel} style={{ transform: [{ scale: 0.75 }] }} />
                    <Text style={[type.caption, { color: colors.secondaryLabel }]}>
                      {pick({ zh: "读取模型…", en: "Loading models…", ja: "読み込み中…" })}
                    </Text>
                  </View>
                ) : null}

                {listing?.error ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => setModelsRevision((value) => value + 1)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      height: 32,
                      paddingHorizontal: 9,
                      borderRadius: radius.chip,
                      borderCurve: "continuous",
                      backgroundColor: colors.fill,
                      opacity: pressed ? 0.6 : 1,
                    })}
                  >
                    <Icon sf="arrow.clockwise" md="refresh" size={12} color={colors.accent} />
                    <Text style={[type.caption, { color: colors.accent, fontWeight: "600" }]}>
                      {pick({ zh: "重试读取模型", en: "Retry models", ja: "再読み込み" })}
                    </Text>
                  </Pressable>
                ) : null}

                {models && !listing?.error ? (
                  models.models.length > 0 ? (
                    <AppMenu
                      title={pick({ zh: "用哪个模型", en: "Choose a model", ja: "使うモデル" })}
                      shouldOpenOnLongPress={false}
                      onOpenMenu={() => {
                        haptics.selection();
                        if (online) setModelsRevision((v) => v + 1);
                      }}
                      actions={[
                        ...groupModelPickerEntries(
                          models.models.map((entry) => ({
                            value: entry.value,
                            label: modelLabel(entry),
                            description: entry.description,
                            badge: entry.badge,
                            group: entry.group,
                            isDefault: entry.value === models.current,
                          })),
                          model ?? "",
                          locale,
                          agentKey,
                        ).map((family): MenuAction => {
                          if (!family.hasSubmenu) {
                            const single = family.activeVariant;
                            return {
                              id: single.value,
                              title: family.inlineVariantLabel ? `${family.familyName} ${family.inlineVariantLabel}` : family.familyName,
                              subtitle: [single.isDefault ? pick({ zh: "默认", en: "Default", ja: "デフォルト" }) : undefined, family.badge, family.info].filter(Boolean).join(" · ") || undefined,
                              state: single.isCurrent ? ("on" as const) : ("off" as const),
                              attributes: { disabled: busy },
                            };
                          }
                          return {
                            id: family.id,
                            title: family.familyName,
                            subtitle: [family.inlineVariantLabel, family.badge].filter(Boolean).join(" · ") || undefined,
                            state: family.isCurrent ? ("on" as const) : ("off" as const),
                            subactions: family.variants.map((variant) => ({
                              id: variant.value,
                              title: variant.variantLabel,
                              subtitle: [variant.isDefault ? pick({ zh: "默认", en: "Default", ja: "デフォルト" }) : undefined, variant.badge].filter(Boolean).join(" · ") || undefined,
                              state: variant.isCurrent ? ("on" as const) : ("off" as const),
                              attributes: { disabled: busy },
                            })),
                          };
                        }),
                        ...(models.quotas && models.quotas.length > 0
                          ? [
                              {
                                id: "__quotas__",
                                title: pick({ zh: "查看用量", en: "View usage", ja: "使用量を表示" }),
                                image: "gauge.medium",
                                subactions: models.quotas.flatMap((group) =>
                                  group.windows.map((win, idx) => ({
                                    id: `__quota__:${group.label}:${idx}`,
                                    title: `${group.label} · ${win.label}`,
                                    subtitle: [
                                      formatQuotaRemaining(win.remainingFraction, locale),
                                      formatQuotaResetCountdown(win.resetAt, locale),
                                    ]
                                      .filter(Boolean)
                                      .join(" · "),
                                    attributes: { disabled: true },
                                  })),
                                ),
                              },
                            ]
                          : []),
                      ]}
                      onPressAction={({ nativeEvent }) => {
                        if (!agentKey || !nativeEvent.event || nativeEvent.event.startsWith("family:") || nativeEvent.event.startsWith("__quota")) return;
                        setPickedModel({ link, agent: agentKey, model: nativeEvent.event });
                        sessionPreferences.remember(machine?.machineId, agentKey, {
                          model: nativeEvent.event,
                          ...(models?.configEpoch ? { configEpoch: models.configEpoch } : {}),
                        });
                      }}
                    >
                      <View
                        accessibilityRole="button"
                        accessibilityLabel={pick({ zh: "选择模型", en: "Choose model", ja: "モデルを選択" })}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          height: 32,
                          paddingHorizontal: 9,
                          borderRadius: radius.chip,
                          borderCurve: "continuous",
                          backgroundColor: colors.fill,
                        }}
                      >
                        <Icon sf="cpu" md="memory" size={12} color={colors.secondaryLabel} />
                        <Text numberOfLines={1} style={[type.caption, { color: colors.label, fontWeight: "600", maxWidth: 160 }]}>
                          {shownModel
                            ? (() => {
                                const fmt = formatModelTriggerDisplay({ value: shownModel.value, label: modelLabel(shownModel), group: shownModel.group }, modelLabel(shownModel), agentKey, locale);
                                return fmt.variantLabel ? `${fmt.primaryLabel} ${fmt.variantLabel}` : fmt.primaryLabel;
                              })()
                            : pick({ zh: "默认模型", en: "Default", ja: "デフォルト" })}
                        </Text>
                        <Icon sf="chevron.down" md="expand_more" size={9} color={colors.tertiaryLabel} weight="semibold" />
                      </View>
                    </AppMenu>
                  ) : (
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => setModelsRevision((value) => value + 1)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        height: 32,
                        paddingHorizontal: 9,
                        borderRadius: radius.chip,
                        borderCurve: "continuous",
                        backgroundColor: colors.fill,
                        opacity: pressed ? 0.6 : 1,
                      })}
                    >
                      <Icon sf="cpu" md="memory" size={12} color={colors.secondaryLabel} />
                      <Text style={[type.caption, { color: colors.secondaryLabel, fontWeight: "500" }]}>
                        {pick({ zh: "默认模型", en: "Default model", ja: "デフォルト" })}
                      </Text>
                    </Pressable>
                  )
                ) : null}

                {configOptions.map((option) => (
                  <AppMenu
                    key={option.id}
                    title={optionLabel(option, locale)}
                    shouldOpenOnLongPress={false}
                    onOpenMenu={() => haptics.selection()}
                    actions={option.values.map((entry) => ({
                      id: entry.value,
                      title: valueLabel(option, entry.value, locale),
                      subtitle: valueHint(option, entry.value, locale),
                      state: entry.value === option.current ? ("on" as const) : ("off" as const),
                      attributes: { disabled: busy },
                    }))}
                    onPressAction={({ nativeEvent }) => {
                      setConfigPick({ link, key: configKey, values: { ...pickedConfig, [option.id]: nativeEvent.event } });
                      if (agentKey) sessionPreferences.remember(machine?.machineId, agentKey, { config: { [option.id]: nativeEvent.event } });
                    }}
                  >
                    <View
                      accessibilityRole="button"
                      accessibilityLabel={`${optionLabel(option, locale)}: ${valueLabel(option, option.current, locale)}`}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        height: 32,
                        paddingHorizontal: 9,
                        borderRadius: radius.chip,
                        borderCurve: "continuous",
                        backgroundColor: colors.fill,
                      }}
                    >
                      <Icon
                        sf={option.category === "effort" ? "gauge.medium" : "lock.shield"}
                        md={option.category === "effort" ? "psychology" : "shield"}
                        size={12}
                        color={colors.secondaryLabel}
                      />
                      <Text numberOfLines={1} style={[type.caption, { color: colors.label, fontWeight: "600", maxWidth: 110 }]}>
                        {valueLabel(option, option.current, locale)}
                      </Text>
                      <Icon sf="chevron.down" md="expand_more" size={9} color={colors.tertiaryLabel} weight="semibold" />
                    </View>
                  </AppMenu>
                ))}
              </ScrollView>

              <Pressable
                onPress={() => void start()}
                disabled={!ready}
                accessibilityRole="button"
                accessibilityLabel={terminal ? pick({ zh: "打开终端", en: "Open Terminal", ja: "ターミナルを開く" }) : pick({ zh: "开始会话", en: "Start Session", ja: "セッションを開始" })}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 5,
                  minHeight: 36,
                  paddingHorizontal: 14,
                  borderRadius: 18,
                  backgroundColor: ready ? colors.accentFill : colors.fillStrong,
                  opacity: pressed ? 0.6 : 1,
                })}
              >
                {busy ? (
                  <ActivityIndicator size="small" color={colors.onAccent} />
                ) : (
                  <>
                    <Text style={[type.footnote, { color: ready ? colors.onAccent : colors.tertiaryLabel, fontWeight: "600" }]}>
                      {terminal ? pick({ zh: "打开", en: "Open", ja: "開く" }) : pick({ zh: "开始", en: "Start", ja: "開始" })}
                    </Text>
                    <Icon sf="arrow.up" md="arrow_upward" size={14} color={ready ? colors.onAccent : colors.tertiaryLabel} weight="bold" />
                  </>
                )}
              </Pressable>
            </View>
          </View>

          {/* Quick 1-tap recent projects row */}
          {recent.length > 0 ? (
            <View style={{ gap: 8 }}>
              <Text style={[type.caption, { color: colors.tertiaryLabel, fontWeight: "600", paddingHorizontal: 4 }]}>
                {pick({ zh: "最近项目", en: "Recent projects", ja: "最近のプロジェクト" })}
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                style={{ marginHorizontal: -16 }}
                contentContainerStyle={{ gap: 7, paddingHorizontal: 16 }}
              >
                {machine?.home ? (
                  <Pressable
                    onPress={() => {
                      haptics.selection();
                      setCwd(undefined);
                    }}
                    accessibilityRole="button"
                    accessibilityState={{ selected: quick }}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      height: 32,
                      paddingHorizontal: 11,
                      borderRadius: radius.control,
                      borderCurve: "continuous",
                      backgroundColor: quick ? colors.fillStrong : colors.sheetCard,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: colors.separator,
                      opacity: pressed ? 0.6 : 1,
                    })}
                  >
                    <Icon sf="bubble.left.and.bubble.right" md="forum" size={12} color={quick ? colors.label : colors.secondaryLabel} />
                    <Text style={[type.caption, { color: quick ? colors.label : colors.secondaryLabel, fontWeight: quick ? "600" : "500" }]}>
                      {pick({ zh: "快速会话", en: "Quick Session", ja: "クイック" })}
                    </Text>
                  </Pressable>
                ) : null}
                {recent.map((project) => {
                  const active = project.cwd === cwd;
                  return (
                    <Pressable
                      key={project.cwd}
                      onPress={() => {
                        haptics.selection();
                        setCwd(project.cwd);
                      }}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        height: 32,
                        paddingHorizontal: 11,
                        borderRadius: radius.control,
                        borderCurve: "continuous",
                        backgroundColor: active ? colors.fillStrong : colors.sheetCard,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: colors.separator,
                        opacity: pressed ? 0.6 : 1,
                      })}
                    >
                      <Icon sf="folder" md="folder" size={12} color={active ? colors.label : colors.secondaryLabel} />
                      <Text numberOfLines={1} style={[type.caption, { color: active ? colors.label : colors.secondaryLabel, fontWeight: active ? "600" : "500", maxWidth: 150 }]}>
                        {project.name}
                      </Text>
                    </Pressable>
                  );
                })}
                <Pressable
                  onPress={() => {
                    haptics.selection();
                    router.push("/browse");
                  }}
                  accessibilityRole="button"
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    height: 32,
                    paddingHorizontal: 11,
                    borderRadius: radius.control,
                    borderCurve: "continuous",
                    backgroundColor: colors.sheetCard,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: colors.separator,
                    opacity: pressed ? 0.6 : 1,
                  })}
                >
                  <Icon sf="folder.badge.plus" md="create_new_folder" size={12} color={colors.secondaryLabel} />
                  <Text style={[type.caption, { color: colors.secondaryLabel, fontWeight: "500" }]}>
                    {pick({ zh: "浏览…", en: "Browse…", ja: "参照…" })}
                  </Text>
                </Pressable>
              </ScrollView>
            </View>
          ) : null}

          {/* Quiet contextual notes */}
          <View style={{ gap: 6, paddingHorizontal: 4 }}>
            {terminal ? (
              <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
                {pick({ zh: "在这台电脑上运行任何命令 · 断开后也会继续运行", en: "Run any command on this computer · keeps running after you disconnect", ja: "このコンピュータで任意のコマンドを実行 · 切断後も動き続けます" })}
              </Text>
            ) : agents.length === 0 ? (
              <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
                {online
                  ? pick({ zh: "这台电脑上还没有可用的 Agent", en: "No agents available on this computer yet", ja: "このコンピュータには使える Agent がまだありません" })
                  : pick({ zh: "连上电脑后才能新建会话", en: "Connect to the computer to start a session", ja: "コンピュータに接続するとセッションを作成できます" })}
              </Text>
            ) : selectedAgent ? (
              <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
                {[
                  `${tierCopy[selectedAgent.tier].label} · ${tierCopy[selectedAgent.tier].line}`,
                  capabilityTags.length > 0 ? capabilityTags.join(" · ") : undefined,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            ) : null}

            {!online && (terminal || agents.length > 0) ? (
              <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
                {pick({ zh: "电脑现在连不上，连上后才能开始", en: "Can't reach the computer. You can start once it's connected.", ja: "コンピュータに接続できません。接続後に開始できます" })}
              </Text>
            ) : null}

            {missingAuth ? (
              <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
                {missingAuth.hint
                  ? pick({ zh: `${missingAuth.names} 还没登录：${missingAuth.hint}`, en: `${missingAuth.names} not signed in: ${missingAuth.hint}`, ja: `${missingAuth.names} は未ログイン：${missingAuth.hint}` })
                  : pick({ zh: `${missingAuth.names} 还没登录，请先在电脑上登录`, en: `${missingAuth.names} not signed in. Sign in on the computer first.`, ja: `${missingAuth.names} は未ログインです。先にコンピュータでログインしてください` })}
              </Text>
            ) : null}

            {unavailableModel ? (
              <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.secondaryLabel }]}>
                {pick({ zh: "此前选择的模型已不可用，将使用 Agent 的默认模型。", en: "Your previous model is no longer available; using the agent's default.", ja: "以前選んだモデルは利用できないため、デフォルトを使用します。" })}
              </Text>
            ) : null}

            {listing?.error ? (
              <Text selectable style={[type.footnote, { color: colors.danger }]}>
                {pick({ zh: `模型与设置加载失败：${listing.error}`, en: `Couldn't load models and settings: ${listing.error}`, ja: `モデルと設定を読み込めませんでした：${listing.error}` })}
              </Text>
            ) : null}

            {busy ? (
              <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.secondaryLabel }]}>
                {terminal ? pick({ zh: "正在打开终端…", en: "Opening terminal…", ja: "ターミナルを開いています…" }) : pick({ zh: "正在创建会话…", en: "Creating session…", ja: "セッションを作成中…" })}
              </Text>
            ) : null}

            {error ? (
              <Text selectable style={[type.footnote, { color: colors.danger }]}>
                {error}
              </Text>
            ) : null}
          </View>
        </KeyboardAwareScrollView>
      </View>
    </View>
  );
}
