import type { SessionConfigOption } from "@linkshell/wire";
import { describe, expect, it } from "vitest";
import {
  configMenuValueId,
  configOptionMenuItems,
  fitMenuDepth,
  resolveConfigMenuSelection,
  sessionSettingsMenuItems,
  type ConfigMenuItem,
} from "../src/config-menu.js";

// What an Antigravity (ACP) session reports: models with effort variants, a thinking level,
// a permission mode and a fast toggle.
const antigravity: SessionConfigOption[] = [
  { id: "permission", name: "Permission", category: "mode", current: "default", values: [
    { value: "default", name: "Ask" },
    { value: "turbo", name: "Turbo" },
  ] },
  { id: "model", name: "Model", category: "model", current: "MODEL_NEON_HIGH", values: [
    { value: "MODEL_NEON_LOW", name: "Gemini Neon (Low)" },
    { value: "MODEL_NEON_HIGH", name: "Gemini Neon (High)" },
    { value: "MODEL_CLAUDE_OPUS_LOW", name: "Claude Opus 5.5 (Low)" },
    { value: "MODEL_CLAUDE_OPUS_HIGH", name: "Claude Opus 5.5 (High)" },
    { value: "MODEL_FLASH", name: "Gemini Flash" },
  ] },
  { id: "thought_level", name: "Thinking Level", category: "effort", current: "medium", values: [
    { value: "low", name: "Low" },
    { value: "medium", name: "Medium" },
    { value: "high", name: "High" },
  ] },
  { id: "fast", name: "Fast mode", type: "boolean", category: "other", current: "off", values: [
    { value: "off", name: "Off" },
    { value: "on", name: "On" },
  ] },
  { id: "ultracode", name: "Ultracode", category: "other", current: "off", values: [
    { value: "off", name: "Off" },
    { value: "on", name: "On" },
  ] },
];

function leaves(items: readonly ConfigMenuItem[]): ConfigMenuItem[] {
  return items.flatMap((item) => (item.children ? leaves(item.children) : [item]));
}

/** What the iOS composer menu delivers: the rows MenuView can carry (two levels). */
function nativeRows(items: readonly ConfigMenuItem[]) {
  const asActions = (list: readonly ConfigMenuItem[]): Array<{ id: string; title: string; subactions?: ReturnType<typeof asActions> }> =>
    list.map((item) => ({ id: item.id, title: item.title, ...(item.children ? { subactions: asActions(item.children) } : {}) }));
  return fitMenuDepth(asActions(items), 2);
}

describe("session settings menu", () => {
  it("commits every model the composer menu shows, as the settings page does", () => {
    const composer = sessionSettingsMenuItems(antigravity, "en");
    const model = composer.find((item) => item.optionId === "model")!;
    const settings = configOptionMenuItems(antigravity[1]!, "en");
    // One tree: the composer's model submenu is the settings page's model menu.
    expect(model.children).toEqual(settings);

    const delivered = nativeRows(composer).find((row) => row.id === model.id)!.subactions!;
    // Two levels only: no row in the model submenu is itself a submenu the native side would drop.
    expect(delivered.every((row) => !row.subactions)).toBe(true);
    expect(delivered.map((row) => row.title)).toContain("Gemini Neon Low");
    for (const entry of antigravity[1]!.values) {
      const row = delivered.find((candidate) => candidate.id === configMenuValueId("model", entry.value));
      expect(row, entry.value).toBeDefined();
      const selection = resolveConfigMenuSelection(antigravity, row!.id);
      expect(selection).toEqual(entry.value === "MODEL_NEON_HIGH" ? undefined : { optionId: "model", value: entry.value });
    }
  });

  it("commits fast mode, ultracode, reasoning effort and permission mode through the same ids", () => {
    const composer = sessionSettingsMenuItems(antigravity, "en");
    expect(composer.map((item) => item.optionId)).toEqual(["model", "permission", "thought_level", "fast", "ultracode"]);
    for (const option of antigravity.filter((entry) => entry.category !== "model")) {
      const row = composer.find((item) => item.optionId === option.id)!;
      const target = option.values.find((value) => value.value !== option.current)!;
      const leaf = leaves(row.children!).find((item) => item.id === configMenuValueId(option.id, target.value))!;
      expect(resolveConfigMenuSelection(antigravity, leaf.id)).toEqual({ optionId: option.id, value: target.value });
      // The settings page commits the same row the same way.
      expect(configOptionMenuItems(option, "en").map((item) => item.id)).toContain(leaf.id);
    }
  });

  it("reads a row against the settings as they are when it is chosen", () => {
    const id = configMenuValueId("model", "MODEL_FLASH");
    // The list was refreshed while the menu was open: a value no longer offered sets nothing.
    const refreshed = antigravity.map((option) => option.id === "model"
      ? { ...option, values: option.values.filter((entry) => entry.value !== "MODEL_FLASH") }
      : option);
    expect(resolveConfigMenuSelection(refreshed, id)).toBeUndefined();
    // A new entry before it does not shift what the row sets.
    const grown = antigravity.map((option) => option.id === "model"
      ? { ...option, values: [{ value: "MODEL_NEW", name: "Gemini New" }, ...option.values] }
      : option);
    expect(resolveConfigMenuSelection(grown, id)).toEqual({ optionId: "model", value: "MODEL_FLASH" });
  });

  it("ignores submenu rows, the current value and foreign ids", () => {
    const composer = sessionSettingsMenuItems(antigravity, "en");
    for (const item of composer) expect(resolveConfigMenuSelection(antigravity, item.id)).toBeUndefined();
    const family = composer[0]!.children!.find((item) => item.children)!;
    expect(resolveConfigMenuSelection(antigravity, family.id)).toBeUndefined();
    expect(resolveConfigMenuSelection(antigravity, configMenuValueId("model", "MODEL_NEON_HIGH"))).toBeUndefined();
    expect(resolveConfigMenuSelection(antigravity, "__more_settings__")).toBeUndefined();
    expect(resolveConfigMenuSelection(antigravity, "config-value:not json")).toBeUndefined();
    expect(resolveConfigMenuSelection(antigravity, undefined)).toBeUndefined();
  });

  it("keeps values with separators intact (Claude and Codex model ids)", () => {
    const claude: SessionConfigOption[] = [{ id: "model", name: "Model", category: "model", current: "default", values: [
      { value: "default", name: "Default" },
      { value: "claude-opus-5.5[1m]", name: "Opus 5.5 (1M)" },
      { value: "openai/gpt-5.5:high", name: "GPT-5.5" },
    ] }];
    const ids = leaves(sessionSettingsMenuItems(claude, "en")).map((item) => item.id);
    expect(ids.map((id) => resolveConfigMenuSelection(claude, id)?.value)).toEqual([undefined, "claude-opus-5.5[1m]", "openai/gpt-5.5:high"]);
  });
});

describe("fitMenuDepth", () => {
  it("replaces a submenu at the last level by its rows, titled with the submenu's name", () => {
    const menu = [{ id: "a", title: "Model", subactions: [
      { id: "f", title: "Gemini Neon", subactions: [{ id: "l", title: "Low" }, { id: "h", title: "High" }] },
      { id: "x", title: "Flash" },
    ] }];
    expect(fitMenuDepth(menu, 2)).toEqual([{ id: "a", title: "Model", subactions: [
      { id: "l", title: "Gemini Neon Low" },
      { id: "h", title: "Gemini Neon High" },
      { id: "x", title: "Flash" },
    ] }]);
    expect(fitMenuDepth(menu, 3)).toEqual(menu);
  });
});
