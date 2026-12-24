import { describe, expect, it } from "vitest";
import type { SessionConfigOption } from "@linkshell/wire";
import {
  formatComposerConfigSummary,
  formatConfigOptionDescription,
  formatConfigOptionLabel,
  formatConfigValueHint,
  formatConfigValueLabel,
  formatModelChipLabel,
  formatModelListItem,
  formatOptionValueName,
  isRiskyConfigValue,
  isToggleConfigOption,
} from "../src/index.js";

const claudeMode: SessionConfigOption = {
  id: "mode",
  name: "Mode",
  category: "mode",
  current: "auto",
  values: [
    { value: "default", name: "Default" },
    { value: "acceptEdits", name: "Accept Edits" },
    { value: "auto", name: "Auto" },
    { value: "bypassPermissions", name: "Bypass" },
  ],
};

const codexPermissions: SessionConfigOption = {
  id: "permissions",
  name: "Permissions",
  category: "mode",
  current: "auto",
  values: [
    { value: "read-only", name: "Read Only" },
    { value: "auto", name: "Auto" },
    { value: "full-access", name: "Full Access" },
  ],
};

const effortOption: SessionConfigOption = {
  id: "effort",
  name: "Effort",
  category: "effort",
  current: "xhigh",
  values: [
    { value: "minimal", name: "Minimal" },
    { value: "low", name: "Low", description: "Fast responses with lighter reasoning" },
    { value: "xhigh", name: "Extra High" },
    { value: "max", name: "Max" },
  ],
};

const modelOption: SessionConfigOption = {
  id: "model",
  name: "Model",
  category: "model",
  current: "default",
  values: [
    { value: "default", name: "Default", description: "Sonnet 4.6" },
    { value: "claude-opus-4-6", name: "claude-opus-4-6", group: "Anthropic" },
  ],
};

describe("config labels formatter", () => {
  it("formats option headings across zh / en / ja", () => {
    expect(formatConfigOptionLabel(effortOption, "zh")).toBe("推理强度");
    expect(formatConfigOptionLabel(effortOption, "en")).toBe("Reasoning Effort");
    expect(formatConfigOptionLabel(effortOption, "ja")).toBe("推論強度");

    expect(formatConfigOptionLabel(codexPermissions, "zh")).toBe("权限");
    expect(formatConfigOptionLabel(claudeMode, "en")).toBe("Permission Mode");
  });

  it("unifies effort labels (minimal/xhigh/max) across zh / en / ja without Mobile/Desktop drift", () => {
    expect(formatConfigValueLabel(effortOption, "minimal", "zh")).toBe("最低");
    expect(formatConfigValueLabel(effortOption, "xhigh", "zh")).toBe("超高");
    expect(formatConfigValueLabel(effortOption, "max", "zh")).toBe("最高");

    expect(formatConfigValueLabel(effortOption, "xhigh", "en")).toBe("Extra High");
    expect(formatConfigValueLabel(effortOption, "max", "ja")).toBe("最大");

    expect(formatConfigValueHint(effortOption, "low", "zh")).toBe("回复快，思考较浅");
    expect(formatConfigValueHint(effortOption, "low", "en")).toBe("Fast responses with lighter reasoning");
    expect(formatConfigValueHint(effortOption, "low", "ja")).toBe("素早い応答（浅めの推論）");
  });

  it("scopes 'auto' and 'default' separately for Claude mode vs Codex permissions", () => {
    expect(formatConfigValueLabel(claudeMode, "auto", "zh")).toBe("自动判断");
    expect(formatConfigValueLabel(codexPermissions, "auto", "zh")).toBe("自动");

    expect(formatConfigValueLabel(claudeMode, "default", "zh")).toBe("每次询问");
    expect(formatConfigValueHint(claudeMode, "auto", "en")).toContain("Agent decides");
    expect(formatConfigValueHint(codexPermissions, "auto", "en")).toContain("Edit files and run commands");
  });

  it("formats model chips, grouped model items, toggle detection, and risk checks", () => {
    expect(formatModelChipLabel(modelOption, "zh")).toBe("Sonnet 4.6");
    expect(formatConfigValueLabel(modelOption, "default", "en")).toBe("Default · Sonnet 4.6");
    expect(formatConfigValueLabel(modelOption, "claude-opus-4-6", "en")).toContain("Anthropic · ");
    expect(formatOptionValueName("bypassPermissions", "zh")).toBe("跳过所有确认");
    expect(
      formatModelListItem({ value: "default", name: "Default", description: "GPT-5.4", group: "OpenAI" }, "ja"),
    ).toBe("OpenAI · デフォルト · GPT-5.4");

    expect(
      isToggleConfigOption({
        values: [
          { value: "on", name: "On" },
          { value: "off", name: "Off" },
        ],
      }),
    ).toBe(true);
    expect(isToggleConfigOption(effortOption)).toBe(false);

    expect(isRiskyConfigValue("full-access")).toBe(true);
    expect(isRiskyConfigValue("bypassPermissions")).toBe(true);
    expect(isRiskyConfigValue("yolo")).toBe(true);
    expect(isRiskyConfigValue("always-approve")).toBe(true);
    expect(isRiskyConfigValue("always_approve")).toBe(true);
    expect(isRiskyConfigValue("turbo")).toBe(true);
    expect(isRiskyConfigValue("auto")).toBe(false);
    expect(isRiskyConfigValue("request-review")).toBe(false);

    const grokMode: SessionConfigOption = {
      id: "mode",
      name: "Mode",
      category: "mode",
      current: "default",
      values: [
        { value: "default", name: "Default" },
        { value: "plan", name: "Plan" },
        { value: "ask", name: "Ask" },
        { value: "yolo", name: "Auto-Approve All" },
      ],
    };
    expect(formatConfigValueLabel(grokMode, "default", "zh")).toBe("每次询问");
    expect(formatConfigValueLabel(grokMode, "plan", "zh")).toBe("计划模式");
    expect(formatConfigValueLabel(grokMode, "ask", "zh")).toBe("问答模式");
    expect(formatConfigValueHint(grokMode, "ask", "zh")).toBe("只讨论和问答，不修改文件");
    expect(formatConfigValueLabel(grokMode, "ask", "en")).toBe("Ask Mode");
    expect(formatConfigValueLabel(grokMode, "yolo", "zh")).toBe("全部自动批准");
    expect(formatConfigValueLabel({ ...grokMode, values: [{ value: "always-approve", name: "always-approve" }] }, "always-approve", "zh")).toBe("全部自动批准");
    expect(
      formatConfigValueLabel(
        { id: "mode", name: "Mode", category: "mode", current: "ask", values: [{ value: "ask", name: "Ask" }, { value: "auto", name: "Auto" }] },
        "ask",
        "zh",
      ),
    ).toBe("每次询问");

    const agyMode: SessionConfigOption = {
      id: "mode",
      name: "Mode",
      category: "mode",
      current: "turbo",
      values: [
        { value: "request-review", name: "Request Review" },
        { value: "accept-edits", name: "Accept edits" },
        { value: "auto", name: "Auto" },
        { value: "turbo", name: "Turbo" },
      ],
    };
    expect(formatConfigValueLabel(agyMode, "request-review", "zh")).toBe("请求审查");
    expect(formatConfigValueLabel(agyMode, "accept-edits", "zh")).toBe("自动接受编辑");
    expect(formatConfigValueLabel(agyMode, "turbo", "zh")).toBe("Turbo");
    expect(formatConfigValueHint(agyMode, "turbo", "zh")).toContain("无限制全自动执行");
  });

  it("formats composer config summary with sessionModel fallback and never repeats risky permission text", () => {
    const riskyMode: SessionConfigOption = {
      id: "permissions",
      name: "Permissions",
      category: "mode",
      current: "full-access",
      values: [
        { value: "auto", name: "Auto" },
        { value: "full-access", name: "Full access" },
      ],
    };
    const safeMode: SessionConfigOption = { ...riskyMode, current: "auto" };
    const xhighEffort: SessionConfigOption = {
      id: "effort",
      name: "Reasoning effort",
      category: "effort",
      current: "xhigh",
      values: [
        { value: "high", name: "high" },
        { value: "xhigh", name: "xhigh" },
      ],
    };
    const modelOption: SessionConfigOption = {
      id: "model",
      name: "Model",
      category: "model",
      current: "gpt-5.4",
      values: [{ value: "gpt-5.4", name: "GPT-5.4" }],
    };

    // With explicit model option + risky mode + effort
    expect(formatComposerConfigSummary([modelOption, riskyMode, xhighEffort], "zh")).toBe("GPT-5.4 · 超高");
    // Missing model option (old host), but sessionModel fallback is provided
    expect(formatComposerConfigSummary([riskyMode, xhighEffort], "zh", "gpt-5.4")).toBe("GPT-5.4 · 超高");
    // Risky mode with unknown model: never print redundant "完全访问" next to shield icon
    expect(formatComposerConfigSummary([riskyMode, xhighEffort], "zh")).toBe("超高");
    expect(formatComposerConfigSummary([riskyMode, xhighEffort], "en")).toBe("Extra High");
    expect(formatComposerConfigSummary([riskyMode], "zh")).toBe("");
    // Non-risky mode still falls back to mode label when model is unknown
    expect(formatComposerConfigSummary([safeMode, xhighEffort], "zh")).toBe("自动 · 超高");
  });
});

describe("formatConfigOptionDescription", () => {
  it("translates what Claude says its options are for, and keeps anything else as said", () => {
    expect(formatConfigOptionDescription({ id: "model", description: "AI model to use" }, "zh")).toBe("要使用的 AI 模型");
    expect(formatConfigOptionDescription({ id: "mode", description: "Session permission mode" }, "ja")).toBe("セッションの権限モード");
    expect(formatConfigOptionDescription({ id: "ultracode", description: "Dynamic workflows on every task, at any effort level" }, "en")).toBe("Dynamic workflows on every task, at any effort level");
    // Reworded by a newer agent: still known by its id, except in English, where the agent's words stand.
    expect(formatConfigOptionDescription({ id: "fast", description: "Quicker replies" }, "zh")).toBe("在支持的模型上回复更快");
    expect(formatConfigOptionDescription({ id: "fast", description: "Quicker replies" }, "en")).toBe("Quicker replies");
    expect(formatConfigOptionDescription({ id: "sandbox", description: "Where commands run" }, "ja")).toBe("Where commands run");
    expect(formatConfigOptionDescription({ id: "model" }, "zh")).toBeUndefined();
  });
});
