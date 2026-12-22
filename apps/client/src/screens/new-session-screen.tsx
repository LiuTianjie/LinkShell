import { displayModelName, type AgentInfo, type MethodResult } from "@linkshell/wire";
import { router, useLocalSearchParams } from "expo-router";
import Storage from "expo-sqlite/kv-store";
import { randomUUID } from "expo-crypto";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Switch, View } from "react-native";
import { Text, TextInput } from "@/components/fixed-text";
import { usePageInsets } from "@/components/adaptive-page";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { AgentTile } from "@/components/agent-tile";
import { Icon } from "@/components/icon";
import { openSession } from "@/components/session-row";
import { useActions, useClient, useConnection } from "@/lib/client";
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

/** One choice in the "用什么" row: an agent, or the terminal. */
function ChoiceCard({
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
      style={{
        minWidth: 78,
        paddingHorizontal: 8,
        alignItems: "center",
        gap: 7,
        paddingVertical: 11,
        borderRadius: radius.card,
        borderCurve: "continuous",
        backgroundColor: selected ? colors.accentSoft : colors.sheetCard,
        borderWidth: 1.5,
        borderColor: selected ? colors.accent : "transparent",
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {children}
      <Text numberOfLines={1} style={[type.footnote, { color: colors.label, fontWeight: selected ? "600" : "500" }]}>
        {label}
      </Text>
      {note ? <Text style={[type.caption, { color: colors.secondaryLabel }]}>{note}</Text> : null}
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

function Label({ children }: { children: string }) {
  return <Text style={[type.footnote, { color: colors.secondaryLabel, fontWeight: "600", paddingHorizontal: 4 }]}>{children}</Text>;
}

export function NewSessionScreen() {
  const insets = usePageInsets();
  const params = useLocalSearchParams<{ cwd?: string; agent?: string }>();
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
  const setAgentId = (agent: string) => { setAgentPick({ machineId: machine?.machineId, agent }); sessionPreferences.remember(machine?.machineId, agent); };
  const terminal = agentId === TERMINAL;
  const selectedAgent = terminal ? undefined : (agents.find((agent) => agent.id === agentId) ?? agents.find(usable));
  const { link } = useConnection();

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
  const selectedModel = pickedModel?.link === link && pickedModel.agent === agentKey ? pickedModel.model : agentKey ? remembered.agents[agentKey]?.model : undefined;
  const modelsKey = JSON.stringify([agentKey, cwd, selectedModel, modelsRevision]);
  useEffect(() => {
    if (!online || !agentKey) return;
    let alive = true;
    void agentModels(agentKey, cwd || undefined, selectedModel).then(
      (models) => { if (alive) setListed({ key: modelsKey, link, models }); },
      (reason: unknown) => { if (alive) setListed({ key: modelsKey, link, models: { models: [] }, error: reason instanceof Error ? reason.message : String(reason) }); },
    );
    return () => { alive = false; };
  }, [agentModels, online, agentKey, cwd, selectedModel, modelsKey, link]);
  const listing = online && agentKey && listed?.key === modelsKey && listed.link === link ? listed : undefined;
  const models = listing?.models;
  const model = selectedModel && models?.models.some((entry) => entry.value === selectedModel) ? selectedModel : models?.current;
  const shownModel = models?.models.find((entry) => entry.value === model);
  const modelLabel = (entry: MethodResult<"agents.models">["models"][number]) => (entry.group ? `${entry.group} · ${displayModelName(entry.name)}` : displayModelName(entry.name));
  const configKey = JSON.stringify([agentKey, cwd]);
  const pickedConfig = { ...(agentKey ? remembered.agents[agentKey]?.config : undefined), ...(configPick?.link === link && configPick.key === configKey ? configPick.values : {}) };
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

  // One id per thing asked for: after a timeout or a dropped link, tapping 开始 again repeats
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

  return (
    <View style={{ flex: 1 }}>
      <SheetHeader title={pick({ zh: "新会话", en: "New Session", ja: "新規セッション" })} actions={[{ key: "start", label: terminal ? pick({ zh: "打开终端", en: "Open Terminal", ja: "ターミナルを開く" }) : pick({ zh: "开始", en: "Start", ja: "開始" }), icon: { sf: "arrow.up", md: "arrow_upward" }, onPress: () => void start(), disabled: !ready, prominent: true }]} />

      {/* Wrapped: a sheet stretches a scroll view that's a direct child of the screen over the whole sheet. */}
      <View style={{ flex: 1, overflow: "hidden" }}>
      <KeyboardAwareScrollView
        contentInsetAdjustmentBehavior="never"
        bottomOffset={24}
        keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: insets.bottom + 24, gap: 22 }}
      >
        {selectedAgent ? <AgentInteractions agent={selectedAgent.id} /> : null}
        <View style={{ gap: 10 }}>
          <Label>{pick({ zh: "用什么", en: "Run with", ja: "使うもの" })}</Label>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            // Runs to the sheet's edges so the row visibly continues.
            style={{ marginHorizontal: -16 }}
            contentContainerStyle={{ gap: 8, paddingHorizontal: 16, alignItems: "center" }}
          >
            <ChoiceCard selected={terminal} label={pick({ zh: "终端", en: "Terminal", ja: "ターミナル" })} onPress={() => setAgentId(TERMINAL)}>
              <TerminalTile size={36} />
            </ChoiceCard>
            <View style={{ width: StyleSheet.hairlineWidth * 2, height: 48, backgroundColor: colors.separator, marginHorizontal: 2 }} />
            {agents.map((agent) => {
              const selected = !terminal && agent.id === selectedAgent?.id;
              const ok = usable(agent);
              return (
                <ChoiceCard
                  key={agent.id}
                  selected={selected}
                  disabled={!ok}
                  label={agentLook(agent.id, agent.label).short}
                  note={ok ? undefined : pick({ zh: "未登录", en: "Signed out", ja: "未ログイン" })}
                  onPress={() => setAgentId(agent.id)}
                >
                  <AgentTile agent={agent.id} size={36} />
                </ChoiceCard>
              );
            })}
          </ScrollView>
          {terminal ? (
            <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>{pick({ zh: "在这台电脑上运行任何命令 · 断开后也会继续运行", en: "Run any command on this computer · keeps running after you disconnect", ja: "このコンピュータで任意のコマンドを実行 · 切断後も動き続けます" })}</Text>
          ) : agents.length === 0 ? (
            <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>
              {online ? pick({ zh: "这台电脑上还没有可用的 Agent", en: "No agents available on this computer yet", ja: "このコンピュータには使える Agent がまだありません" }) : pick({ zh: "连上电脑后才能新建会话", en: "Connect to the computer to start a session", ja: "コンピュータに接続するとセッションを作成できます" })}
            </Text>
          ) : null}
          {!online && (terminal || agents.length > 0) ? (
            <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>{pick({ zh: "电脑现在连不上，连上后才能开始", en: "Can't reach the computer. You can start once it's connected.", ja: "コンピュータに接続できません。接続後に開始できます" })}</Text>
          ) : null}
          {missingAuth ? (
            <Text style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>
              {missingAuth.hint
                ? pick({ zh: `${missingAuth.names} 还没登录：${missingAuth.hint}`, en: `${missingAuth.names} not signed in: ${missingAuth.hint}`, ja: `${missingAuth.names} は未ログイン：${missingAuth.hint}` })
                : pick({ zh: `${missingAuth.names} 还没登录，请先在电脑上登录`, en: `${missingAuth.names} not signed in. Sign in on the computer first.`, ja: `${missingAuth.names} は未ログインです。先にコンピュータでログインしてください` })}
            </Text>
          ) : null}
          {!terminal && selectedAgent ? (
            <View style={{ gap: 6, paddingHorizontal: 4 }}>
              <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
                {tierCopy[selectedAgent.tier].label} · {tierCopy[selectedAgent.tier].line}
              </Text>
              {(() => {
                const tags = agentCapabilityTags(selectedAgent);
                if (!tags.length) return null;
                return (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {tags.map((tag) => (
                      <View
                        key={tag}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 2,
                          borderRadius: radius.chip,
                          borderCurve: "continuous",
                          backgroundColor: colors.fill,
                        }}
                      >
                        <Text style={[type.caption, { color: colors.secondaryLabel, fontWeight: "500" }]}>{tag}</Text>
                      </View>
                    ))}
                  </View>
                );
              })()}
            </View>
          ) : null}
        </View>

        {!terminal && online && agentKey && !listing ? <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>{pick({ zh: "正在读取模型与设置…", en: "Loading models and settings…", ja: "モデルと設定を読み込み中…" })}</Text> : null}
        {unavailableModel ? <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>{pick({ zh: "此前选择的模型已不可用，将使用 Agent 的默认模型；也可以重新选择。", en: "The model you chose before is no longer available. The agent's default will be used, or pick another.", ja: "以前選んだモデルは使えなくなりました。Agent のデフォルトモデルを使います。選び直すこともできます。" })}</Text> : null}
        {listing?.error ? (
          <View style={{ gap: 6 }}>
            <Text selectable style={[type.footnote, { color: colors.danger, paddingHorizontal: 4 }]}>{pick({ zh: `模型与设置加载失败：${listing.error}`, en: `Couldn't load models and settings: ${listing.error}`, ja: `モデルと設定を読み込めませんでした：${listing.error}` })}</Text>
            <Pressable accessibilityRole="button" disabled={busy} onPress={() => setModelsRevision((value) => value + 1)} style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 4 }}><Text style={[type.subhead, { color: colors.accent }]}>{pick({ zh: "重新读取模型与设置", en: "Reload models and settings", ja: "モデルと設定を再読み込み" })}</Text></Pressable>
          </View>
        ) : null}
        {models && !listing?.error ? (
          <View style={{ gap: 10 }}>
            <Label>{pick({ zh: "模型", en: "Model", ja: "モデル" })}</Label>
            {models.models.length ? (
              <AppMenu
                title={pick({ zh: "用哪个模型", en: "Choose a model", ja: "使うモデル" })}
                shouldOpenOnLongPress={false}
                onOpenMenu={() => haptics.selection()}
                actions={models.models.map((entry) => ({
                  id: entry.value,
                  title: modelLabel(entry),
                  subtitle: [entry.value === models.current ? pick({ zh: "默认", en: "Default", ja: "デフォルト" }) : undefined, entry.description].filter(Boolean).join(" · ") || undefined,
                  state: entry.value === model ? ("on" as const) : ("off" as const),
                  attributes: { disabled: busy },
                }))}
                onPressAction={({ nativeEvent }) => {
                  if (!agentKey) return;
                  setPickedModel({ link, agent: agentKey, model: nativeEvent.event });
                  sessionPreferences.remember(machine?.machineId, agentKey, { model: nativeEvent.event });
                }}
              >
                <ModelRow name={shownModel ? modelLabel(shownModel) : pick({ zh: "默认模型", en: "Default model", ja: "デフォルトモデル" })} note={shownModel?.description} menu />
              </AppMenu>
            ) : (
              <Pressable accessibilityRole="button" accessibilityLabel={pick({ zh: "重新读取模型", en: "Reload models", ja: "モデルを再読み込み" })} disabled={busy} onPress={() => setModelsRevision((value) => value + 1)}>
                <ModelRow name={pick({ zh: "默认模型", en: "Default model", ja: "デフォルトモデル" })} note={pick({ zh: "Agent 尚未提供可预选的模型，轻点重新读取；也可以使用默认设置开始", en: "The agent hasn't offered models to pick yet. Tap to reload, or start with the defaults.", ja: "Agent はまだ選べるモデルを提供していません。タップして再読み込みするか、デフォルト設定で開始できます" })} />
              </Pressable>
            )}
          </View>
        ) : null}

        {configOptions.map((option) => (
          <View key={option.id} style={{ gap: 10 }}>
            <Label>{optionLabel(option, locale)}</Label>
            <AppMenu
              title={optionLabel(option, locale)}
              shouldOpenOnLongPress={false}
              onOpenMenu={() => haptics.selection()}
              actions={option.values.map((entry) => ({ id: entry.value, title: valueLabel(option, entry.value, locale), subtitle: valueHint(option, entry.value, locale), state: entry.value === option.current ? ("on" as const) : ("off" as const), attributes: { disabled: busy } }))}
              onPressAction={({ nativeEvent }) => {
                setConfigPick({ link, key: configKey, values: { ...pickedConfig, [option.id]: nativeEvent.event } });
                if (agentKey) sessionPreferences.remember(machine?.machineId, agentKey, { config: { [option.id]: nativeEvent.event } });
              }}
            >
              <ModelRow label={optionLabel(option, locale)} category={option.category === "effort" ? "effort" : "mode"} name={valueLabel(option, option.current, locale)} note={valueHint(option, option.current, locale)} menu />
            </AppMenu>
          </View>
        ))}

        <View style={{ gap: 10 }}>
          <Label>{pick({ zh: "项目", en: "Project", ja: "プロジェクト" })}</Label>
          <AppMenu
            title={pick({ zh: "在哪个目录里运行", en: "Run in which folder", ja: "実行するフォルダ" })}
            shouldOpenOnLongPress={false}
            onOpenMenu={() => haptics.selection()}
            actions={[
              { id: QUICK_SESSION_ACTION, title: pick({ zh: "快速会话", en: "Quick Session", ja: "クイックセッション" }), subtitle: pick({ zh: "无需选择项目，在个人目录中开始", en: "No project needed: starts in your home folder", ja: "プロジェクトを選ばず、ホームフォルダで開始" }), image: "bubble.left.and.bubble.right", state: quick ? "on" : "off", attributes: { disabled: !machine?.home } },
              ...recent.map((project) => ({
                id: project.cwd,
                title: project.name,
                subtitle: shortPath(project.cwd),
                state: project.cwd === cwd ? ("on" as const) : ("off" as const),
              })),
              { id: BROWSE_DIRECTORY_ACTION, title: pick({ zh: "浏览电脑上的目录…", en: "Browse folders on the computer…", ja: "コンピュータのフォルダを参照…" }), image: "folder.badge.plus" },
            ]}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event === BROWSE_DIRECTORY_ACTION) router.push("/browse");
              else if (nativeEvent.event === QUICK_SESSION_ACTION) setCwd(undefined);
              else setCwd(nativeEvent.event);
            }}
          >
            <View
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: `项目：${quick ? "快速会话" : cwd ? baseName(cwd) : "未选择"}`, en: `Project: ${quick ? "Quick Session" : cwd ? baseName(cwd) : "None"}`, ja: `プロジェクト：${quick ? "クイックセッション" : cwd ? baseName(cwd) : "未選択"}` })}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                paddingHorizontal: 14,
                paddingVertical: 12,
                borderRadius: radius.card,
                borderCurve: "continuous",
                backgroundColor: colors.sheetCard,
              }}
            >
              <Icon sf="folder.fill" md="folder" size={20} color={colors.accent} />
              <View style={{ flex: 1, gap: 1 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text numberOfLines={1} style={[type.callout, { flexShrink: 1, color: cwd ? colors.label : colors.tertiaryLabel, fontWeight: "600" }]}>
                    {quick ? pick({ zh: "快速会话", en: "Quick Session", ja: "クイックセッション" }) : cwd ? baseName(cwd) : pick({ zh: "选择项目", en: "Choose Project", ja: "プロジェクトを選択" })}
                  </Text>
                  {branch ? <BranchTag branch={branch} font={type.footnote} max={20} /> : null}
                </View>
                {cwd ? (
                  <Text numberOfLines={1} style={[type.caption, { color: colors.tertiaryLabel }]}>
                    {shortPath(cwd)}
                  </Text>
                ) : null}
              </View>
              <Icon sf="chevron.up.chevron.down" md="unfold_more" size={13} color={colors.tertiaryLabel} weight="semibold" />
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
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderRadius: radius.card,
                borderCurve: "continuous",
                backgroundColor: colors.sheetCard,
              }}
            >
              <Icon sf="arrow.triangle.branch" md="fork_right" size={18} color={worktree ? colors.accent : colors.secondaryLabel} />
              <View style={{ flex: 1, gap: 1 }}>
                <Text style={[type.subhead, { color: colors.label, fontWeight: "500" }]}>{pick({ zh: "在新的 worktree 里开始", en: "Start in a new worktree", ja: "新しい worktree で開始" })}</Text>
                <Text style={[type.caption, { color: colors.secondaryLabel }]}>
                  {branch ? pick({ zh: `从 ${branchLabel(branch, 24)} 分出独立的目录和分支`, en: `Its own folder and branch, from ${branchLabel(branch, 24)}`, ja: `${branchLabel(branch, 24)} から独立したフォルダとブランチを作成` }) : pick({ zh: "独立的目录和分支，不影响当前工作区", en: "Its own folder and branch; your working copy stays untouched", ja: "独立したフォルダとブランチ。現在の作業ツリーには影響しません" })}
                  {git.dirty ? pick({ zh: "；未提交的改动不会带过去", en: "; uncommitted changes stay behind", ja: "。未コミットの変更は引き継がれません" }) : ""}
                </Text>
              </View>
              <View pointerEvents="none">
                <Switch value={worktree} trackColor={{ true: colors.accent as string }} />
              </View>
            </Pressable>
          ) : null}
        </View>

        <View style={{ gap: 10 }}>
          <Label>{terminal ? pick({ zh: "启动命令（可选）", en: "Command (optional)", ja: "起動コマンド（任意）" }) : pick({ zh: "要做什么（可选）", en: "Task (optional)", ja: "やること（任意）" })}</Label>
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
            placeholder={terminal ? pick({ zh: "例如 npm run dev，不填就打开一个空终端", en: "e.g. npm run dev, or leave empty for a blank terminal", ja: "例：npm run dev（空欄なら空のターミナル）" }) : pick({ zh: `告诉 ${selectedAgent ? agentLook(selectedAgent.id).short : "Agent"} 你想做什么`, en: `Tell ${selectedAgent ? agentLook(selectedAgent.id).short : "the agent"} what to do`, ja: `${selectedAgent ? agentLook(selectedAgent.id).short : "Agent"} にやってほしいことを入力` })}
            placeholderTextColor={colors.placeholder as string}
            style={[
              type.callout,
              // Mono only for a typed command: the Chinese placeholder in a mono face falls back unevenly.
              terminal && prompt ? { fontFamily: mono, fontSize: 15 } : null,
              {
                minHeight: terminal ? 50 : 96,
                maxHeight: 200,
                color: colors.label,
                backgroundColor: colors.sheetCard,
                borderRadius: radius.card,
                borderCurve: "continuous",
                paddingHorizontal: 14,
                paddingTop: 12,
                paddingBottom: 12,
                textAlignVertical: "top",
              },
            ]}
          />
        </View>

        {busy ? <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.secondaryLabel, paddingHorizontal: 4 }]}>{terminal ? pick({ zh: "正在打开终端…", en: "Opening terminal…", ja: "ターミナルを開いています…" }) : pick({ zh: "正在创建会话…", en: "Creating session…", ja: "セッションを作成中…" })}</Text> : null}
        {error ? (
          <Text selectable style={[type.footnote, { color: colors.danger, paddingHorizontal: 4 }]}>
            {error}
          </Text>
        ) : null}
      </KeyboardAwareScrollView>
      </View>
    </View>
  );
}

/** The model row: the one chosen and a line about it, styled as the project row below it. */
function ModelRow({ name, note, menu = false, label, category = "model" }: { name: string; note?: string; menu?: boolean; label?: string; category?: "model" | "effort" | "mode" }) {
  const { pick } = useLocale();
  const title = label ?? pick({ zh: "模型", en: "Model", ja: "モデル" });
  return (
    <View
      accessibilityRole={menu ? "button" : undefined}
      accessibilityLabel={pick({ zh: `${title}：${name}${note && !menu ? `，${note}` : ""}`, en: `${title}: ${name}${note && !menu ? `, ${note}` : ""}`, ja: `${title}：${name}${note && !menu ? `、${note}` : ""}` })}
      style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 12, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.sheetCard }}
    >
      <Icon sf={category === "effort" ? "brain" : category === "mode" ? "lock.shield" : "cpu"} md={category === "effort" ? "psychology" : category === "mode" ? "shield" : "memory"} size={20} color={colors.accent} />
      <View style={{ flex: 1, gap: 1 }}>
        <Text numberOfLines={1} style={[type.callout, { color: colors.label, fontWeight: "600" }]}>{name}</Text>
        {note ? <Text numberOfLines={2} style={[type.caption, { color: colors.tertiaryLabel }]}>{note}</Text> : null}
      </View>
      {menu ? <Icon sf="chevron.up.chevron.down" md="unfold_more" size={13} color={colors.tertiaryLabel} weight="semibold" /> : null}
    </View>
  );
}
