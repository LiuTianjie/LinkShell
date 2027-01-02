import {
  attachmentsNeedUpload,
  buildPromptContentBlocks,
  formatModelTriggerDisplay,
  hasHostFeature,
  requireHostFeature,
  UPLOAD_TIMEOUT_MS,
} from "@linkshell/client-core";
import type { AgentInfo, SessionConfigOption } from "@linkshell/wire";
import type { MenuAction } from "@react-native-menu/menu";
import { randomUUID } from "expo-crypto";
import * as DocumentPicker from "expo-document-picker";
import { Image } from "expo-image";
import * as ImagePicker from "expo-image-picker";
import { router, useLocalSearchParams } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useColorScheme,
  View,
} from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { usePageGeometry, usePageInsets } from "@/components/adaptive-page";
import { AgentTile } from "@/components/agent-tile";
import { AppMenu } from "@/components/app-menu";
import { Text, TextInput } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { TerminalTile } from "@/components/terminal-row";
import { useActions, useClient, useConnection, usePooledComputerStatuses } from "@/lib/client";
import { draftAttachmentToInput, type DraftAttachment } from "@/lib/composer-drafts";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import { listComputers, useComputers } from "@/lib/computers";
import { onDirectoryPicked } from "@/lib/directory-pick";
import { baseName, shortPath } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { readImageFromClipboard } from "@/lib/image-clipboard";
import { isRisky, isToggle, optionLabel, valueHint, valueLabel } from "@/lib/labels";
import { describeActionError, useLocale } from "@/lib/locale";
import { isDraftImage, MAX_IMAGES, pickedAttachment } from "@/lib/picked-attachment";
import { subscribeComposerImagePaste } from "../../modules/link-layout";
import {
  BROWSE_DIRECTORY_ACTION,
  QUICK_SESSION_ACTION,
  newSessionDirectory,
} from "@/lib/new-session-directory";
import {
  buildNewSessionAgentMenu,
  buildNewSessionModelMenu,
  formatRawModelLabel,
  modelRequestKey,
  modelScopeKey,
  newSessionFoldLayout,
  resolveNewSessionModelState,
  splitDisplayPath,
  type ListedAgentModels,
  type PickedAgentConfig,
  type PickedAgentModel,
} from "@/lib/new-session-models";
import { sessionPreferences } from "@/lib/session-preferences";
import Storage from "@/lib/storage";
import { useAppWindowDimensions } from "@/lib/window-dimensions";
import { branchLabel, branchOf, useGitInfo } from "@/lib/worktree";
import { agentLook, tierCopy } from "@/theme/agents";
import { colors } from "@/theme/colors";
import { listLayout, mono, radius, type } from "@/theme/type";
import { AgentInteractions } from "./acp-screen";

const LAST_AGENT_KEY = "new.agent";
/** The "agent" choice that opens a plain terminal instead. */
const TERMINAL = "terminal";
const STAGE_MAX_WIDTH = 640;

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

/** Clean borderless inline trigger in the composer footer (matches normal session Composer). */
function ComposerControlItem({
  icon,
  primary,
  secondary,
  tone = "neutral",
  showChevron = true,
  loading = false,
  disabled = false,
  shrink = false,
  accessibilityLabel,
  onPress,
}: {
  icon?: ReactNode;
  primary: string;
  secondary?: string;
  tone?: "neutral" | "accent" | "warning";
  showChevron?: boolean;
  loading?: boolean;
  disabled?: boolean;
  shrink?: boolean;
  accessibilityLabel: string;
  onPress?: () => void;
}) {
  const primaryColor = tone === "accent" ? colors.accent : colors.label;
  const secondaryColor = tone === "accent" ? colors.accent : colors.secondaryLabel;

  const body = (pressed = false) => (
    <View
      accessible={!onPress}
      accessibilityRole={!onPress ? "button" : undefined}
      accessibilityLabel={!onPress ? accessibilityLabel : undefined}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        minHeight: 36,
        minWidth: 0,
        maxWidth: "100%",
        flexShrink: shrink ? 1 : 0,
        paddingHorizontal: 4,
        borderRadius: 8,
        borderCurve: "continuous",
        backgroundColor: pressed ? colors.fill : "transparent",
        opacity: disabled ? 0.48 : 1,
      }}
    >
      {loading ? <ActivityIndicator size="small" color={colors.secondaryLabel} /> : icon}
      <Text
        numberOfLines={1}
        ellipsizeMode="tail"
        style={[type.footnote, { flexShrink: 1, minWidth: 0, color: primaryColor, fontWeight: "600" }]}
      >
        {primary}
        {secondary ? (
          <Text style={{ color: secondaryColor, fontWeight: "400" }}>{` ${secondary}`}</Text>
        ) : null}
      </Text>
      {showChevron ? (
        <Icon
          sf="chevron.down"
          md="expand_more"
          size={8.5}
          color={colors.tertiaryLabel}
          weight="bold"
        />
      ) : null}
    </View>
  );

  if (onPress) {
    return (
      <Pressable
        disabled={disabled}
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ disabled }}
        style={{ flexShrink: shrink ? 1 : 0, minWidth: 0, maxWidth: "100%" }}
      >
        {({ pressed }) => body(pressed)}
      </Pressable>
    );
  }
  return body(false);
}

/** Pre-session config option trigger (mode, effort, or toggle) inside the composer footer. */
function ConfigOptionItem({
  option,
  foldedToggles = [],
  locale,
  disabled,
  onSelect,
}: {
  option: SessionConfigOption;
  foldedToggles?: readonly SessionConfigOption[];
  locale: ReturnType<typeof useLocale>["locale"];
  disabled: boolean;
  onSelect: (optionId: string, value: string) => void;
}) {
  const title = optionLabel(option, locale);
  const currentLabel = valueLabel(option, option.current, locale);

  if (isToggle(option)) {
    const isOn = option.current === "on";
    const isPlan = option.id === "plan";
    return (
      <ComposerControlItem
        icon={
          <Icon
            sf={isPlan ? "list.bullet.clipboard" : "bolt.fill"}
            md={isPlan ? "checklist" : "bolt"}
            size={13}
            color={isOn ? colors.accent : colors.secondaryLabel}
          />
        }
        primary={title}
        tone={isOn ? "accent" : "neutral"}
        showChevron={false}
        disabled={disabled}
        accessibilityLabel={`${title}: ${currentLabel}`}
        onPress={() => {
          haptics.selection();
          onSelect(option.id, isOn ? "off" : "on");
        }}
      />
    );
  }

  const risky = option.category === "mode" && isRisky(option.current);
  const activeToggles = foldedToggles.filter((entry) => entry.current === "on");
  const handlers = new Map<string, () => void>();
  const actions: MenuAction[] = option.values.map((entry, idx) => {
    const id = `opt:${option.id}:${idx}`;
    handlers.set(id, () => onSelect(option.id, entry.value));
    return {
      id,
      title: valueLabel(option, entry.value, locale),
      subtitle: valueHint(option, entry.value, locale),
      state: entry.value === option.current ? ("on" as const) : ("off" as const),
      attributes: { disabled },
    };
  });

  for (const toggle of foldedToggles) {
    const isOn = toggle.current === "on";
    const id = `toggle:${toggle.id}`;
    handlers.set(id, () => onSelect(toggle.id, isOn ? "off" : "on"));
    actions.push({
      id,
      title: optionLabel(toggle, locale),
      subtitle: valueLabel(toggle, toggle.current, locale),
      image: toggle.id === "plan" ? "list.bullet.clipboard" : "bolt.fill",
      state: isOn ? ("on" as const) : ("off" as const),
      attributes: { disabled },
    });
  }

  return (
    <AppMenu
      title={title}
      shouldOpenOnLongPress={false}
      onOpenMenu={() => haptics.selection()}
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event) {
          haptics.selection();
          handlers.get(nativeEvent.event)?.();
        }
      }}
      style={{ flexShrink: 0, maxWidth: "46%" }}
    >
      <ComposerControlItem
        icon={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
            {option.category === "mode" ? (
              <Icon
                sf={risky ? "exclamationmark.shield.fill" : "lock.shield"}
                md={risky ? "gpp_maybe" : "shield"}
                size={13.5}
                color={risky ? colors.waiting : colors.secondaryLabel}
              />
            ) : (
              <Icon sf="gauge.medium" md="speed" size={13.5} color={colors.secondaryLabel} />
            )}
            {activeToggles.map((toggle) => (
              <Icon
                key={toggle.id}
                sf={toggle.id === "plan" ? "list.bullet.clipboard" : "bolt.fill"}
                md={toggle.id === "plan" ? "checklist" : "bolt"}
                size={12}
                color={colors.accent}
              />
            ))}
          </View>
        }
        primary={currentLabel}
        tone={risky ? "warning" : "neutral"}
        disabled={disabled}
        accessibilityLabel={`${title}: ${currentLabel}`}
      />
    </AppMenu>
  );
}

export function NewSessionScreen() {
  const dark = useColorScheme() === "dark";
  const focused = useIsFocused();
  const insets = usePageInsets();
  const geometry = usePageGeometry();
  const { fontScale } = useAppWindowDimensions();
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
  const { createSession, send, agentModels } = useActions();
  const { pick, locale } = useLocale();

  const agents = useMemo(
    () => (machine?.agents ?? []).filter((agent) => agent.installed && agent.tier !== "terminal"),
    [machine],
  );
  const remembered = sessionPreferences.read(machine?.machineId);
  const [agentPick, setAgentPick] = useState<{ machineId?: string; agent: string }>();
  const preferredAgent =
    agentPick?.machineId === machine?.machineId
      ? agentPick?.agent ?? params.agent ?? remembered.agent ?? lastAgent()
      : params.agent ?? remembered.agent ?? lastAgent();
  const agentId =
    preferredAgent === TERMINAL
      ? TERMINAL
      : (agents.find((a) => a.id === preferredAgent && usable(a)) ?? agents.find(usable))?.id;
  const setAgentId = useCallback(
    (agent: string) => {
      setAgentPick({ machineId: machine?.machineId, agent });
      sessionPreferences.remember(machine?.machineId, agent);
    },
    [machine?.machineId],
  );
  const terminal = agentId === TERMINAL;
  const selectedAgent = terminal
    ? undefined
    : (agents.find((agent) => agent.id === agentId) ?? agents.find(usable));

  // A directory picked in the browser joins the recent list, selected.
  const [pickedDir, setPickedDir] = useState<string | undefined>(params.cwd);
  const recent = useMemo(() => {
    const list = projects.slice(0, 5);
    if (pickedDir && !list.some((p) => p.cwd === pickedDir)) {
      list.unshift({ cwd: pickedDir, name: baseName(pickedDir), lastActiveAt: 0, sessionCount: 0 });
    }
    return list;
  }, [projects, pickedDir]);
  const [selectedCwd, setSelectedCwd] = useState<string | undefined>(params.cwd);
  const prevComputerKey = useRef(computer.key);
  useEffect(() => {
    if (prevComputerKey.current === computer.key) return;
    prevComputerKey.current = computer.key;
    if (params.computerKey !== computer.key) {
      setPickedDir(undefined);
      setSelectedCwd(undefined);
    }
  }, [computer.key, params.computerKey]);

  const cwd = newSessionDirectory(selectedCwd, machine?.home);
  const quick = !!machine?.home && cwd === machine.home;
  useEffect(
    () =>
      onDirectoryPicked((path) => {
        setPickedDir(path);
        setSelectedCwd(path);
      }),
    [],
  );

  // Git worktree state (resets per folder, never persisted).
  const git = useGitInfo(cwd || undefined);
  const branch = branchOf(git);
  const [worktree, setWorktree] = useState(false);
  useEffect(() => setWorktree(false), [cwd]);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Model & pre-session config state, scoped by (computerKey, agentKey, cwd) so refreshing
  // or switching models NEVER unmounts the active native menu.
  const [listed, setListed] = useState<ListedAgentModels>();
  const [pickedModel, setPickedModel] = useState<PickedAgentModel>();
  const [pickedConfig, setPickedConfig] = useState<PickedAgentConfig>();
  const [modelsRevision, setModelsRevision] = useState(0);
  const [forceRefreshRevision, setForceRefreshRevision] = useState(0);
  const [refreshingModelsScope, setRefreshingModelsScope] = useState<string | undefined>();
  const lastForceRefreshRef = useRef(0);

  const agentKey = !terminal && selectedAgent && usable(selectedAgent) ? selectedAgent.id : undefined;
  const rememberedAgent = agentKey ? remembered.agents[agentKey] : undefined;
  const queryModel =
    pickedModel?.computerKey === computer.key && pickedModel.agent === agentKey
      ? pickedModel.model
      : rememberedAgent?.model;

  const scope = modelScopeKey(computer.key, agentKey, cwd);
  const requestKey = modelRequestKey(
    computer.key,
    agentKey,
    cwd,
    queryModel,
    modelsRevision,
    forceRefreshRevision,
  );

  useEffect(() => {
    if (!online || !agentKey) {
      setRefreshingModelsScope(undefined);
      return;
    }
    let alive = true;
    const force = forceRefreshRevision > lastForceRefreshRef.current;
    lastForceRefreshRef.current = forceRefreshRevision;
    if (force) setRefreshingModelsScope(scope);
    void agentModels(agentKey, cwd || undefined, queryModel, force || undefined).then(
      (result) => {
        if (!alive) return;
        if (force) setRefreshingModelsScope(undefined);
        setListed({
          scope,
          requestKey,
          computerKey: computer.key,
          models: {
            ...result,
            models: Array.isArray(result?.models) ? result.models : [],
          },
        });
      },
      (reason: unknown) => {
        if (!alive) return;
        if (force) setRefreshingModelsScope(undefined);
        setListed((prev) => {
          // If we already have models for this scope, keep them visible rather than wiping the menu.
          if (prev && prev.scope === scope && prev.computerKey === computer.key && prev.models.models.length > 0) {
            return { ...prev, requestKey, error: reason instanceof Error ? reason.message : String(reason) };
          }
          return {
            scope,
            requestKey,
            computerKey: computer.key,
            models: { models: [] },
            error: reason instanceof Error ? reason.message : String(reason),
          };
        });
      },
    );
    return () => {
      alive = false;
    };
  }, [agentModels, online, agentKey, cwd, queryModel, scope, requestKey, computer.key, forceRefreshRevision]);

  const modelState = useMemo(
    () =>
      resolveNewSessionModelState({
        online,
        computerKey: computer.key,
        agentKey,
        cwd,
        listed,
        pickedModel,
        pickedConfig,
        rememberedAgent,
      }),
    [online, computer.key, agentKey, cwd, listed, pickedModel, pickedConfig, rememberedAgent],
  );

  const {
    configKey,
    listing,
    models,
    modelToCreate,
    effectiveModel,
    shownModel,
    mergedConfig,
    configOptions,
    configToCreate,
    unavailableModel,
  } = modelState;

  const refreshModels = useCallback((force = false) => {
    if (force) setForceRefreshRevision((v) => v + 1);
    else setModelsRevision((v) => v + 1);
  }, []);

  const selectModel = useCallback(
    (modelValue: string) => {
      if (!agentKey) return;
      haptics.selection();
      setPickedModel({ computerKey: computer.key, agent: agentKey, model: modelValue });
      sessionPreferences.remember(machine?.machineId, agentKey, {
        model: modelValue,
        ...(models?.configEpoch ? { configEpoch: models.configEpoch } : {}),
      });
    },
    [agentKey, computer.key, machine?.machineId, models?.configEpoch],
  );

  const selectConfigOption = useCallback(
    (optionId: string, value: string) => {
      setPickedConfig({
        computerKey: computer.key,
        key: configKey,
        values: { ...mergedConfig, [optionId]: value },
      });
      if (agentKey) {
        sessionPreferences.remember(machine?.machineId, agentKey, {
          config: { [optionId]: value },
          ...(models?.configEpoch ? { configEpoch: models.configEpoch } : {}),
        });
      }
    },
    [agentKey, computer.key, configKey, machine?.machineId, mergedConfig, models?.configEpoch],
  );

  // Pair effort into the model picker and fold toggles into the mode menu (matching Desktop
  // NewSessionWorkspace) so the composer footer always stays a clean, single non-wrapping row.
  const { visibleConfigOptions, foldedToggles, combinedEffortOption } = useMemo(() => {
    const modeOpt = configOptions.find((opt) => opt.category === "mode" && !isToggle(opt));
    const toggles: SessionConfigOption[] = [];
    const primary: SessionConfigOption[] = [];
    for (const opt of configOptions) {
      if (modeOpt && isToggle(opt)) toggles.push(opt);
      else primary.push(opt);
    }
    const hasModelPicker = Boolean(models && models.models.length > 0);
    const effortOpt = hasModelPicker ? primary.find((opt) => opt.category === "effort") : undefined;
    const remaining = effortOpt ? primary.filter((opt) => opt.id !== effortOpt.id) : primary;
    return {
      visibleConfigOptions: remaining,
      foldedToggles: toggles,
      combinedEffortOption: effortOpt,
    };
  }, [configOptions, models]);

  const modelMenu = useMemo(() => {
    if (!models || models.models.length === 0) return null;
    return buildNewSessionModelMenu({
      models,
      currentModel: effectiveModel,
      agentKey,
      locale,
      busy,
      onSelectModel: selectModel,
      onRefresh: online ? () => refreshModels(true) : undefined,
      effortOption: combinedEffortOption
        ? {
            option: combinedEffortOption,
            title: optionLabel(combinedEffortOption, locale),
            currentLabel: valueLabel(combinedEffortOption, combinedEffortOption.current, locale),
            valueLabelOf: (value) => valueLabel(combinedEffortOption, value, locale),
            valueHintOf: (value) => valueHint(combinedEffortOption, value, locale),
            onSelect: (value) => {
              haptics.selection();
              selectConfigOption(combinedEffortOption.id, value);
            },
          }
        : undefined,
      labels: {
        defaultTag: pick({ zh: "默认", en: "Default", ja: "デフォルト" }),
        viewUsage: pick({ zh: "查看用量", en: "View usage", ja: "使用量を表示" }),
        refreshModels: pick({ zh: "刷新模型列表", en: "Refresh models", ja: "モデル一覧を更新" }),
      },
    });
  }, [
    models,
    effectiveModel,
    agentKey,
    locale,
    busy,
    online,
    pick,
    selectModel,
    refreshModels,
    combinedEffortOption,
    selectConfigOption,
  ]);

  const modelTrigger = useMemo(() => {
    const effortSuffix = combinedEffortOption
      ? valueLabel(combinedEffortOption, combinedEffortOption.current, locale)
      : undefined;
    if (!shownModel) {
      return {
        primaryLabel: pick({ zh: "默认模型", en: "Default", ja: "デフォルト" }),
        variantLabel: effortSuffix,
      };
    }
    const rawLabel = formatRawModelLabel(shownModel);
    const formatted = formatModelTriggerDisplay(
      { value: shownModel.value, label: rawLabel, group: shownModel.group },
      rawLabel,
      agentKey,
      locale,
    );
    return {
      primaryLabel: formatted.primaryLabel,
      variantLabel: formatted.variantLabel ?? effortSuffix,
    };
  }, [shownModel, agentKey, locale, pick, combinedEffortOption]);

  const notSignedIn = agents.filter((agent) => agent.auth?.state === "missing");
  const missingAuth = notSignedIn.length
    ? {
        names: notSignedIn
          .map((agent) => agentLook(agent.id, agent.label).short)
          .join(pick({ zh: "、", en: ", ", ja: "、" })),
        hint: notSignedIn.length === 1 ? notSignedIn[0]!.auth?.hint : undefined,
      }
    : undefined;

  const targetCwd = cwd;
  const ready = online && (terminal || (!!selectedAgent && usable(selectedAgent))) && targetCwd.length > 0 && !busy;

  // Image, camera, audio, and file attachments (matching normal session Composer)
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const attachmentsRef = useRef<DraftAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const uploadCacheRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    uploadCacheRef.current.clear();
  }, [computer.key, targetCwd, worktree]);
  useEffect(
    () => () => {
      for (const item of attachmentsRef.current) item.source?.dispose();
    },
    [],
  );

  const canUploadFiles = Boolean(targetCwd && hasHostFeature(machine, "fileManage"));
  const canAttachImages = (selectedAgent?.capabilities.images ?? false) || canUploadFiles;
  const canAttachAudio = (selectedAgent?.capabilities.audio ?? false) || canUploadFiles;
  const canAttachFiles = (selectedAgent?.capabilities.embeddedContext ?? false) || canUploadFiles;
  const imageRoom = Math.max(0, MAX_IMAGES - attachments.filter(isDraftImage).length);

  const addPicked = async (
    assets: { uri: string; name: string; mimeType?: string | null }[],
    kind?: "image" | "audio",
  ) => {
    const picked: DraftAttachment[] = [];
    let room = imageRoom;
    let skipped = false;
    try {
      for (const asset of assets) {
        const item = await pickedAttachment(asset.uri, asset.name, asset.mimeType, kind);
        if (isDraftImage(item) && room-- <= 0) {
          item.source?.dispose();
          skipped = true;
          continue;
        }
        picked.push(item);
      }
      const capabilities = selectedAgent?.capabilities;
      if (!canUploadFiles && attachmentsNeedUpload([...attachments, ...picked].map(draftAttachmentToInput), capabilities)) {
        requireHostFeature(machine, "fileManage");
        throw new Error(
          pick({
            zh: "缺少会话目录，无法上传附件",
            en: "Missing session directory. Cannot upload attachments.",
            ja: "セッションディレクトリが不明なため添付ファイルをアップロードできません",
          }),
        );
      }
    } catch (reason) {
      for (const item of picked) item.source?.dispose();
      throw reason;
    }
    if (skipped) {
      Alert.alert(
        pick({
          zh: `每条消息最多添加 ${MAX_IMAGES} 张图片`,
          en: `Up to ${MAX_IMAGES} images per message`,
          ja: `画像は1メッセージにつき最大${MAX_IMAGES}枚です`,
        }),
      );
    }
    if (picked.length) {
      setAttachments((current) => [...current, ...picked]);
      if (error) setError(null);
      haptics.selection();
    }
  };

  const addImage = async (camera: boolean) => {
    if (!imageRoom) {
      Alert.alert(
        pick({
          zh: `每条消息最多添加 ${MAX_IMAGES} 张图片`,
          en: `Up to ${MAX_IMAGES} images per message`,
          ja: `画像は1メッセージにつき最大${MAX_IMAGES}枚です`,
        }),
      );
      return;
    }
    const options: ImagePicker.ImagePickerOptions = {
      mediaTypes: ["images"],
      quality: 1,
      allowsMultipleSelection: !camera && imageRoom > 1,
      selectionLimit: imageRoom,
    };
    try {
      if (camera) {
        const permissionRes = await ImagePicker.requestCameraPermissionsAsync();
        if (!permissionRes.granted) {
          Alert.alert(
            pick({ zh: "没有相机权限", en: "Camera permission required", ja: "カメラの権限が必要です" }),
            pick({
              zh: "可以在系统设置里允许 LinkShell 使用相机。",
              en: "Allow camera access in Settings.",
              ja: "システム設定でカメラを許可してください。",
            }),
          );
          return;
        }
      }
      const result = camera
        ? await ImagePicker.launchCameraAsync(options)
        : await ImagePicker.launchImageLibraryAsync(options);
      if (result.canceled) return;
      await addPicked(
        result.assets.map((asset, index) => ({
          uri: asset.uri,
          name:
            asset.fileName?.trim() ||
            `image-${index + 1}.${asset.mimeType?.split("/")[1]?.replace("jpeg", "jpg") ?? "jpg"}`,
          mimeType: asset.mimeType,
        })),
        "image",
      );
    } catch (reason) {
      Alert.alert(
        pick({ zh: "没能添加图片", en: "Could not add image", ja: "画像を追加できませんでした" }),
        describeActionError(reason),
      );
    }
  };

  const addDocument = async (audio: boolean) => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: audio ? "audio/*" : "*/*",
        copyToCacheDirectory: true,
        multiple: true,
      });
      if (!result.canceled) await addPicked(result.assets, audio ? "audio" : undefined);
    } catch (reason) {
      Alert.alert(
        pick({ zh: "没能添加附件", en: "Could not add attachment", ja: "添付ファイルを追加できませんでした" }),
        describeActionError(reason),
      );
    }
  };

  const addPickedRef = useRef(addPicked);
  addPickedRef.current = addPicked;

  const pasteImageFromClipboard = async () => {
    if (!imageRoom) {
      Alert.alert(
        pick({
          zh: `每条消息最多添加 ${MAX_IMAGES} 张图片`,
          en: `Up to ${MAX_IMAGES} images per message`,
          ja: `画像は1メッセージにつき最大${MAX_IMAGES}枚です`,
        }),
      );
      return;
    }
    try {
      const pasted = await readImageFromClipboard();
      if (!pasted) {
        Alert.alert(
          pick({ zh: "剪贴板里没有图片", en: "No image on the clipboard", ja: "クリップボードに画像がありません" }),
        );
        return;
      }
      await addPicked([pasted], "image");
    } catch (reason) {
      Alert.alert(
        pick({ zh: "没能粘贴图片", en: "Could not paste image", ja: "画像を貼り付けられませんでした" }),
        describeActionError(reason),
      );
    }
  };

  const attachDisabled = busy || !online;

  useEffect(() => {
    if (!focused || terminal || attachDisabled || !canAttachImages) return;
    return subscribeComposerImagePaste((image) => {
      void addPickedRef.current(
        [{ uri: image.uri, name: image.fileName || "pasted-image.png", mimeType: image.mimeType || "image/png" }],
        "image",
      ).catch((reason: unknown) => {
        Alert.alert(
          pick({ zh: "没能粘贴图片", en: "Could not paste image", ja: "画像を貼り付けられませんでした" }),
          describeActionError(reason),
        );
      });
    });
  }, [focused, terminal, attachDisabled, canAttachImages, pick]);

  const attachMenuActions = useMemo<MenuAction[]>(
    () => [
      ...(canAttachImages
        ? [
            { id: "photo", title: pick({ zh: "照片", en: "Photos", ja: "写真" }), image: "photo.on.rectangle", ...(attachDisabled ? { attributes: { disabled: true } } : {}) },
            { id: "camera", title: pick({ zh: "拍照", en: "Camera", ja: "カメラ" }), image: "camera", ...(attachDisabled ? { attributes: { disabled: true } } : {}) },
            { id: "paste-image", title: pick({ zh: "粘贴图片", en: "Paste Image", ja: "画像を貼り付け" }), image: "doc.on.clipboard", ...(attachDisabled ? { attributes: { disabled: true } } : {}) },
          ]
        : []),
      ...(canAttachAudio
        ? [{ id: "audio", title: pick({ zh: "音频文件", en: "Audio File", ja: "音声ファイル" }), image: "waveform", ...(attachDisabled ? { attributes: { disabled: true } } : {}) }]
        : []),
      ...(canAttachFiles
        ? [{ id: "file", title: pick({ zh: "文件内容", en: "File Contents", ja: "ファイルの内容" }), image: "doc", ...(attachDisabled ? { attributes: { disabled: true } } : {}) }]
        : []),
    ],
    [canAttachImages, canAttachAudio, canAttachFiles, attachDisabled, pick],
  );

  const remember = (id: string) => {
    sessionPreferences.remember(machine?.machineId, id);
    try {
      Storage.setItemSync(LAST_AGENT_KEY, id);
    } catch {
      // Convenience only.
    }
  };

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
        const { terminal: created } = await link.call("terminals.create", {
          cwd: targetCwd,
          command: prompt.trim() || undefined,
        });
        remember(TERMINAL);
        router.replace({
          pathname: "/terminal/[id]",
          params: { id: created.id, computerKey: computer.key },
        });
      } catch (reason) {
        haptics.error();
        setError(describeActionError(reason));
        setBusy(false);
      }
      return;
    }
    if (!selectedAgent) {
      setBusy(false);
      return;
    }
    try {
      const text = prompt.trim();
      const currentAttachments = attachments;
      const inputs = currentAttachments.map(draftAttachmentToInput);
      const hasPromptContent = text.length > 0 || inputs.length > 0;
      const useWorktree = worktree && !!git;
      const capabilities = selectedAgent.capabilities;
      const needsUpload = inputs.length > 0 && attachmentsNeedUpload(inputs, capabilities);
      if (needsUpload && !canUploadFiles) {
        requireHostFeature(machine, "fileManage");
      }

      const input = {
        agent: selectedAgent.id,
        cwd: targetCwd,
        worktree: useWorktree || undefined,
        model: modelToCreate,
        config: configToCreate,
      };
      const attachmentSig = currentAttachments.map((item) => `${item.id ?? item.uri}:${item.name}`);
      const key = JSON.stringify([input, text, attachmentSig]);
      if (createRequest.current?.key !== key) createRequest.current = { key, id: randomUUID() };
      const callUpload = canUploadFiles
        ? (uploadParams: Parameters<typeof link.call<"fs.upload">>[1], timeoutMs?: number) =>
            link.call("fs.upload", uploadParams, timeoutMs ?? UPLOAD_TIMEOUT_MS)
        : undefined;

      // Files have to land inside the new worktree, so create the session first and send the first message into it.
      if (useWorktree && hasPromptContent && needsUpload) {
        const session = await createSession({
          ...input,
          requestId: createRequest.current.id,
        });
        createRequest.current = undefined;
        remember(selectedAgent.id);
        try {
          const blocks = await buildPromptContentBlocks({
            text,
            attachments: inputs,
            capabilities,
            uploadDir: session.cwd,
            uploadCache: uploadCacheRef.current,
            callUpload,
            locale,
          });
          if (blocks.length > 0) {
            void send(session.id, blocks).catch(() => {});
          }
          for (const item of currentAttachments) item.source?.dispose();
          setAttachments([]);
          uploadCacheRef.current.clear();
        } catch (uploadError) {
          Alert.alert(
            pick({ zh: "首条带附件消息未发出", en: "Couldn't send initial attachment", ja: "最初の添付メッセージを送信できませんでした" }),
            describeActionError(uploadError),
          );
        }
        router.replace({
          pathname: "/session/[id]",
          params: { id: session.id, computerKey: computer.key },
        });
        return;
      }

      const promptBlocks = hasPromptContent
        ? await buildPromptContentBlocks({
            text,
            attachments: inputs,
            capabilities,
            uploadDir: targetCwd,
            uploadCache: uploadCacheRef.current,
            callUpload,
            locale,
          })
        : undefined;

      const session = await createSession({
        ...input,
        requestId: createRequest.current.id,
        prompt: promptBlocks && promptBlocks.length > 0 ? promptBlocks : undefined,
        clientMessageId: promptBlocks && promptBlocks.length > 0 ? createRequest.current.id : undefined,
      });
      createRequest.current = undefined;
      for (const item of currentAttachments) item.source?.dispose();
      setAttachments([]);
      uploadCacheRef.current.clear();
      remember(selectedAgent.id);
      router.replace({
        pathname: "/session/[id]",
        params: { id: session.id, computerKey: computer.key },
      });
    } catch (reason) {
      haptics.error();
      setError(describeActionError(reason));
      setBusy(false);
    }
  };

  const computerName = computerDisplayName(computer, computerNames);
  const computerActions: MenuAction[] = computers.map((entry) => {
    const pooled = pooledStatuses[entry.key];
    const entryLocked = pooled
      ? pooled.status === "locked"
      : entry.kind === "relay" && Boolean(entry.machine.locked);
    const entryOnline = pooled
      ? pooled.status === "online"
      : entry.key === computer.key
        ? online
        : entry.kind === "relay" && relayStatus[entry.gateway] === "online" && entry.machine.online;
    return {
      id: entry.key,
      title: computerDisplayName(entry, computerNames),
      subtitle: entryLocked
        ? pick({ zh: "需要密码", en: "Locked", ja: "ロック中" })
        : entryOnline
          ? pick({ zh: "在线", en: "Online", ja: "オンライン" })
          : pick({ zh: "离线", en: "Offline", ja: "オフライン" }),
      image: "laptopcomputer",
      state: entry.key === computer.key ? ("on" as const) : ("off" as const),
    };
  });

  const shortenedCwd = cwd ? shortPath(cwd) : "";
  const pathParts = useMemo(
    () =>
      quick
        ? { parent: "", name: pick({ zh: "快速会话", en: "Quick Session", ja: "クイックセッション" }) }
        : shortenedCwd
          ? splitDisplayPath(shortenedCwd)
          : { parent: "", name: pick({ zh: "选择项目", en: "Choose Project", ja: "プロジェクトを選択" }) },
    [quick, shortenedCwd, pick],
  );

  const directoryActions: MenuAction[] = [
    {
      id: QUICK_SESSION_ACTION,
      title: pick({ zh: "快速会话", en: "Quick Session", ja: "クイックセッション" }),
      subtitle: pick({
        zh: "无需选择项目，在个人目录中开始",
        en: "No project needed: starts in your home folder",
        ja: "プロジェクトを選ばず、ホームフォルダで開始",
      }),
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
      title: pick({
        zh: "浏览电脑上的目录…",
        en: "Browse folders on the computer…",
        ja: "コンピュータのフォルダを参照…",
      }),
      image: "folder.badge.plus",
    },
  ];

  const foldLayout = useMemo(
    () =>
      newSessionFoldLayout(
        geometry.frame.width,
        geometry.frame.height,
        geometry.metrics?.divisions ?? [],
        fontScale,
      ),
    [geometry.frame.width, geometry.frame.height, geometry.metrics?.divisions, fontScale],
  );

  const compactHorizontal = geometry.frame.width > 0 && geometry.frame.width < 360;
  const compactVertical = geometry.frame.height > 0 && geometry.frame.height < 640;
  const centerStage = foldLayout.mode === "stage" && geometry.frame.height >= 640;
  const horizontalInset = compactHorizontal ? 14 : listLayout.inset;
  const showParentPath = geometry.frame.width >= 480 && pathParts.parent.length > 0 && foldLayout.mode !== "book";

  const agentMenu = useMemo(
    () =>
      buildNewSessionAgentMenu({
        agents,
        selectedAgentId: selectedAgent?.id,
        terminalSelected: terminal,
        busy,
        labelOf: (agent) => agentLook(agent.id, agent.label).short,
        tierLabelOf: (agent) => tierCopy[agent.tier].label,
        onSelectAgent: (id) => {
          haptics.selection();
          setAgentId(id);
        },
        onSelectTerminal: () => {
          haptics.selection();
          setAgentId(TERMINAL);
        },
        labels: {
          terminalTitle: pick({ zh: "终端", en: "Terminal", ja: "ターミナル" }),
          terminalSubtitle: pick({ zh: "交互式命令行", en: "Interactive shell", ja: "対話シェル" }),
          signedOut: pick({ zh: "未登录", en: "Signed out", ja: "未ログイン" }),
          unavailableGroup: (count) =>
            pick({
              zh: `未登录（${count} 个）`,
              en: `Signed out (${count})`,
              ja: `未ログイン（${count} 件）`,
            }),
        },
      }),
    [agents, selectedAgent?.id, terminal, busy, pick, setAgentId],
  );

  const selectedAgentLabel = terminal
    ? pick({ zh: "终端", en: "Terminal", ja: "ターミナル" })
    : selectedAgent
      ? agentLook(selectedAgent.id, selectedAgent.label).short
      : pick({ zh: "选择 Agent", en: "Choose agent", ja: "エージェントを選択" });

  // ── Sub-sections shared across stage, tabletop, and book layouts ──

  const heroSection = (
    <View style={{ alignItems: "center", gap: compactVertical ? 10 : 14 }}>
      <View style={{ alignItems: "center", gap: compactVertical ? 6 : 10 }}>
        <View
          style={{
            width: compactVertical ? 42 : 48,
            height: compactVertical ? 42 : 48,
            borderRadius: 14,
            borderCurve: "continuous",
            backgroundColor: colors.card,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: dark ? colors.separator : "rgba(16,16,28,0.08)",
            alignItems: "center",
            justifyContent: "center",
            ...(!dark ? { boxShadow: "0 2px 10px rgba(16,16,28,0.06), 0 1px 2px rgba(16,16,28,0.04)" } : null),
          }}
        >
          {terminal ? (
            <TerminalTile size={compactVertical ? 24 : 28} />
          ) : selectedAgent ? (
            <AgentTile agent={selectedAgent.id} size={compactVertical ? 24 : 28} />
          ) : (
            <Icon sf="sparkles" md="auto_awesome" size={22} color={colors.secondaryLabel} />
          )}
        </View>

        <Text
          accessibilityRole="header"
          style={[type.title, { color: colors.label, textAlign: "center", letterSpacing: -0.4 }]}
        >
          {pick({ zh: "新建会话", en: "New session", ja: "新しいセッション" })}
        </Text>
      </View>

      {/* Calm target selector row: Agent dropdown (+ Computer dropdown when multiple computers exist) */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          maxWidth: "100%",
        }}
      >
        <AppMenu
          title={pick({ zh: "选择 Agent", en: "Choose agent", ja: "エージェントを選択" })}
          shouldOpenOnLongPress={false}
          onOpenMenu={() => haptics.selection()}
          actions={agentMenu.actions}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event) {
              agentMenu.handlers.get(nativeEvent.event)?.();
            }
          }}
          style={{ maxWidth: "100%" }}
        >
          <View
            accessible
            accessibilityRole="button"
            accessibilityLabel={pick({
              zh: `当前 Agent：${selectedAgentLabel}`,
              en: `Agent: ${selectedAgentLabel}`,
              ja: `エージェント：${selectedAgentLabel}`,
            })}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 7,
              minHeight: 36,
              paddingLeft: 10,
              paddingRight: 11,
              borderRadius: 11,
              borderCurve: "continuous",
              backgroundColor: colors.card,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: dark ? colors.separator : "rgba(16,16,28,0.09)",
              ...(!dark ? { boxShadow: "0 1px 4px rgba(16,16,28,0.06)" } : null),
              maxWidth: "100%",
            }}
          >
            {terminal ? (
              <TerminalTile size={18} />
            ) : selectedAgent ? (
              <AgentTile agent={selectedAgent.id} size={18} />
            ) : (
              <Icon sf="sparkles" md="auto_awesome" size={15} color={colors.secondaryLabel} />
            )}
            <Text
              numberOfLines={1}
              style={[type.subhead, { flexShrink: 1, color: colors.label, fontWeight: "600", maxWidth: 200 }]}
            >
              {selectedAgentLabel}
            </Text>
            <Icon
              sf="chevron.up.chevron.down"
              md="unfold_more"
              size={11}
              color={colors.tertiaryLabel}
              weight="semibold"
            />
          </View>
        </AppMenu>

        {computers.length > 1 ? (
          <AppMenu
            title={pick({ zh: "在哪台电脑上新建", en: "Create session on", ja: "作成先のコンピュータ" })}
            shouldOpenOnLongPress={false}
            onOpenMenu={() => haptics.selection()}
            actions={computerActions}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event && nativeEvent.event !== computer.key) {
                haptics.selection();
                useComputers.getState().select(nativeEvent.event);
              }
            }}
            style={{ maxWidth: "100%" }}
          >
            <View
              accessible
              accessibilityRole="button"
              accessibilityLabel={pick({
                zh: `目标电脑：${computerName}`,
                en: `Target computer: ${computerName}`,
                ja: `作成先コンピュータ：${computerName}`,
              })}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                minHeight: 36,
                paddingHorizontal: 11,
                borderRadius: 11,
                borderCurve: "continuous",
                backgroundColor: colors.fill,
                maxWidth: "100%",
              }}
            >
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: online ? colors.ok : colors.tertiaryLabel,
                }}
              />
              <Icon sf="laptopcomputer" md="laptop_mac" size={13} color={colors.secondaryLabel} />
              <Text
                numberOfLines={1}
                style={[type.footnote, { flexShrink: 1, color: colors.secondaryLabel, fontWeight: "500", maxWidth: 180 }]}
              >
                {computerName}
              </Text>
              <Icon
                sf="chevron.up.chevron.down"
                md="unfold_more"
                size={11}
                color={colors.tertiaryLabel}
                weight="semibold"
              />
            </View>
          </AppMenu>
        ) : null}
      </View>
    </View>
  );

  const composerCard = (
    <View
      style={{
        borderRadius: 20,
        borderCurve: "continuous",
        backgroundColor: colors.card,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: dark ? colors.separator : "rgba(16,16,28,0.09)",
        ...(!dark
          ? { boxShadow: "0 4px 20px rgba(16,16,28,0.06), 0 1px 3px rgba(16,16,28,0.04)" }
          : null),
      }}
    >
      {!terminal && attachments.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8, paddingHorizontal: 14, paddingTop: 12, paddingBottom: 2 }}
        >
          {attachments.map((item, index) => (
            <View key={`${item.id ?? item.uri}-${index}`}>
              {item.kind === "audio" || item.kind === "resource" || item.kind === "resource_link" ? (
                <View
                  style={{
                    width: 108,
                    height: 64,
                    borderRadius: radius.control,
                    borderCurve: "continuous",
                    backgroundColor: colors.fill,
                    padding: 8,
                    justifyContent: "center",
                    gap: 4,
                  }}
                >
                  <Icon
                    sf={item.kind === "audio" ? "waveform" : item.kind === "resource_link" ? "link" : "doc"}
                    md={item.kind === "audio" ? "graphic_eq" : item.kind === "resource_link" ? "link" : "description"}
                    size={18}
                    color={colors.accent}
                  />
                  <Text numberOfLines={1} style={[type.caption, { color: colors.label }]}>
                    {item.name ?? "File"}
                  </Text>
                </View>
              ) : (
                <Image
                  source={{ uri: item.uri }}
                  style={{ width: 64, height: 64, borderRadius: radius.control }}
                  contentFit="cover"
                />
              )}
              <Pressable
                disabled={busy}
                onPress={() => {
                  item.source?.dispose();
                  setAttachments((current) => current.filter((_, i) => i !== index));
                }}
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: "移除附件", en: "Remove attachment", ja: "添付を削除" })}
                style={{
                  position: "absolute",
                  top: 0,
                  right: 0,
                  width: 36,
                  height: 36,
                  alignItems: "flex-end",
                  justifyContent: "flex-start",
                  paddingTop: 2,
                  paddingRight: 2,
                }}
              >
                <View
                  style={{
                    width: 20,
                    height: 20,
                    borderRadius: 10,
                    backgroundColor: "rgba(0,0,0,0.65)",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Icon sf="xmark" md="close" size={9} color="#ffffff" weight="bold" />
                </View>
              </Pressable>
            </View>
          ))}
        </ScrollView>
      ) : null}

      <TextInput
        value={prompt}
        onChangeText={(next) => {
          setPrompt(next);
          if (error) setError(null);
        }}
        multiline={!terminal}
        autoCapitalize={terminal ? "none" : "sentences"}
        keyboardType={
          terminal ? (Platform.OS === "android" ? "visible-password" : "ascii-capable") : "default"
        }
        autoCorrect={!terminal}
        spellCheck={!terminal}
        returnKeyType={terminal ? "go" : "default"}
        onSubmitEditing={terminal ? () => void start() : undefined}
        accessibilityLabel={
          terminal
            ? pick({ zh: "启动命令", en: "Startup command", ja: "起動コマンド" })
            : pick({ zh: "任务描述", en: "Task prompt", ja: "タスクの説明" })
        }
        placeholder={
          terminal
            ? pick({
                zh: "启动命令（可选，例如 npm run dev）",
                en: "Command (optional, e.g. npm run dev)",
                ja: "起動コマンド（任意、例：npm run dev）",
              })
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
          terminal && prompt ? { fontFamily: mono, fontSize: 15 } : null,
          {
            minHeight: terminal ? 56 : compactVertical ? 84 : 108,
            maxHeight: 220,
            color: colors.label,
            paddingHorizontal: 16,
            paddingTop: 14,
            paddingBottom: 10,
            textAlignVertical: terminal ? "center" : "top",
          },
        ]}
      />

      {/* Composer Footer: Clean single-row inline controls (matches normal Composer) + Start button */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          paddingHorizontal: 10,
          paddingTop: 2,
          paddingBottom: 10,
        }}
      >
        {!terminal && attachMenuActions.length > 0 ? (
          <AppMenu
            actions={attachMenuActions}
            shouldOpenOnLongPress={false}
            onOpenMenu={() => {
              if (!attachDisabled) haptics.selection();
            }}
            onPressAction={({ nativeEvent }) => {
              if (attachDisabled) return;
              const id = nativeEvent.event;
              if (id === "photo") void addImage(false);
              else if (id === "camera") void addImage(true);
              else if (id === "paste-image") void pasteImageFromClipboard();
              else if (id === "audio") void addDocument(true);
              else if (id === "file") void addDocument(false);
            }}
            style={{ flexShrink: 0 }}
          >
            <View
              accessible
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: "添加图片或附件", en: "Add image or attachment", ja: "画像や添付を追加" })}
              pointerEvents={busy || !online ? "none" : "auto"}
              style={{
                width: 34,
                height: 34,
                borderRadius: 17,
                backgroundColor: colors.fill,
                alignItems: "center",
                justifyContent: "center",
                opacity: busy || !online ? 0.45 : 1,
              }}
            >
              <Icon sf="plus" md="add" size={14} weight="medium" color={colors.label} />
            </View>
          </AppMenu>
        ) : null}

        <View
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            flexWrap: "nowrap",
            alignItems: "center",
            gap: 2,
            overflow: "hidden",
          }}
        >
          {terminal ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                minHeight: 36,
                paddingHorizontal: 6,
              }}
            >
              <Icon sf="terminal" md="terminal" size={13.5} color={colors.secondaryLabel} />
              <Text numberOfLines={1} style={[type.footnote, { color: colors.secondaryLabel, fontWeight: "500" }]}>
                {pick({ zh: "交互式终端", en: "Interactive shell", ja: "対話シェル" })}
              </Text>
            </View>
          ) : (
            <>
              {online && agentKey && !listing ? (
                <ComposerControlItem
                  loading
                  shrink
                  showChevron={false}
                  primary={pick({ zh: "读取模型…", en: "Loading models…", ja: "モデル読込中…" })}
                  accessibilityLabel={pick({ zh: "正在读取模型", en: "Loading models", ja: "モデルを読み込み中" })}
                />
              ) : null}

              {listing?.error && (!models || models.models.length === 0) ? (
                <ComposerControlItem
                  icon={<Icon sf="arrow.clockwise" md="refresh" size={13.5} color={colors.accent} />}
                  primary={pick({ zh: "重试模型", en: "Retry models", ja: "再読み込み" })}
                  tone="accent"
                  shrink
                  showChevron={false}
                  disabled={busy}
                  accessibilityLabel={pick({ zh: "重试读取模型", en: "Retry loading models", ja: "モデルを再読み込み" })}
                  onPress={() => {
                    haptics.selection();
                    refreshModels(true);
                  }}
                />
              ) : null}

              {models && models.models.length > 0 && modelMenu ? (
                <AppMenu
                  title={pick({ zh: "选择模型", en: "Choose a model", ja: "モデルを選択" })}
                  shouldOpenOnLongPress={false}
                  onOpenMenu={() => haptics.selection()}
                  actions={modelMenu.actions}
                  onPressAction={({ nativeEvent }) => {
                    if (nativeEvent.event) {
                      modelMenu.handlers.get(nativeEvent.event)?.();
                    }
                  }}
                  style={{ flexShrink: 1, minWidth: 0, maxWidth: "100%" }}
                >
                  <ComposerControlItem
                    primary={modelTrigger.primaryLabel}
                    secondary={modelTrigger.variantLabel}
                    shrink
                    disabled={busy}
                    accessibilityLabel={pick({
                      zh: `选择模型：${modelTrigger.variantLabel ? `${modelTrigger.primaryLabel} ${modelTrigger.variantLabel}` : modelTrigger.primaryLabel}`,
                      en: `Choose model: ${modelTrigger.variantLabel ? `${modelTrigger.primaryLabel} ${modelTrigger.variantLabel}` : modelTrigger.primaryLabel}`,
                      ja: `モデルを選択：${modelTrigger.variantLabel ? `${modelTrigger.primaryLabel} ${modelTrigger.variantLabel}` : modelTrigger.primaryLabel}`,
                    })}
                  />
                </AppMenu>
              ) : models && !listing?.error && models.models.length === 0 ? (
                <ComposerControlItem
                  loading={refreshingModelsScope === scope}
                  icon={
                    models.cached ? (
                      <Icon sf="arrow.clockwise" md="refresh" size={13.5} color={colors.secondaryLabel} />
                    ) : (
                      <Icon sf="cpu" md="memory" size={13.5} color={colors.secondaryLabel} />
                    )
                  }
                  primary={
                    refreshingModelsScope === scope
                      ? pick({ zh: "获取模型中…", en: "Fetching models…", ja: "モデル取得中…" })
                      : models.cached
                        ? pick({ zh: "未运行 · 获取模型", en: "Not running · Fetch", ja: "未起動 · モデル取得" })
                        : pick({ zh: "默认模型", en: "Default model", ja: "デフォルト" })
                  }
                  shrink
                  showChevron={false}
                  disabled={busy || refreshingModelsScope === scope}
                  accessibilityLabel={
                    models.cached
                      ? pick({ zh: "启动并获取模型与额度", en: "Launch and fetch models", ja: "起動してモデルを取得" })
                      : pick({ zh: "刷新默认模型", en: "Refresh models", ja: "モデルを更新" })
                  }
                  onPress={() => {
                    haptics.selection();
                    refreshModels(true);
                  }}
                />
              ) : null}

              {visibleConfigOptions.map((option) => (
                <ConfigOptionItem
                  key={option.id}
                  option={option}
                  foldedToggles={option.category === "mode" && !isToggle(option) ? foldedToggles : undefined}
                  locale={locale}
                  disabled={busy}
                  onSelect={selectConfigOption}
                />
              ))}
            </>
          )}
        </View>

        <Pressable
          onPress={() => void start()}
          disabled={!ready}
          accessibilityRole="button"
          accessibilityLabel={
            terminal
              ? pick({ zh: "打开终端", en: "Open terminal", ja: "ターミナルを開く" })
              : pick({ zh: "开始会话", en: "Start session", ja: "セッションを開始" })
          }
          accessibilityState={{ disabled: !ready, busy }}
          hitSlop={6}
          style={({ pressed }) => ({
            width: 36,
            height: 36,
            borderRadius: 18,
            backgroundColor: ready ? colors.accentFill : colors.fillStrong,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            opacity: pressed ? 0.65 : 1,
          })}
        >
          {busy ? (
            <ActivityIndicator size="small" color={ready ? colors.onAccent : colors.secondaryLabel} />
          ) : (
            <Icon
              sf="arrow.up"
              md="arrow_upward"
              size={17}
              color={ready ? colors.onAccent : colors.tertiaryLabel}
              weight="bold"
            />
          )}
        </Pressable>
      </View>
    </View>
  );

  const workspaceTargetSection = (
    <View style={{ gap: 10 }}>
      {/* Context Bar: Folder picker + Git branch + Worktree toggle */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 140 }}>
          <AppMenu
            title={pick({ zh: "在哪个目录里运行", en: "Run in which folder", ja: "実行するフォルダ" })}
            shouldOpenOnLongPress={false}
            onOpenMenu={() => haptics.selection()}
            actions={directoryActions}
            onPressAction={({ nativeEvent }) => {
              const id = nativeEvent.event;
              if (!id) return;
              haptics.selection();
              if (id === BROWSE_DIRECTORY_ACTION) router.push("/browse");
              else if (id === QUICK_SESSION_ACTION) setSelectedCwd(undefined);
              else setSelectedCwd(id);
            }}
            style={{ alignSelf: "flex-start", maxWidth: "100%" }}
          >
            <View
              accessible
              accessibilityRole="button"
              accessibilityLabel={pick({
                zh: `项目：${quick ? "快速会话" : cwd ? baseName(cwd) : "未选择"}`,
                en: `Project: ${quick ? "Quick Session" : cwd ? baseName(cwd) : "None"}`,
                ja: `プロジェクト：${quick ? "クイックセッション" : cwd ? baseName(cwd) : "未選択"}`,
              })}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                minHeight: 32,
                paddingVertical: 4,
                paddingRight: 4,
                maxWidth: "100%",
              }}
            >
              <Icon
                sf={quick ? "bubble.left.and.bubble.right" : "folder"}
                md={quick ? "forum" : "folder"}
                size={14}
                color={colors.secondaryLabel}
              />
              <View style={{ flexDirection: "row", alignItems: "baseline", flexShrink: 1, minWidth: 0 }}>
                {showParentPath ? (
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="head"
                    style={[
                      type.footnote,
                      { fontFamily: mono, fontSize: 12.5, flexShrink: 1, color: colors.tertiaryLabel, fontWeight: "400" },
                    ]}
                  >
                    {pathParts.parent}
                  </Text>
                ) : null}
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={[
                    type.footnote,
                    !quick && cwd ? { fontFamily: mono, fontSize: 12.5 } : null,
                    { flexShrink: showParentPath ? 0 : 1, maxWidth: showParentPath ? 240 : undefined, color: colors.label, fontWeight: "500" },
                  ]}
                >
                  {pathParts.name}
                </Text>
              </View>
              <Icon sf="chevron.down" md="expand_more" size={10} color={colors.tertiaryLabel} weight="semibold" />
            </View>
          </AppMenu>
        </View>

        {git && !terminal ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {branch ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4, maxWidth: 140 }}>
                <Icon sf="arrow.triangle.branch" md="call_split" size={12} color={colors.tertiaryLabel} />
                <Text
                  numberOfLines={1}
                  style={[type.caption, { fontFamily: mono, color: colors.tertiaryLabel }]}
                >
                  {branchLabel(branch, 16)}
                </Text>
              </View>
            ) : null}

            <Pressable
              onPress={() => {
                haptics.selection();
                setWorktree((v) => !v);
              }}
              accessibilityRole="switch"
              accessibilityState={{ checked: worktree }}
              accessibilityLabel={pick({
                zh: "在新的 worktree 里开始",
                en: "Start in a new worktree",
                ja: "新しい worktree で開始",
              })}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                minHeight: 28,
                paddingHorizontal: 9,
                borderRadius: radius.chip,
                borderCurve: "continuous",
                backgroundColor: worktree ? colors.accentSoft : colors.fill,
                opacity: pressed ? 0.65 : 1,
              })}
            >
              <Icon
                sf="arrow.triangle.branch"
                md="call_split"
                size={12}
                color={worktree ? colors.accent : colors.secondaryLabel}
              />
              <Text
                style={[
                  type.caption,
                  {
                    color: worktree ? colors.accent : colors.secondaryLabel,
                    fontWeight: worktree ? "600" : "500",
                  },
                ]}
              >
                Worktree
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      {git && !terminal && worktree ? (
        <Text
          style={[
            type.caption,
            {
              color: git.dirty ? colors.waiting : colors.secondaryLabel,
              marginTop: -4,
            },
          ]}
        >
          {branch
            ? pick({
                zh: `将从 ${branchLabel(branch, 18)} 分出独立 worktree 目录${git.dirty ? "（不含未提交改动）" : ""}`,
                en: `New worktree from ${branchLabel(branch, 18)}${git.dirty ? " (without uncommitted changes)" : ""}`,
                ja: `${branchLabel(branch, 18)} から独立した worktree を作成${git.dirty ? "（未コミットの変更は含みません）" : ""}`,
              })
            : pick({
                zh: `将在独立分支目录开始${git.dirty ? "（不含未提交改动）" : ""}`,
                en: `Starts in an isolated branch directory${git.dirty ? " (without uncommitted changes)" : ""}`,
                ja: `独立ブランチで開始${git.dirty ? "（未コミットの変更は含みません）" : ""}`,
              })}
        </Text>
      ) : null}

      {/* Connected Recent Projects Shelf */}
      {recent.length > 0 ? (
        <View
          style={{
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: colors.separator,
            paddingTop: 10,
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={[type.caption, { color: colors.tertiaryLabel, fontWeight: "500" }]}>
              {pick({ zh: "最近项目", en: "Recent Projects", ja: "最近のプロジェクト" })}
            </Text>
            <Pressable
              onPress={() => {
                haptics.selection();
                router.push("/browse");
              }}
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: "浏览目录", en: "Browse folders", ja: "フォルダを参照" })}
              hitSlop={8}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <Icon sf="folder.badge.plus" md="create_new_folder" size={12} color={colors.secondaryLabel} />
              <Text style={[type.caption, { color: colors.secondaryLabel, fontWeight: "500" }]}>
                {pick({ zh: "浏览…", en: "Browse…", ja: "参照…" })}
              </Text>
            </Pressable>
          </View>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {recent.map((project) => {
              const active = project.cwd === cwd;
              return (
                <Pressable
                  key={project.cwd}
                  onPress={() => {
                    haptics.selection();
                    setSelectedCwd(project.cwd);
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={project.name}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    minHeight: 28,
                    maxWidth: "100%",
                    paddingHorizontal: 9,
                    paddingVertical: 4,
                    borderRadius: radius.chip,
                    borderCurve: "continuous",
                    backgroundColor: active ? colors.accentSoft : colors.fill,
                    opacity: pressed ? 0.65 : 1,
                  })}
                >
                  <Icon
                    sf="folder"
                    md="folder"
                    size={12}
                    color={active ? colors.accent : colors.tertiaryLabel}
                  />
                  <Text
                    numberOfLines={1}
                    style={[
                      type.caption,
                      {
                        flexShrink: 1,
                        color: active ? colors.accent : colors.secondaryLabel,
                        fontWeight: active ? "600" : "500",
                      },
                    ]}
                  >
                    {project.name}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
    </View>
  );

  const quietNotesSection = (
    <View style={{ gap: 6 }}>
      {terminal ? (
        <Text style={[type.caption, { color: colors.tertiaryLabel, textAlign: foldLayout.mode === "book" ? "left" : "center" }]}>
          {pick({
            zh: "在这台电脑上运行任何命令，断开后也会继续运行。",
            en: "Run any command on this computer. It keeps running after you disconnect.",
            ja: "このコンピュータで任意のコマンドを実行します。切断後も動き続けます。",
          })}
        </Text>
      ) : agents.length === 0 ? (
        <Text style={[type.caption, { color: colors.secondaryLabel, textAlign: "center" }]}>
          {online
            ? pick({
                zh: "这台电脑上还没有可用的 Agent",
                en: "No agents available on this computer yet",
                ja: "このコンピュータには使える Agent がまだありません",
              })
            : pick({
                zh: "连上电脑后才能新建会话",
                en: "Connect to the computer to start a session",
                ja: "コンピュータに接続するとセッションを作成できます",
              })}
        </Text>
      ) : selectedAgent ? (
        <Text style={[type.caption, { color: colors.tertiaryLabel, textAlign: foldLayout.mode === "book" ? "left" : "center" }]}>
          {pick({
            zh: `${tierCopy[selectedAgent.tier].label} · ${tierCopy[selectedAgent.tier].line}`,
            en: `${tierCopy[selectedAgent.tier].label} · ${tierCopy[selectedAgent.tier].line}`,
            ja: `${tierCopy[selectedAgent.tier].label} · ${tierCopy[selectedAgent.tier].line}`,
          })}
        </Text>
      ) : null}

      {!online && (terminal || agents.length > 0) ? (
        <Text style={[type.footnote, { color: colors.secondaryLabel, textAlign: "center" }]}>
          {pick({
            zh: "电脑现在连不上，连上后才能开始",
            en: "Can't reach the computer. You can start once it's connected.",
            ja: "コンピュータに接続できません。接続後に開始できます",
          })}
        </Text>
      ) : null}

      {missingAuth ? (
        <Text style={[type.footnote, { color: colors.secondaryLabel, textAlign: "center" }]}>
          {missingAuth.hint
            ? pick({
                zh: `${missingAuth.names} 还没登录：${missingAuth.hint}`,
                en: `${missingAuth.names} not signed in: ${missingAuth.hint}`,
                ja: `${missingAuth.names} は未ログイン：${missingAuth.hint}`,
              })
            : pick({
                zh: `${missingAuth.names} 还没登录，请先在电脑上登录`,
                en: `${missingAuth.names} not signed in. Sign in on the computer first.`,
                ja: `${missingAuth.names} は未ログインです。先にコンピュータでログインしてください`,
              })}
        </Text>
      ) : null}

      {unavailableModel ? (
        <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.secondaryLabel, textAlign: "center" }]}>
          {pick({
            zh: "此前选择的模型已不可用，将使用 Agent 的默认模型。",
            en: "Your previous model is no longer available; using the agent's default.",
            ja: "以前選んだモデルは利用できないため、デフォルトを使用します。",
          })}
        </Text>
      ) : null}

      {listing?.error ? (
        <Text selectable style={[type.footnote, { color: colors.danger, textAlign: "center" }]}>
          {pick({
            zh: `模型与设置加载失败：${listing.error}`,
            en: `Couldn't load models and settings: ${listing.error}`,
            ja: `モデルと設定を読み込めませんでした：${listing.error}`,
          })}
        </Text>
      ) : null}

      {busy ? (
        <Text accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.secondaryLabel, textAlign: "center" }]}>
          {terminal
            ? pick({ zh: "正在打开终端…", en: "Opening terminal…", ja: "ターミナルを開いています…" })
            : pick({ zh: "正在创建会话…", en: "Creating session…", ja: "セッションを作成中…" })}
        </Text>
      ) : null}

      {error ? (
        <Text selectable style={[type.footnote, { color: colors.danger, textAlign: "center" }]}>
          {error}
        </Text>
      ) : null}
    </View>
  );

  // ── iPhone Duo Tabletop Mode (horizontal hinge): hero & agent switcher cleanly above crease, composer below ──
  if (foldLayout.mode === "tabletop") {
    return (
      <View style={{ flex: 1 }}>
        <ScrollView
          contentInsetAdjustmentBehavior="never"
          style={{ height: foldLayout.topHeight }}
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: "center",
            paddingHorizontal: horizontalInset,
            paddingVertical: 12,
          }}
        >
          <View style={{ width: "100%", maxWidth: STAGE_MAX_WIDTH, alignSelf: "center", gap: 12 }}>
            {selectedAgent ? <AgentInteractions agent={selectedAgent.id} /> : null}
            {heroSection}
          </View>
        </ScrollView>
        <View style={{ height: foldLayout.hingeGap }} />
        <KeyboardAwareScrollView
          contentInsetAdjustmentBehavior="never"
          bottomOffset={24}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          style={{ flex: 1 }}
          contentContainerStyle={{
            paddingHorizontal: horizontalInset,
            paddingTop: 12,
            paddingBottom: Math.max(insets.bottom, 16) + 12,
          }}
        >
          <View style={{ width: "100%", maxWidth: STAGE_MAX_WIDTH, alignSelf: "center", gap: 14 }}>
            {composerCard}
            {workspaceTargetSection}
            {quietNotesSection}
          </View>
        </KeyboardAwareScrollView>
      </View>
    );
  }

  // ── iPhone Duo Book Mode (vertical hinge): identity & workspace left of crease, composer right of crease ──
  if (foldLayout.mode === "book") {
    return (
      <View style={{ flex: 1, flexDirection: "row" }}>
        <ScrollView
          contentInsetAdjustmentBehavior="never"
          style={{ width: foldLayout.leftWidth }}
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: "center",
            paddingHorizontal: 16,
            paddingTop: 12,
            paddingBottom: Math.max(insets.bottom, 20),
            gap: 20,
          }}
        >
          {selectedAgent ? <AgentInteractions agent={selectedAgent.id} /> : null}
          {heroSection}
          {workspaceTargetSection}
        </ScrollView>
        <View style={{ width: foldLayout.hingeGap }} />
        <KeyboardAwareScrollView
          contentInsetAdjustmentBehavior="never"
          bottomOffset={24}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          style={{ width: foldLayout.rightWidth }}
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: "center",
            paddingHorizontal: 16,
            paddingTop: 12,
            paddingBottom: Math.max(insets.bottom, 20),
            gap: 14,
          }}
        >
          {composerCard}
          {quietNotesSection}
        </KeyboardAwareScrollView>
      </View>
    );
  }

  // ── Standard Stage (iPhone, iPhone Duo closed/open, iPad portrait/landscape) ──
  return (
    <KeyboardAwareScrollView
      contentInsetAdjustmentBehavior="never"
      bottomOffset={24}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      style={{ flex: 1 }}
      contentContainerStyle={{
        flexGrow: 1,
        justifyContent: centerStage ? "center" : "flex-start",
        paddingHorizontal: horizontalInset,
        paddingTop: compactVertical ? 8 : 16,
        paddingBottom: Math.max(insets.bottom + 24, centerStage ? 72 : 32),
      }}
    >
      <View
        style={{
          width: "100%",
          maxWidth: STAGE_MAX_WIDTH,
          alignSelf: "center",
          gap: compactVertical ? 14 : 18,
        }}
      >
        {selectedAgent ? <AgentInteractions agent={selectedAgent.id} /> : null}
        {heroSection}
        {composerCard}
        {workspaceTargetSection}
        {quietNotesSection}
      </View>
    </KeyboardAwareScrollView>
  );
}
