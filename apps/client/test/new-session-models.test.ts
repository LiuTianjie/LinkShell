import { describe, expect, it, vi } from "vitest";
import type { MethodResult } from "@linkshell/wire";
import {
  buildNewSessionAgentMenu,
  buildNewSessionModelMenu,
  modelRequestKey,
  modelScopeKey,
  newSessionFoldLayout,
  resolveNewSessionModelState,
  splitDisplayPath,
  type ListedAgentModels,
} from "../src/lib/new-session-models";
import { normalizeToolOutput } from "../src/lib/tool-output";

const SAMPLE_MODELS: MethodResult<"agents.models"> = {
  current: "model_neon_xhigh",
  configEpoch: "epoch-1",
  models: [
    { value: "model_neon_low", name: "Gemini Neon (Low)" },
    { value: "model_neon_high", name: "Gemini Neon (High)" },
    { value: "model_neon_xhigh", name: "Gemini Neon (XHigh)" },
    { value: "model_claude_opus", name: "Claude Opus 4.6", badge: "New" },
  ],
  config: [
    {
      id: "mode",
      name: "Permission mode",
      category: "mode",
      current: "turbo",
      values: [
        { value: "standard", name: "Standard" },
        { value: "turbo", name: "Turbo" },
      ],
    },
  ],
};

describe("new session model selection state", () => {
  it("retains loaded models when switching model or refreshing in the same scope", () => {
    const scope = modelScopeKey("mac-1", "antigravity", "/repo/app");
    const listed: ListedAgentModels = {
      scope,
      requestKey: modelRequestKey("mac-1", "antigravity", "/repo/app", undefined, 0),
      computerKey: "mac-1",
      models: SAMPLE_MODELS,
    };

    const nextState = resolveNewSessionModelState({
      online: true,
      computerKey: "mac-1",
      agentKey: "antigravity",
      cwd: "/repo/app",
      listed,
      pickedModel: { computerKey: "mac-1", agent: "antigravity", model: "model_claude_opus" },
      pickedConfig: undefined,
      rememberedAgent: undefined,
    });

    // Listing stays populated (menu does not unmount) and immediately reflects the picked model.
    expect(nextState.models).toBe(SAMPLE_MODELS);
    expect(nextState.effectiveModel).toBe("model_claude_opus");
    expect(nextState.modelToCreate).toBe("model_claude_opus");
    expect(nextState.shownModel?.name).toBe("Claude Opus 4.6");
  });

  it("resets listing when switching computer, agent, or folder", () => {
    const listed: ListedAgentModels = {
      scope: modelScopeKey("mac-1", "antigravity", "/repo/a"),
      requestKey: modelRequestKey("mac-1", "antigravity", "/repo/a", undefined, 0),
      computerKey: "mac-1",
      models: SAMPLE_MODELS,
    };

    const differentFolder = resolveNewSessionModelState({
      online: true,
      computerKey: "mac-1",
      agentKey: "antigravity",
      cwd: "/repo/b",
      listed,
      pickedModel: undefined,
      pickedConfig: undefined,
      rememberedAgent: undefined,
    });
    expect(differentFolder.models).toBeUndefined();

    const differentComputer = resolveNewSessionModelState({
      online: true,
      computerKey: "mac-2",
      agentKey: "antigravity",
      cwd: "/repo/a",
      listed,
      pickedModel: undefined,
      pickedConfig: undefined,
      rememberedAgent: undefined,
    });
    expect(differentComputer.models).toBeUndefined();
  });

  it("builds grouped model menu actions and dispatches exact model values", () => {
    const onSelectModel = vi.fn();
    const onRefresh = vi.fn();
    const built = buildNewSessionModelMenu({
      models: SAMPLE_MODELS,
      currentModel: "model_neon_xhigh",
      agentKey: "antigravity",
      locale: "zh",
      busy: false,
      onSelectModel,
      onRefresh,
      labels: { defaultTag: "默认", viewUsage: "查看用量", refreshModels: "刷新模型列表" },
    });

    const neonFamily = built.actions.find((action) => action.title === "Gemini Neon");
    expect(neonFamily?.subactions?.length).toBe(3);
    const highVariant = neonFamily?.subactions?.find((sub) => sub.title === "高");
    expect(highVariant?.id).toBeTruthy();

    built.handlers.get(highVariant!.id!)?.();
    expect(onSelectModel).toHaveBeenCalledWith("model_neon_high");

    const claudeAction = built.actions.find((action) => action.title === "Claude Opus 4.6");
    expect(claudeAction?.id).toBeTruthy();
    built.handlers.get(claudeAction!.id!)?.();
    expect(onSelectModel).toHaveBeenCalledWith("model_claude_opus");

    const refreshAction = built.actions.find((action) => action.id === "__refresh_models__");
    expect(refreshAction).toBeTruthy();
    built.handlers.get(refreshAction!.id!)?.();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("drops stale remembered model when configEpoch changes", () => {
    const scope = modelScopeKey("mac-1", "antigravity", "/repo/app");
    const state = resolveNewSessionModelState({
      online: true,
      computerKey: "mac-1",
      agentKey: "antigravity",
      cwd: "/repo/app",
      listed: {
        scope,
        requestKey: modelRequestKey("mac-1", "antigravity", "/repo/app", undefined, 0),
        computerKey: "mac-1",
        models: SAMPLE_MODELS,
      },
      pickedModel: undefined,
      pickedConfig: undefined,
      rememberedAgent: { model: "old_model", configEpoch: "epoch-0" },
    });

    expect(state.selectedModel).toBeUndefined();
    expect(state.effectiveModel).toBe("model_neon_xhigh");
    expect(state.unavailableModel).toBe(false);
  });
});

describe("new session display path and fold layout", () => {
  it("splits shortened display paths into parent prefix and leaf folder name", () => {
    expect(splitDisplayPath("~/Development/claude-remote")).toEqual({
      parent: "~/Development/",
      name: "claude-remote",
    });
    expect(splitDisplayPath("~")).toEqual({ parent: "", name: "~" });
  });

  it("splits cleanly around vertical (book) and horizontal (tabletop) folds on iPhone Duo", () => {
    expect(
      newSessionFoldLayout(840, 680, [{ x: 408, y: 0, width: 24, height: 680, active: true }]),
    ).toEqual({
      mode: "book",
      leftWidth: 408,
      hingeGap: 24,
      rightWidth: 408,
    });

    expect(
      newSessionFoldLayout(680, 840, [{ x: 0, y: 408, width: 680, height: 24, active: true }]),
    ).toEqual({
      mode: "tabletop",
      topHeight: 408,
      hingeGap: 24,
      bottomHeight: 408,
    });

    expect(newSessionFoldLayout(393, 852, [])).toEqual({ mode: "stage" });
  });

  it("normalizes carriage returns and ANSI escape sequences in command output", () => {
    expect(normalizeToolOutput("line1\r\n\u001b[32mgreen\u001b[0m\rprogress\u0007\n\tindented")).toBe(
      "line1\ngreen\nprogress\n\tindented",
    );
  });

  it("builds scalable agent dropdown menu with usable agents, terminal, and signed-out submenu", () => {
    const onSelectAgent = vi.fn();
    const onSelectTerminal = vi.fn();
    const built = buildNewSessionAgentMenu({
      agents: [
        { id: "codex", label: "Codex", installed: true, tier: "multi_client", version: "0.180.0" },
        { id: "claude", label: "Claude", installed: true, tier: "handoff" },
        { id: "antigravity", label: "Antigravity", installed: true, tier: "remote" },
        { id: "cursor", label: "Cursor", installed: true, tier: "remote", auth: { state: "missing", hint: "Run login" } },
        { id: "copilot", label: "Copilot", installed: true, tier: "remote", auth: { state: "missing" } },
      ],
      selectedAgentId: "antigravity",
      terminalSelected: false,
      busy: false,
      labelOf: (a) => a.label,
      tierLabelOf: (a) => a.tier,
      onSelectAgent,
      onSelectTerminal,
      labels: {
        terminalTitle: "终端",
        terminalSubtitle: "交互式命令行",
        signedOut: "未登录",
        unavailableGroup: (n) => `未登录（${n} 个）`,
      },
    });

    const codexAction = built.actions.find((a) => a.title === "Codex");
    expect(codexAction?.subtitle).toBe("v0.180.0 · multi_client");
    expect(codexAction?.state).toBe("off");
    built.handlers.get(codexAction!.id!)?.();
    expect(onSelectAgent).toHaveBeenCalledWith("codex");

    const agAction = built.actions.find((a) => a.title === "Antigravity");
    expect(agAction?.state).toBe("on");

    const termAction = built.actions.find((a) => a.title === "终端");
    expect(termAction?.id).toBe("agent:__terminal__");
    built.handlers.get(termAction!.id!)?.();
    expect(onSelectTerminal).toHaveBeenCalledTimes(1);

    const unavailableGroup = built.actions.find((a) => a.id === "agent:unavailable_group");
    expect(unavailableGroup?.subactions?.length).toBe(2);
    expect(unavailableGroup?.subactions?.[0]?.attributes?.disabled).toBe(true);
  });

  it("embeds effort submenu into the model menu when paired", () => {
    const onSelectModel = vi.fn();
    const onSelectEffort = vi.fn();
    const built = buildNewSessionModelMenu({
      models: {
        models: [
          { value: "gpt-6.2-astra", name: "GPT-6.2 Astra" },
          { value: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
        ],
        current: "gpt-6.2-astra",
      },
      currentModel: "gpt-6.2-astra",
      agentKey: "codex",
      locale: "en",
      busy: false,
      onSelectModel,
      effortOption: {
        option: {
          id: "effort",
          name: "Effort",
          category: "effort",
          current: "high",
          values: [
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
        title: "Effort",
        currentLabel: "High",
        valueLabelOf: (v) => (v === "high" ? "High" : "Medium"),
        valueHintOf: () => undefined,
        onSelect: onSelectEffort,
      },
      labels: { defaultTag: "Default", viewUsage: "View usage", refreshModels: "Refresh models" },
    });

    const effortAction = built.actions.find((a) => a.id === "effort:effort");
    expect(effortAction?.subtitle).toBe("High");
    expect(effortAction?.subactions?.length).toBe(2);
    const mediumId = effortAction?.subactions?.[0]?.id;
    built.handlers.get(mediumId!)?.();
    expect(onSelectEffort).toHaveBeenCalledWith("medium");
  });
});
