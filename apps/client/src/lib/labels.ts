import {
  formatComposerConfigSummary,
  formatConfigOptionLabel,
  formatConfigValueHint,
  formatConfigValueLabel,
  formatModelChipLabel,
  formatModelListItem,
  formatOptionValueName,
  isRiskyConfigValue,
  isToggleConfigOption,
  type Locale,
} from "@linkshell/client-core";
import type { SessionConfigOption } from "@linkshell/wire";

export {
  formatComposerConfigSummary,
  formatConfigOptionLabel,
  formatConfigValueHint,
  formatConfigValueLabel,
  formatModelChipLabel,
  formatModelListItem,
  formatOptionValueName,
  isRiskyConfigValue,
  isToggleConfigOption,
};

export function optionLabel(option: SessionConfigOption, locale: Locale = "zh"): string {
  return formatConfigOptionLabel(option, locale);
}

export function valueLabel(option: SessionConfigOption, value: string, locale: Locale = "zh"): string {
  return formatConfigValueLabel(option, value, locale);
}

export function valueHint(option: SessionConfigOption, value: string, locale: Locale = "zh"): string | undefined {
  return formatConfigValueHint(option, value, locale);
}

/** An on/off setting (Claude's fast mode): shown as a toggle, not a menu. */
export function isToggle(option: SessionConfigOption): boolean {
  return isToggleConfigOption(option);
}

/** Dangerous permission values get a warning tint. */
export function isRisky(value: string): boolean {
  return isRiskyConfigValue(value);
}

/** The model as a chip shows it: what "default" resolves to, without the word. */
export function modelChipLabel(option: SessionConfigOption, locale: Locale = "zh"): string {
  return formatModelChipLabel(option, locale);
}
