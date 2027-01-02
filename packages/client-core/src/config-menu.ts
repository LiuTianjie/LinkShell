import type { SessionConfigOption } from "@linkshell/wire";
import { formatConfigOptionLabel, formatConfigValueHint, formatConfigValueLabel } from "./config-labels.js";
import type { Locale } from "./i18n.js";
import { groupModelPickerEntries } from "./model-picker.js";

/**
 * One row of a session-settings menu, independent of the platform's menu component.
 * `children` opens a submenu; a row without children chooses a value.
 */
export interface ConfigMenuItem {
  id: string;
  title: string;
  subtitle?: string;
  checked: boolean;
  /** The option the row belongs to; set on option rows and value rows. */
  optionId: string;
  children?: ConfigMenuItem[];
}

export interface ConfigMenuSelection {
  optionId: string;
  value: string;
}

const VALUE_PREFIX = "config-value:";
const GROUP_PREFIX = "config-group:";

/**
 * A row's id names the option and the value it sets, not its position: the list
 * can change while a native menu is open (a model refresh), and an index would
 * then point at another value.
 */
export function configMenuValueId(optionId: string, value: string): string {
  return `${VALUE_PREFIX}${JSON.stringify([optionId, value])}`;
}

function groupId(optionId: string, key: string): string {
  return `${GROUP_PREFIX}${JSON.stringify([optionId, key])}`;
}

/** The choices of one setting: model families with their variants as submenus, any other setting flat. */
export function configOptionMenuItems(option: SessionConfigOption, locale: Locale = "zh"): ConfigMenuItem[] {
  if (option.category === "model") {
    return groupModelPickerEntries(
      option.values.map((entry) => ({
        value: entry.value,
        label: formatConfigValueLabel(option, entry.value, locale),
        description: formatConfigValueHint(option, entry.value, locale) ?? entry.description,
        badge: entry.badge,
        group: entry.group,
        isDefault: entry.value === "default",
      })),
      option.current,
      locale,
    ).map((family): ConfigMenuItem => {
      if (!family.hasSubmenu) {
        const single = family.activeVariant;
        return {
          id: configMenuValueId(option.id, single.value),
          optionId: option.id,
          title: family.inlineVariantLabel ? `${family.familyName} ${family.inlineVariantLabel}` : family.familyName,
          subtitle: [family.badge, family.info].filter(Boolean).join(" · ") || undefined,
          checked: single.isCurrent,
        };
      }
      return {
        id: groupId(option.id, family.id),
        optionId: option.id,
        title: family.familyName,
        subtitle: [family.inlineVariantLabel, family.badge].filter(Boolean).join(" · ") || undefined,
        checked: family.isCurrent,
        children: family.variants.map((variant) => ({
          id: configMenuValueId(option.id, variant.value),
          optionId: option.id,
          title: variant.variantLabel,
          subtitle: variant.badge,
          checked: variant.isCurrent,
        })),
      };
    });
  }
  return option.values.map((entry) => {
    const formatted = formatConfigValueLabel(option, entry.value, locale);
    return {
      id: configMenuValueId(option.id, entry.value),
      optionId: option.id,
      title: entry.group ? `${entry.group} · ${formatted}` : formatted,
      subtitle: formatConfigValueHint(option, entry.value, locale) ?? entry.description,
      checked: entry.value === option.current,
    };
  });
}

const MENU_CATEGORY_ORDER: Record<SessionConfigOption["category"], number> = { model: 0, mode: 1, effort: 2, model_config: 3, other: 4 };

/** Every setting with a choice, one submenu each: the composer's session-settings menu. */
export function sessionSettingsMenuItems(options: readonly SessionConfigOption[], locale: Locale = "zh"): ConfigMenuItem[] {
  return options
    .filter((option) => option.values.length > 1)
    .sort((a, b) => MENU_CATEGORY_ORDER[a.category] - MENU_CATEGORY_ORDER[b.category])
    .map((option) => ({
      id: groupId(option.id, ""),
      optionId: option.id,
      title: formatConfigOptionLabel(option, locale),
      subtitle: formatConfigValueLabel(option, option.current, locale),
      checked: false,
      children: configOptionMenuItems(option, locale),
    }));
}

/**
 * What a chosen row sets, read against the settings as they are now: nothing for a
 * submenu row, a value the option no longer offers, or the value already current.
 * Every session-settings menu (the composer's and the settings page's) commits through this.
 */
export function resolveConfigMenuSelection(
  options: readonly SessionConfigOption[],
  actionId: string | undefined,
): ConfigMenuSelection | undefined {
  if (!actionId?.startsWith(VALUE_PREFIX)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(actionId.slice(VALUE_PREFIX.length));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") return undefined;
  const [optionId, value] = parsed as [string, string];
  const option = options.find((entry) => entry.id === optionId);
  if (!option || option.current === value || !option.values.some((entry) => entry.value === value)) return undefined;
  return { optionId, value };
}

/**
 * Fits a menu to a platform that carries only `maxDepth` levels (iOS Fabric's MenuView
 * transports actions and one level of subactions; anything deeper arrives as a row
 * that does nothing). A submenu at the last level is replaced by its rows, each titled
 * with the submenu's name, so every value stays reachable and keeps its id.
 */
export function fitMenuDepth<T extends { title: string; subactions?: T[] }>(items: readonly T[], maxDepth: number, depth = 1): T[] {
  return items.flatMap((item): T[] => {
    if (!item.subactions?.length) return [item];
    if (depth < maxDepth) return [{ ...item, subactions: fitMenuDepth(item.subactions, maxDepth, depth + 1) }];
    return fitMenuDepth(item.subactions, maxDepth, depth).map((child) => ({
      ...child,
      title: item.title && child.title ? `${item.title} ${child.title}` : child.title || item.title,
    }));
  });
}
