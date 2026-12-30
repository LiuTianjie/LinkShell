import type { MethodResult } from "@linkshell/wire";

interface AgentSessionPreferences {
  model?: string;
  config?: Record<string, string>;
  /** Host `agents.models.configEpoch` when this preference was saved; mismatch invalidates stale choices. */
  configEpoch?: string;
}

interface SessionPreferences {
  agent?: string;
  agents: Record<string, AgentSessionPreferences>;
}

/** Choices belong to a computer and agent; model ids and permission modes differ between hosts. */
export function createSessionPreferences(storage: { getItem(key: string): string | null; setItem(key: string, value: string): void }) {
  const key = (machineId: string) => `linkshell.new-session.v1:${machineId}`;
  const read = (machineId: string | undefined): SessionPreferences => {
    if (!machineId) return { agents: {} };
    try {
      const raw: unknown = JSON.parse(storage.getItem(key(machineId)) ?? "null");
      if (!raw || typeof raw !== "object") return { agents: {} };
      const saved = raw as Record<string, unknown>;
      const agents: Record<string, AgentSessionPreferences> = {};
      if (saved.agents && typeof saved.agents === "object") {
        for (const [id, value] of Object.entries(saved.agents)) {
          if (!value || typeof value !== "object") continue;
          const item = value as Record<string, unknown>;
          const config = item.config && typeof item.config === "object"
            ? Object.fromEntries(Object.entries(item.config).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
            : undefined;
          Object.defineProperty(agents, id, {
            enumerable: true,
            configurable: true,
            writable: true,
            value: {
              model: typeof item.model === "string" ? item.model : undefined,
              config,
              ...(typeof item.configEpoch === "string" ? { configEpoch: item.configEpoch } : {}),
            },
          });
        }
      }
      return { agent: typeof saved.agent === "string" ? saved.agent : undefined, agents };
    } catch {
      return { agents: {} };
    }
  };
  const remember = (machineId: string | undefined, agent: string, values: AgentSessionPreferences = {}) => {
    if (!machineId || !agent) return;
    const saved = read(machineId);
    const previous = saved.agents[agent];
    const epochChanged = Boolean(
      values.configEpoch && previous?.configEpoch && values.configEpoch !== previous.configEpoch,
    );
    const base = epochChanged ? undefined : previous;
    const mergedConfig = { ...base?.config, ...values.config };
    const nextConfigEpoch = values.configEpoch ?? base?.configEpoch;
    try {
      storage.setItem(key(machineId), JSON.stringify({
        agent,
        agents: {
          ...saved.agents,
          [agent]: {
            ...base,
            ...values,
            config: mergedConfig,
            ...(nextConfigEpoch ? { configEpoch: nextConfigEpoch } : {}),
          },
        },
      }));
    } catch {
      // A storage failure must not prevent starting or configuring a session.
    }
  };
  return { read, remember };
}

export type SessionPreferencesStore = ReturnType<typeof createSessionPreferences>;

/** Shortcut callers share the same capability checks as the new-session form. Explicit input wins. */
export async function resolveSessionPreferences(
  input: AgentSessionPreferences,
  saved: AgentSessionPreferences | undefined,
  list: (model?: string) => Promise<MethodResult<"agents.models">>,
): Promise<AgentSessionPreferences> {
  const rememberedModel = input.model === undefined ? saved?.model : undefined;
  const rememberedConfig = Object.entries(saved?.config ?? {}).filter(([id]) => input.config?.[id] === undefined);
  if (!rememberedModel && !rememberedConfig.length) return input;
  let available: MethodResult<"agents.models">;
  try {
    available = await list(input.model ?? rememberedModel);
  } catch {
    // Restoring a convenience must not block creation or apply choices we could not validate.
    return input;
  }
  const staleProvider = Boolean(
    saved?.configEpoch && available.configEpoch && saved.configEpoch !== available.configEpoch,
  );
  const model =
    input.model ??
    (!staleProvider && available.models.some((entry) => entry.value === rememberedModel)
      ? rememberedModel
      : undefined);
  const config = {
    ...(staleProvider
      ? {}
      : Object.fromEntries(
          rememberedConfig.filter(([id, value]) =>
            available.config?.some(
              (option) =>
                option.id === id &&
                (option.category === "mode" || option.category === "effort") &&
                option.values.some((entry) => entry.value === value),
            ),
          ),
        )),
    ...input.config,
  };
  return {
    model,
    config: Object.keys(config).length ? config : input.config,
    ...(available.configEpoch ? { configEpoch: available.configEpoch } : {}),
  };
}
