import { useEffect, useRef, useState } from "react";
import {
  formatModelListItem,
  formatOptionValueName as formatCoreOptionValueName,
  type ClientStore,
  type Locale,
} from "@linkshell/client-core";
import type { MethodResult, SessionConfigOption } from "@linkshell/wire";
import { getDesktopLocale } from "./i18n";

type AgentModelItem = MethodResult<"agents.models">["models"][number];

export function formatOptionValueName(
  name: string,
  locale: Locale = getDesktopLocale(),
): string {
  return formatCoreOptionValueName(name, locale);
}

export function modelName(
  model: AgentModelItem,
  locale: Locale = getDesktopLocale(),
): string {
  return formatModelListItem(model, locale);
}

/**
 * Fetches dynamic models and configuration options for `agent` in `cwd`.
 * Keyed by `(store, agent, cwd, model, revision)` so stale directory defaults never leak across projects.
 */
export function useAgentModels(
  store: ClientStore | undefined,
  agent: string,
  cwd: string,
  ready: boolean,
  model?: string,
  revision = 0,
  forceRefreshRevision = 0,
): (MethodResult<"agents.models"> & { error?: string; refreshing?: boolean }) | undefined {
  const scope = JSON.stringify([agent, cwd.trim()]);
  const key = JSON.stringify([agent, cwd.trim(), model, revision, forceRefreshRevision]);
  const lastForceRef = useRef(forceRefreshRevision);
  const [listed, setListed] = useState<
    ({ key: string; scope: string; store: ClientStore; error?: string } & MethodResult<"agents.models">) | undefined
  >();
  const [refreshingState, setRefreshingState] = useState<{ scope: string; store: ClientStore } | undefined>();

  useEffect(() => {
    if (!store || !ready || !agent) {
      setRefreshingState(undefined);
      return;
    }
    let alive = true;
    const forceRefresh = forceRefreshRevision > lastForceRef.current;
    lastForceRef.current = forceRefreshRevision;
    if (forceRefresh) {
      setRefreshingState({ scope, store });
    }
    const state = store.getState();
    const request = forceRefresh
      ? state.agentModels(agent, cwd.trim() || undefined, model, true)
      : state.agentModels(agent, cwd.trim() || undefined, model);
    void request
      .then(
        (result) => {
          if (!alive) return;
          if (forceRefresh) setRefreshingState(undefined);
          setListed({
            key,
            scope,
            store,
            ...result,
            models: Array.isArray(result?.models) ? result.models : [],
          });
        },
        (error: unknown) => {
          if (!alive) return;
          if (forceRefresh) setRefreshingState(undefined);
          setListed({
            key,
            scope,
            store,
            models: [],
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
    return () => {
      alive = false;
    };
  }, [store, agent, cwd, ready, model, key, scope, forceRefreshRevision]);

  // Picking a model asks again (its defaults can differ), but the menu keeps showing the last list
  // for this agent and directory meanwhile instead of collapsing into a loading chip.
  if (!store || !ready || listed?.scope !== scope || listed.store !== store) return undefined;
  const refreshing = refreshingState?.scope === scope && refreshingState.store === store;
  return refreshing ? { ...listed, refreshing: true } : listed;
}

export function creationOptions(
  config: SessionConfigOption[] | undefined,
  picked: Record<string, string>,
): SessionConfigOption[] {
  return (config ?? [])
    .filter((option) => (option.category === "mode" || option.category === "effort") && option.values.length > 0)
    .map((option) => ({
      ...option,
      current: option.values.some((value) => value.value === picked[option.id])
        ? picked[option.id]!
        : option.current,
    }));
}

export function configToCreate(
  config: SessionConfigOption[] | undefined,
  picked: Record<string, string>,
): Record<string, string> | undefined {
  const entries = (config ?? [])
    .filter(
      (option) =>
        picked[option.id] !== undefined && option.values.some((value) => value.value === picked[option.id]),
    )
    .map((option) => [option.id, picked[option.id]!] as const);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function modelToCreate(
  listed: MethodResult<"agents.models"> | undefined,
  picked: string | undefined,
): string | undefined {
  if (!listed || !picked || !Array.isArray(listed.models)) return undefined;
  return listed.models.some((entry) => entry.value === picked) ? picked : undefined;
}
