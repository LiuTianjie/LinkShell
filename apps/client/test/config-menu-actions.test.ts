import { fitMenuDepth, resolveConfigMenuSelection, sessionSettingsMenuItems } from "@linkshell/client-core";
import type { SessionConfigOption } from "@linkshell/wire";
import type { MenuAction } from "@react-native-menu/menu";
import { describe, expect, it } from "vitest";
import { configMenuActions } from "@/lib/config-menu-actions";

const config: SessionConfigOption[] = [
  { id: "model", name: "Model", category: "model", current: "MODEL_NEON_HIGH", values: [
    { value: "MODEL_NEON_LOW", name: "Gemini Neon (Low)" },
    { value: "MODEL_NEON_HIGH", name: "Gemini Neon (High)" },
    { value: "MODEL_FLASH", name: "Gemini Flash" },
  ] },
  { id: "mode", name: "Mode", category: "mode", current: "default", values: [
    { value: "default", name: "Ask" },
    { value: "turbo", name: "Turbo" },
  ] },
];

function rows(actions: MenuAction[]): MenuAction[] {
  return actions.flatMap((action) => (action.subactions?.length ? rows(action.subactions) : [action]));
}

describe("composer session-settings menu on iOS", () => {
  it("delivers a model variant as a row whose press switches the model", () => {
    // What AppMenu hands Fabric's MenuView: actions and one level of subactions.
    const delivered = fitMenuDepth(configMenuActions(sessionSettingsMenuItems(config, "en"), { image: () => "cpu" }), 2);
    const model = delivered.find((action) => action.title === "Model")!;
    expect(model.image).toBe("cpu");
    expect(model.subactions!.every((action) => !action.subactions)).toBe(true);
    const low = model.subactions!.find((action) => action.title === "Gemini Neon Low")!;
    expect(low.state).toBe("off");
    expect(resolveConfigMenuSelection(config, low.id)).toEqual({ optionId: "model", value: "MODEL_NEON_LOW" });
    const pressable = rows(delivered).map((action) => resolveConfigMenuSelection(config, action.id)).filter(Boolean);
    expect(pressable).toEqual([
      { optionId: "model", value: "MODEL_NEON_LOW" },
      { optionId: "model", value: "MODEL_FLASH" },
      { optionId: "mode", value: "turbo" },
    ]);
  });

  it("disables every choice while offline", () => {
    const actions = configMenuActions(sessionSettingsMenuItems(config, "en"), { disabled: true });
    expect(rows(actions).every((action) => action.attributes?.disabled === true)).toBe(true);
  });
});
