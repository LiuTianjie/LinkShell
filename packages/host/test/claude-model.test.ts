import { describe, expect, it } from "vitest";
import type { SessionConfigOption } from "@linkshell/wire";
import { matchModel } from "../src/drivers/claude/driver.js";

// Claude's model option as the adapter reports it (Claude Code 2.1.2xx).
const model: SessionConfigOption = {
  id: "model",
  name: "Model",
  category: "model",
  current: "default",
  values: [
    { value: "default", name: "Default (recommended)", description: "Opus 5.5" },
    { value: "opus", name: "Opus 5.5", description: "Best for everyday, complex tasks" },
    { value: "sonnet", name: "Sonnet 5.5", description: "Efficient for routine tasks" },
    { value: "haiku", name: "Haiku 4.5", description: "Fastest for quick answers" },
    { value: "claude-opus-5", name: "Opus 5" },
  ],
};

describe("matchModel", () => {
  it("maps a transcript's model id to the option Claude would show", () => {
    expect(matchModel(model, "claude-opus-5-5")).toBe("default");
    expect(matchModel(model, "claude-sonnet-5-5")).toBe("sonnet");
    expect(matchModel(model, "claude-haiku-4-5-20251001")).toBe("haiku");
    expect(matchModel(model, "claude-opus-5")).toBe("claude-opus-5");
    expect(matchModel(model, "claude-unknown-9")).toBeUndefined();
  });

  it("finds a provider's models shown by their ids, as CC Switch names them", () => {
    // Claude Code 2.1.353 with CC Switch's ANTHROPIC_DEFAULT_*_MODEL(_NAME) in settings.json.
    const provider: SessionConfigOption = {
      id: "model",
      name: "Model",
      category: "model",
      current: "default",
      values: [
        { value: "default", name: "Default (recommended)", description: "Use the default model (currently Opus 5.5)" },
        { value: "opus", name: "claude-opus-5.5", description: "Custom Opus model (1M context)" },
        { value: "fable", name: "claude-fable-5.2", description: "Custom Fable model" },
        { value: "claude-fable-5-1[1m]", name: "Fable", description: "Fable 5.1" },
      ],
    };
    expect(matchModel(provider, "claude-fable-5.2")).toBe("fable");
    expect(matchModel(provider, "claude-opus-5.5")).toBe("opus");
    // The same Claude given the model by the desktop app (`ANTHROPIC_MODEL`): it lists it by name.
    const given: SessionConfigOption = {
      ...provider,
      values: [
        { value: "default", name: "Default (recommended)" },
        { value: "claude-fable-5-1[1m]", name: "Fable", description: "Fable 5.1" },
        { value: "claude-fable-5.2", name: "Fable 5.2", description: "Fable 5.2 · For your toughest challenges" },
      ],
    };
    expect(matchModel(given, "claude-fable-5.2")).toBe("claude-fable-5.2");
    expect(matchModel(given, "claude-fable-5-2")).toBe("claude-fable-5.2");
  });

  it("matches transcript model ids against custom picker rows carrying context-window hints", () => {
    const custom: SessionConfigOption = {
      id: "model",
      name: "Model",
      category: "model",
      current: "default",
      values: [
        { value: "default", name: "Default (recommended)", description: "claude-opus-5.5" },
        { value: "claude-sonnet-5.6[1m]", name: "claude-sonnet-5.6[1m]", description: "Custom model" },
      ],
    };
    expect(matchModel(custom, "claude-sonnet-5.6")).toBe("claude-sonnet-5.6[1m]");
    expect(matchModel(custom, "claude-opus-5.5")).toBe("default");
  });
});
