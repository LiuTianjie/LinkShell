import { describe, expect, it } from "vitest";
import type { SessionConfigOption } from "@linkshell/wire";
import {
  buildSlashCommands,
  extractSlashQuery,
  matchSlashCommands,
  newSessionSlashCommands,
  normalizeSlashText,
  parseSlashCommand,
  resolveSlashExecution,
  sideCommandName,
} from "../src/index.js";

const claudeConfig: SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    current: "claude-sonnet-4-6",
    values: [
      { value: "default", name: "Default" },
      { value: "claude-sonnet-4-6", name: "Sonnet 4.6" },
      { value: "claude-opus-4-6", name: "Opus 4.6" },
    ],
  },
  {
    id: "effort",
    name: "Reasoning Effort",
    category: "effort",
    current: "medium",
    values: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "mode",
    name: "Permission Mode",
    category: "mode",
    current: "default",
    values: [
      { value: "default", name: "Ask" },
      { value: "acceptEdits", name: "Accept Edits" },
      { value: "plan", name: "Plan" },
    ],
  },
];

describe("slash commands engine", () => {
  it("shows a config command's values by their names and still sets the raw value", () => {
    const zh = buildSlashCommands({ agent: "claude", config: claudeConfig, locale: "zh" });
    const mode = zh.find((command) => command.name === "mode")!;
    expect(mode.hint).not.toContain("acceptEdits");
    expect(mode.hint?.split(" / ")).toHaveLength(3);
    const en = buildSlashCommands({ agent: "claude", config: claudeConfig, locale: "en" });
    expect(en.find((command) => command.name === "effort")?.hint).toBe("Low / Medium / High");
    const shown = mode.hint!.split(" / ")[1]!;
    expect(resolveSlashExecution({ text: `/mode ${shown}`, commands: zh, config: claudeConfig, agent: "claude", locale: "zh" })).toMatchObject({ kind: "execute", resolvedValue: "acceptEdits" });
    expect(resolveSlashExecution({ text: "/mode acceptEdits", commands: zh, config: claudeConfig, agent: "claude", locale: "zh" })).toMatchObject({ kind: "execute", resolvedValue: "acceptEdits" });
  });

  it("normalizes full-width slash and parses command + args", () => {
    expect(sideCommandName("codex")).toBe("side");
    expect(sideCommandName("claude")).toBe("btw");
    expect(normalizeSlashText("／model opus")).toBe("/model opus");
    expect(extractSlashQuery("／mo")).toBe("mo");
    expect(extractSlashQuery("/model opus")).toBeNull();
    expect(parseSlashCommand("／rename   My Session  ")).toEqual({
      name: "rename",
      args: "My Session",
      normalized: "/rename   My Session",
    });
  });

  it("builds merged catalog with pinned order, side command, hidden filter, and fuzzy match", () => {
    const commands = buildSlashCommands({
      agent: "claude",
      config: claudeConfig,
      capabilities: { side: true },
      advertised: [
        { name: "compact", description: "Compact conversation" },
        { name: "__remote-workflow", description: "internal" },
        { name: "custom-lint", description: "Run custom lint" },
      ],
      locale: "zh",
    });

    expect(commands.some((c) => c.name === "__remote-workflow")).toBe(false);
    expect(commands.some((c) => c.name === "btw" && c.action === "side")).toBe(true);
    expect(commands.some((c) => c.name === "plan" && c.action === "set_config")).toBe(true);
    expect(commands.some((c) => c.name === "custom-lint" && c.source === "session")).toBe(true);
    // Pinned items come first (plan & compact before general commands)
    const planIdx = commands.findIndex((c) => c.name === "plan");
    const renameIdx = commands.findIndex((c) => c.name === "rename");
    expect(planIdx).toBeGreaterThanOrEqual(0);
    expect(planIdx).toBeLessThan(renameIdx);

    const matched = matchSlashCommands(commands, "perm");
    expect(matched[0]?.name).toBe("mode"); // matched alias "permissions"
  });

  it("NEVER leaks invalid /model, /mode, /effort, /fork, /new invocations to the LLM", () => {
    const commands = buildSlashCommands({
      agent: "claude",
      config: claudeConfig,
      locale: "en",
    });

    const badModel = resolveSlashExecution({
      text: "/model typo-model",
      commands,
      config: claudeConfig,
      agent: "claude",
      locale: "en",
    });
    expect(badModel).toMatchObject({
      kind: "error",
      code: "invalid_option_value",
      validValues: ["default", "claude-sonnet-4-6", "claude-opus-4-6"],
    });

    const badEffort = resolveSlashExecution({
      text: "/effort bogus",
      commands,
      config: claudeConfig,
      agent: "claude",
      locale: "en",
    });
    expect(badEffort).toMatchObject({ kind: "error", code: "invalid_option_value" });

    const badMode = resolveSlashExecution({
      text: "/mode unknown-mode",
      commands,
      config: claudeConfig,
      agent: "claude",
      locale: "en",
    });
    expect(badMode).toMatchObject({ kind: "error", code: "invalid_option_value" });

    const badFork = resolveSlashExecution({
      text: "/fork extra-arg",
      commands,
      config: claudeConfig,
      agent: "claude",
      locale: "en",
    });
    expect(badFork).toMatchObject({ kind: "error", code: "unexpected_args" });

    const badNew = resolveSlashExecution({
      text: "/new extra",
      commands,
      config: claudeConfig,
      agent: "claude",
      locale: "en",
    });
    expect(badNew).toMatchObject({ kind: "error", code: "unexpected_args" });

    // Even if session has NO config options at all, reserved config commands return missing_option error
    const noConfigCommands = buildSlashCommands({ agent: "claude", config: [], locale: "en" });
    const missingModel = resolveSlashExecution({
      text: "/model opus",
      commands: noConfigCommands,
      config: [],
      agent: "claude",
      locale: "en",
    });
    expect(missingModel).toMatchObject({ kind: "error", code: "missing_option" });
  });

  it("executes valid config changes, /plan with followUpPrompt, and Codex immediate passthroughs", () => {
    const commands = buildSlashCommands({
      agent: "claude",
      config: claudeConfig,
      locale: "zh",
    });

    // Partial unambiguous match: "opus" -> "claude-opus-4-6"
    expect(
      resolveSlashExecution({
        text: "／model opus",
        commands,
        config: claudeConfig,
        agent: "claude",
      }),
    ).toMatchObject({
      kind: "execute",
      action: "set_config",
      optionId: "model",
      resolvedValue: "claude-opus-4-6",
    });

    // Bare /model opens settings sheet
    expect(
      resolveSlashExecution({
        text: "/model",
        commands,
        config: claudeConfig,
        agent: "claude",
      }),
    ).toMatchObject({
      kind: "execute",
      action: "settings",
      optionId: "model",
    });

    // /plan with task text switches mode to plan AND preserves followUpPrompt
    expect(
      resolveSlashExecution({
        text: "/plan refactor auth flow",
        commands,
        config: claudeConfig,
        agent: "claude",
      }),
    ).toMatchObject({
      kind: "execute",
      action: "set_config",
      optionId: "mode",
      resolvedValue: "plan",
      followUpPrompt: "refactor auth flow",
    });

    // Codex native immediate commands pass through with immediate: true
    const codexCommands = buildSlashCommands({ agent: "codex" });
    expect(
      resolveSlashExecution({
        text: "/status",
        commands: codexCommands,
        agent: "codex",
        codexNativeStatus: true,
      }),
    ).toEqual({ kind: "passthrough", text: "/status", immediate: true });
    expect(
      resolveSlashExecution({
        text: "/mcp",
        commands: codexCommands,
        agent: "codex",
      }),
    ).toEqual({ kind: "passthrough", text: "/mcp", immediate: true });

    // New session /clear clears draft and rejects unexpected args
    const newCmds = newSessionSlashCommands("en");
    expect(
      resolveSlashExecution({ text: "/clear", commands: newCmds, agent: "claude", locale: "en" }),
    ).toMatchObject({ kind: "execute", action: "clear_draft" });
    expect(
      resolveSlashExecution({ text: "/clear foo", commands: newCmds, agent: "claude", locale: "en" }),
    ).toMatchObject({ kind: "error", code: "unexpected_args" });
  });
});
