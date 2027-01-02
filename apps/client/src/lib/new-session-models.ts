import {
  formatCachedSnapshotAge,
  formatQuotaRemaining,
  formatQuotaResetCountdown,
  groupModelPickerEntries,
  type Locale,
} from "@linkshell/client-core";
import { displayModelName, type AgentInfo, type MethodResult, type SessionConfigOption } from "@linkshell/wire";
import type { MenuAction } from "@react-native-menu/menu";
import type { DivisionRegion } from "../../modules/link-layout";

export interface ListedAgentModels {
  scope: string;
  requestKey: string;
  computerKey: string;
  models: MethodResult<"agents.models">;
  error?: string;
}

export interface PickedAgentModel {
  computerKey: string;
  agent: string;
  model: string;
}

export interface PickedAgentConfig {
  computerKey: string;
  key: string;
  values: Record<string, string>;
}

export interface RememberedAgentPreferences {
  model?: string;
  config?: Record<string, string>;
  configEpoch?: string;
}

export function modelScopeKey(computerKey: string, agentKey: string | undefined, cwd: string): string {
  return JSON.stringify([computerKey, agentKey ?? "", cwd.trim()]);
}

export function modelRequestKey(
  computerKey: string,
  agentKey: string | undefined,
  cwd: string,
  queryModel: string | undefined,
  revision: number,
  forceRefreshRevision = 0,
): string {
  return JSON.stringify([computerKey, agentKey ?? "", cwd.trim(), queryModel ?? "", revision, forceRefreshRevision]);
}

export function formatRawModelLabel(entry: MethodResult<"agents.models">["models"][number]): string {
  return entry.group ? `${entry.group} · ${displayModelName(entry.name)}` : displayModelName(entry.name);
}

/**
 * Resolves the active model list, chosen model, and pre-session config options for a new session.
 *
 * Key invariant: once models have loaded for `(computerKey, agentKey, cwd)`, keep returning that
 * listing while a follow-up query for a newly selected model or manual refresh is in flight.
 * Clearing `models` on `requestKey` changes would unmount the native `MenuView` while open and
 * drop `onPressAction` callbacks on iOS.
 */
export function resolveNewSessionModelState(params: {
  online: boolean;
  computerKey: string;
  agentKey: string | undefined;
  cwd: string;
  listed: ListedAgentModels | undefined;
  pickedModel: PickedAgentModel | undefined;
  pickedConfig: PickedAgentConfig | undefined;
  rememberedAgent: RememberedAgentPreferences | undefined;
}) {
  const { online, computerKey, agentKey, cwd, listed, pickedModel, pickedConfig, rememberedAgent } = params;
  const scope = modelScopeKey(computerKey, agentKey, cwd);
  const configKey = JSON.stringify([agentKey ?? "", cwd.trim()]);

  const listing =
    online && agentKey && listed && listed.scope === scope && listed.computerKey === computerKey
      ? listed
      : undefined;
  const models = listing?.models;

  const staleRememberedProvider = Boolean(
    rememberedAgent?.configEpoch && models?.configEpoch && rememberedAgent.configEpoch !== models.configEpoch,
  );

  const selectedModel =
    pickedModel && pickedModel.computerKey === computerKey && pickedModel.agent === agentKey
      ? pickedModel.model
      : staleRememberedProvider
        ? undefined
        : rememberedAgent?.model;

  const validSelectedModel =
    selectedModel && models?.models.some((entry) => entry.value === selectedModel) ? selectedModel : undefined;
  const effectiveModel = validSelectedModel ?? models?.current;
  const shownModel = models?.models.find((entry) => entry.value === effectiveModel);

  const mergedConfig: Record<string, string> = {
    ...(staleRememberedProvider ? undefined : rememberedAgent?.config),
    ...(pickedConfig && pickedConfig.computerKey === computerKey && pickedConfig.key === configKey
      ? pickedConfig.values
      : {}),
  };

  const configOptions: SessionConfigOption[] = (models?.config ?? [])
    .filter((option) => (option.category === "mode" || option.category === "effort") && option.values.length > 0)
    .map((option) => ({
      ...option,
      current: option.values.some((value) => value.value === mergedConfig[option.id])
        ? mergedConfig[option.id]!
        : option.current,
    }));

  const configPayloadEntries = (models?.config ?? [])
    .filter(
      (option) =>
        mergedConfig[option.id] !== undefined &&
        option.values.some((value) => value.value === mergedConfig[option.id]),
    )
    .map((option) => [option.id, mergedConfig[option.id]!] as const);

  const unavailableModel = Boolean(
    selectedModel && models && !listing?.error && !models.models.some((entry) => entry.value === selectedModel),
  );

  return {
    scope,
    configKey,
    listing,
    models,
    selectedModel,
    /** Explicit model value to pass to `sessions.create` (undefined when using agent default). */
    modelToCreate: validSelectedModel,
    effectiveModel,
    shownModel,
    mergedConfig,
    configOptions,
    configToCreate: configPayloadEntries.length > 0 ? Object.fromEntries(configPayloadEntries) : undefined,
    unavailableModel,
  };
}

export interface BuiltModelMenu {
  actions: MenuAction[];
  handlers: Map<string, () => void>;
}

/**
 * Builds native `AppMenu` actions and an exact action-ID dispatch map for the new-session model picker.
 * Using explicit synthetic IDs + a handler map avoids collisions with arbitrary model identifiers.
 */
export function buildNewSessionModelMenu(params: {
  models: MethodResult<"agents.models">;
  currentModel: string | undefined;
  agentKey: string | undefined;
  locale: Locale;
  busy: boolean;
  onSelectModel: (modelValue: string) => void;
  onRefresh?: () => void;
  effortOption?: {
    option: SessionConfigOption;
    title: string;
    currentLabel: string;
    valueLabelOf: (value: string) => string;
    valueHintOf: (value: string) => string | undefined;
    onSelect: (value: string) => void;
  };
  labels: {
    defaultTag: string;
    viewUsage: string;
    refreshModels: string;
  };
}): BuiltModelMenu {
  const { models, currentModel, agentKey, locale, busy, onSelectModel, onRefresh, effortOption, labels } = params;
  const handlers = new Map<string, () => void>();

  const families = groupModelPickerEntries(
    models.models.map((entry) => ({
      value: entry.value,
      label: formatRawModelLabel(entry),
      description: entry.description,
      badge: entry.badge,
      group: entry.group,
      isDefault: entry.value === models.current,
    })),
    currentModel ?? "",
    locale,
    agentKey,
  );

  const actions: MenuAction[] = families.map((family, familyIdx): MenuAction => {
    if (!family.hasSubmenu) {
      const single = family.activeVariant;
      const actionId = `model:${familyIdx}`;
      handlers.set(actionId, () => onSelectModel(single.value));
      return {
        id: actionId,
        title: family.inlineVariantLabel ? `${family.familyName} ${family.inlineVariantLabel}` : family.familyName,
        subtitle: [single.isDefault ? labels.defaultTag : undefined, family.badge, family.info].filter(Boolean).join(" · ") || undefined,
        state: single.isCurrent ? ("on" as const) : ("off" as const),
        attributes: { disabled: busy },
      };
    }

    return {
      id: `family:${familyIdx}`,
      title: family.familyName,
      subtitle: [family.inlineVariantLabel, family.badge].filter(Boolean).join(" · ") || undefined,
      state: family.isCurrent ? ("on" as const) : ("off" as const),
      subactions: family.variants.map((variant, variantIdx) => {
        const actionId = `model:${familyIdx}:${variantIdx}`;
        handlers.set(actionId, () => onSelectModel(variant.value));
        return {
          id: actionId,
          title: variant.variantLabel,
          subtitle: [variant.isDefault ? labels.defaultTag : undefined, variant.badge].filter(Boolean).join(" · ") || undefined,
          state: variant.isCurrent ? ("on" as const) : ("off" as const),
          attributes: { disabled: busy },
        };
      }),
    };
  });

  if (effortOption && effortOption.option.values.length > 1) {
    actions.push({
      id: `effort:${effortOption.option.id}`,
      title: effortOption.title,
      subtitle: effortOption.currentLabel,
      image: "gauge.medium",
      subactions: effortOption.option.values.map((entry, idx) => {
        const actionId = `effort:${effortOption.option.id}:${idx}`;
        handlers.set(actionId, () => effortOption.onSelect(entry.value));
        return {
          id: actionId,
          title: effortOption.valueLabelOf(entry.value),
          subtitle: effortOption.valueHintOf(entry.value) ?? entry.description,
          state: entry.value === effortOption.option.current ? ("on" as const) : ("off" as const),
          attributes: { disabled: busy },
        };
      }),
    });
  }

  if (models.quotas && models.quotas.length > 0) {
    const cachedAge = models.cached ? formatCachedSnapshotAge(models.cachedAt, locale) : undefined;
    const cachedLabel = models.cached
      ? locale === "zh"
        ? cachedAge
          ? `缓存 · ${cachedAge}`
          : "缓存"
        : locale === "ja"
          ? cachedAge
            ? `キャッシュ · ${cachedAge}`
            : "キャッシュ"
          : cachedAge
            ? `Cached · ${cachedAge}`
            : "Cached"
      : undefined;
    actions.push({
      id: "__quotas__",
      title: labels.viewUsage,
      ...(cachedLabel ? { subtitle: cachedLabel } : {}),
      image: "gauge.medium",
      subactions: models.quotas.flatMap((group, gIdx) =>
        group.windows.map((win, wIdx) => ({
          id: `__quota__:${gIdx}:${wIdx}`,
          title: `${group.label} · ${win.label}`,
          subtitle: [formatQuotaRemaining(win.remainingFraction, locale), formatQuotaResetCountdown(win.resetAt, locale)].filter(Boolean).join(" · "),
          attributes: { disabled: true },
        })),
      ),
    });
  }

  if (onRefresh) {
    const refreshId = "__refresh_models__";
    handlers.set(refreshId, onRefresh);
    const refreshSubtitle =
      models.cached && models.canLaunch
        ? locale === "zh"
          ? "启动桌面端并拉取最新数据"
          : locale === "ja"
            ? "デスクトップを起動して再取得"
            : "Launch desktop app & refresh"
        : models.cached
          ? locale === "zh"
            ? "当前为缓存数据"
            : locale === "ja"
              ? "キャッシュを表示中"
              : "Showing cached data"
          : undefined;
    actions.push({
      id: refreshId,
      title: labels.refreshModels,
      ...(refreshSubtitle ? { subtitle: refreshSubtitle } : {}),
      image: "arrow.clockwise",
      attributes: { disabled: busy },
    });
  }

  return { actions, handlers };
}

export interface BuiltAgentMenu {
  actions: MenuAction[];
  handlers: Map<string, () => void>;
}

export type AgentMenuItem = Pick<AgentInfo, "id" | "label" | "tier" | "installed" | "version" | "auth">;

/**
 * Builds the native dropdown menu actions for choosing an agent (or plain terminal),
 * scaling cleanly to any number of installed agents while keeping signed-out agents visible.
 */
export function buildNewSessionAgentMenu(params: {
  agents: readonly AgentMenuItem[];
  selectedAgentId: string | undefined;
  terminalSelected: boolean;
  busy: boolean;
  labelOf: (agent: AgentMenuItem) => string;
  tierLabelOf: (agent: AgentMenuItem) => string;
  onSelectAgent: (agentId: string) => void;
  onSelectTerminal: () => void;
  labels: {
    terminalTitle: string;
    terminalSubtitle: string;
    signedOut: string;
    unavailableGroup: (count: number) => string;
  };
}): BuiltAgentMenu {
  const {
    agents,
    selectedAgentId,
    terminalSelected,
    busy,
    labelOf,
    tierLabelOf,
    onSelectAgent,
    onSelectTerminal,
    labels,
  } = params;
  const handlers = new Map<string, () => void>();
  const readyAgents = agents.filter((agent) => agent.installed && agent.auth?.state !== "missing" && agent.tier !== "terminal");
  const signedOutAgents = agents.filter((agent) => agent.installed && agent.auth?.state === "missing" && agent.tier !== "terminal");

  const actions: MenuAction[] = readyAgents.map((agent, index) => {
    const actionId = `agent:${index}`;
    handlers.set(actionId, () => onSelectAgent(agent.id));
    const meta = [agent.version ? `v${agent.version.replace(/^v/i, "")}` : undefined, tierLabelOf(agent)]
      .filter(Boolean)
      .join(" · ");
    return {
      id: actionId,
      title: labelOf(agent),
      subtitle: meta || undefined,
      state: !terminalSelected && agent.id === selectedAgentId ? ("on" as const) : ("off" as const),
      attributes: { disabled: busy },
    };
  });

  const terminalId = "agent:__terminal__";
  handlers.set(terminalId, onSelectTerminal);
  actions.push({
    id: terminalId,
    title: labels.terminalTitle,
    subtitle: labels.terminalSubtitle,
    image: "terminal",
    state: terminalSelected ? ("on" as const) : ("off" as const),
    attributes: { disabled: busy },
  });

  if (signedOutAgents.length > 0) {
    const unavailableItems: MenuAction[] = signedOutAgents.map((agent, index) => ({
      id: `agent:unavailable:${index}`,
      title: labelOf(agent),
      subtitle: agent.auth?.hint ? `${labels.signedOut} · ${agent.auth.hint}` : labels.signedOut,
      attributes: { disabled: true },
    }));
    if (signedOutAgents.length === 1) {
      actions.push(unavailableItems[0]!);
    } else {
      actions.push({
        id: "agent:unavailable_group",
        title: labels.unavailableGroup(signedOutAgents.length),
        subactions: unavailableItems,
      });
    }
  }

  return { actions, handlers };
}

/** Splits a shortened display path into a muted parent prefix and crisp leaf directory name. */
export function splitDisplayPath(displayPath: string): { parent: string; name: string } {
  const trimmed = displayPath.replace(/[\\/]+$/, "");
  if (!trimmed) return { parent: "", name: displayPath };
  const lastSep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (lastSep < 0 || lastSep === trimmed.length - 1) {
    return { parent: "", name: trimmed };
  }
  return {
    parent: trimmed.slice(0, lastSep + 1),
    name: trimmed.slice(lastSep + 1),
  };
}

export type NewSessionFoldLayout =
  | { mode: "stage" }
  | { mode: "tabletop"; topHeight: number; hingeGap: number; bottomHeight: number }
  | { mode: "book"; leftWidth: number; hingeGap: number; rightWidth: number };

/**
 * Determines how NewSessionScreen adapts to an active physical fold (iPhone Duo / foldables)
 * so controls and the composer never straddle a hinge.
 */
export function newSessionFoldLayout(
  width: number,
  height: number,
  divisions: readonly DivisionRegion[] = [],
  fontScale = 1,
): NewSessionFoldLayout {
  const fold = divisions.find((region) => region.active);
  if (!fold || width <= 0 || height <= 0) return { mode: "stage" };

  const vertical = fold.height > fold.width;
  if (vertical) {
    const leftWidth = Math.max(0, Math.round(fold.x));
    const hingeGap = Math.max(0, Math.round(fold.width));
    const rightWidth = Math.max(0, Math.round(width - fold.x - fold.width));
    const minPane = Math.max(260, Math.round(230 * fontScale));
    if (leftWidth >= minPane && rightWidth >= minPane) {
      return { mode: "book", leftWidth, hingeGap, rightWidth };
    }
    return { mode: "stage" };
  }

  const topHeight = Math.max(0, Math.round(fold.y));
  const hingeGap = Math.max(0, Math.round(fold.height));
  const bottomHeight = Math.max(0, Math.round(height - fold.y - fold.height));
  if (topHeight >= 150 && bottomHeight >= 200) {
    return { mode: "tabletop", topHeight, hingeGap, bottomHeight };
  }
  return { mode: "stage" };
}
