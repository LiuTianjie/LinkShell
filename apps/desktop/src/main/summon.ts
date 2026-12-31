/**
 * The global shortcut that brings the window up from any app, or puts it away again. Off until the
 * person picks one: every combination is taken by some other app for someone.
 */

const CHOICES = {
  darwin: ["Alt+Space", "Alt+Command+L", "Control+Command+L"],
  other: ["Control+Alt+L", "Control+Alt+Space"],
} as const;

export function summonChoices(platform: NodeJS.Platform): readonly string[] {
  return platform === "darwin" ? CHOICES.darwin : CHOICES.other;
}

/** A stored or requested value: one of the choices, or "" for off. */
export function summonShortcut(value: unknown, platform: NodeJS.Platform): string {
  return typeof value === "string" && summonChoices(platform).includes(value) ? value : "";
}

/** Pressed again while the window is already in front, it goes away. */
export function summonAction(state: { visible: boolean; focused: boolean; minimized: boolean }): "show" | "hide" {
  return state.visible && state.focused && !state.minimized ? "hide" : "show";
}

interface Registry {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export class Summon {
  private current = "";

  constructor(private readonly registry: Registry, private readonly press: () => void) {}

  /** Moves to `accelerator` ("" turns it off). False when another app holds it; the old one stays. */
  apply(accelerator: string): boolean {
    if (accelerator === this.current) return true;
    if (accelerator && !this.registry.register(accelerator, this.press)) return false;
    if (this.current) this.registry.unregister(this.current);
    this.current = accelerator;
    return true;
  }
}
