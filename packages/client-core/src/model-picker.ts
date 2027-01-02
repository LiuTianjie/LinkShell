import { displayModelName, type ModelQuotaGroup, type ModelQuotaWindow } from "@linkshell/wire";
import type { Locale } from "./i18n.js";

export type ModelVendor =
  | "gemini"
  | "claude"
  | "orchestrator"
  | "codex"
  | "grok"
  | "qwen"
  | "kimi"
  | "deepseek"
  | "glm"
  | "minimax"
  | "antigravity"
  | (string & {});

export interface RawModelPickerEntry {
  value: string;
  label: string;
  description?: string;
  badge?: string;
  group?: string;
  isDefault?: boolean;
}

export interface ModelPickerVariant {
  value: string;
  rawLabel: string;
  variantLabel: string;
  variantKey: string;
  badge?: string;
  info?: string;
  isDefault: boolean;
  isCurrent: boolean;
}

export interface GroupedModelFamily {
  id: string;
  familyName: string;
  vendor: ModelVendor;
  badge?: string;
  info?: string;
  /** True when the active `currentValue` belongs to this family. */
  isCurrent: boolean;
  /** True when this family has >= 2 selectable variants (renders submenu `>`). */
  hasSubmenu: boolean;
  /** Active variant when `isCurrent`, else the recommended/default variant for quick selection & inline preview. */
  activeVariant: ModelPickerVariant;
  /** Inline secondary label next to `familyName` (e.g. `极高`, `中`, `Gemini Neon`); omitted for single-variant models. */
  inlineVariantLabel?: string;
  variants: ModelPickerVariant[];
}

export interface FormattedModelTrigger {
  vendor: ModelVendor;
  primaryLabel: string;
  variantLabel?: string;
}

type Copy = Record<Locale, string>;

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

const EFFORT_LABELS: Record<string, Copy> = {
  minimal: { zh: "最低", en: "Minimal", ja: "最小" },
  low: { zh: "低", en: "Low", ja: "低" },
  medium: { zh: "中", en: "Medium", ja: "中" },
  high: { zh: "高", en: "High", ja: "高" },
  xhigh: { zh: "极高", en: "XHigh", ja: "極高" },
  "extra high": { zh: "极高", en: "XHigh", ja: "極高" },
  max: { zh: "最高", en: "Max", ja: "最大" },
  ultra: { zh: "极高", en: "Ultra", ja: "極高" },
};

const MODE_VARIANT_LABELS: Record<string, Copy> = {
  standard: { zh: "标准", en: "Standard", ja: "標準" },
  thinking: { zh: "思考", en: "Thinking", ja: "思考" },
  fast: { zh: "快速", en: "Fast", ja: "高速" },
};

const ORCHESTRATOR_SUBMODEL_NAMES: Record<string, string> = {
  neon: "Gemini Neon",
  carbon: "Gemini Carbon",
  helium: "Gemini Helium",
  hydrogen: "Gemini Hydrogen",
};

const KNOWN_BADGE_LABELS: Record<string, Copy> = {
  new: { zh: "新", en: "New", ja: "新" },
  "新": { zh: "新", en: "New", ja: "新" },
  "new feature": { zh: "新功能", en: "New", ja: "新機能" },
  "新功能": { zh: "新功能", en: "New", ja: "新機能" },
  beta: { zh: "Beta", en: "Beta", ja: "Beta" },
  preview: { zh: "预览", en: "Preview", ja: "プレビュー" },
  experimental: { zh: "实验", en: "Experimental", ja: "実験的" },
  recommended: { zh: "推荐", en: "Recommended", ja: "推奨" },
  "推荐": { zh: "推荐", en: "Recommended", ja: "推奨" },
};

const NON_VARIANT_PAREN_RE = /^(recommended|default|1m|200k|128k|context|deprecated|legacy)$/i;
const PAREN_VARIANT_RE = /^(.+?)\s*\(([^()]+)\)\s*$/;

/** Resolves the underlying model vendor mark (Gemini, Claude, Orchestrator, Codex, …) from model metadata. */
export function resolveModelVendor(
  entry: { value?: string; label?: string; name?: string; group?: string },
  fallbackAgent?: string,
): ModelVendor {
  const text = `${entry.label ?? ""} ${entry.name ?? ""} ${entry.value ?? ""} ${entry.group ?? ""}`.toLowerCase();
  if (/\borchestrator\b/.test(text)) return "orchestrator";
  if (/\bclaude\b|\bopus\b|\bsonnet\b|\bhaiku\b|anthropic/.test(text)) return "claude";
  if (/\bgemini\b|\bgemma\b|model_neon|model_carbon|model_helium|model_hydrogen/.test(text)) return "gemini";
  if (/\bgpt\b|\bcodex\b|openai|\bo[134](?:\b|-)/.test(text)) return "codex";
  if (/\bgrok\b|\bxai\b/.test(text)) return "grok";
  if (/\bqwen\b/.test(text)) return "qwen";
  if (/\bkimi\b|moonshot/.test(text)) return "kimi";
  if (/\bdeepseek\b/.test(text)) return "deepseek";
  if (/\bglm\b|zhipu/.test(text)) return "glm";
  if (/\bminimax\b/.test(text)) return "minimax";
  return fallbackAgent?.trim().toLowerCase() || "antigravity";
}

export interface ParsedModelVariant {
  familyName: string;
  rawVariant?: string;
  variantKey?: string;
  variantKind?: "effort" | "mode" | "submodel";
}

/** Splits `"Gemini Neon (XHigh)"` or `"Orchestrator (Neon)"` into family name + variant token. */
export function parseModelVariantName(rawLabel: string): ParsedModelVariant {
  const trimmed = rawLabel.trim();
  const match = PAREN_VARIANT_RE.exec(trimmed);
  if (!match) return { familyName: trimmed };
  const base = match[1]!.trim();
  const inner = match[2]!.trim();
  if (!base || !inner || NON_VARIANT_PAREN_RE.test(inner)) {
    return { familyName: trimmed };
  }
  const key = inner.toLowerCase();
  if (key in EFFORT_LABELS) {
    return { familyName: base, rawVariant: inner, variantKey: key === "extra high" ? "xhigh" : key, variantKind: "effort" };
  }
  if (key in MODE_VARIANT_LABELS) {
    return { familyName: base, rawVariant: inner, variantKey: key, variantKind: "mode" };
  }
  return { familyName: base, rawVariant: inner, variantKey: key, variantKind: "submodel" };
}

/** Formats a variant token (`XHigh` -> `极高`, `Neon` under Orchestrator -> `Gemini Neon`). */
export function formatModelVariantLabel(
  rawVariant: string,
  familyName: string,
  locale: Locale = "zh",
): string {
  const key = rawVariant.trim().toLowerCase();
  if (key in EFFORT_LABELS) return EFFORT_LABELS[key]![locale];
  if (key in MODE_VARIANT_LABELS) return MODE_VARIANT_LABELS[key]![locale];
  if (/\borchestrator\b/i.test(familyName) && key in ORCHESTRATOR_SUBMODEL_NAMES) {
    return ORCHESTRATOR_SUBMODEL_NAMES[key]!;
  }
  return rawVariant.trim();
}

/** Localizes a badge tag (`New` -> `新`, `New Feature` -> `新功能`) and separates badge vs real info prose. */
export function extractModelBadgeAndInfo(
  entry: { badge?: string; description?: string; familyName?: string },
  locale: Locale = "zh",
): { badge?: string; info?: string } {
  const normalizeBadge = (raw: string): string => {
    const trimmed = raw.trim();
    const key = trimmed.toLowerCase();
    // Antigravity tags Orchestrator as "新功能" when localized to ZH.
    if (key === "new" && entry.familyName && /\borchestrator\b/i.test(entry.familyName) && locale === "zh") {
      return "新功能";
    }
    return KNOWN_BADGE_LABELS[key]?.[locale] ?? trimmed;
  };

  const explicitBadge = entry.badge?.trim();
  const rawDesc = entry.description?.trim();
  if (explicitBadge) {
    const info = rawDesc && rawDesc.toLowerCase() !== explicitBadge.toLowerCase() ? rawDesc : undefined;
    return { badge: normalizeBadge(explicitBadge), info };
  }
  if (rawDesc) {
    const descKey = rawDesc.toLowerCase();
    if (descKey in KNOWN_BADGE_LABELS) {
      return { badge: normalizeBadge(rawDesc), info: undefined };
    }
    return { badge: undefined, info: rawDesc };
  }
  return { badge: undefined, info: undefined };
}

function variantSortRank(variantKey: string, originalIndex: number): number {
  const effortIdx = EFFORT_ORDER.indexOf(variantKey as (typeof EFFORT_ORDER)[number]);
  if (effortIdx >= 0) return effortIdx;
  if (variantKey === "standard") return -1;
  return 100 + originalIndex;
}

function pickPreferredVariant(variants: ModelPickerVariant[], familyName: string): ModelPickerVariant {
  const current = variants.find((v) => v.isCurrent);
  if (current) return current;
  const isOrchestrator = /\borchestrator\b/i.test(familyName);
  if (!isOrchestrator) {
    const medium = variants.find((v) => v.variantKey === "medium");
    if (medium) return medium;
  }
  const flaggedDefault = variants.find((v) => v.isDefault);
  if (flaggedDefault) return flaggedDefault;
  const high = variants.find((v) => v.variantKey === "high");
  if (high) return high;
  return variants[0]!;
}

/**
 * Collapses repeated model variants (e.g. `Gemini Neon (Low|Medium|High|XHigh)`,
 * `Claude Opus 5.5 (Low|Medium|High)`, `Orchestrator (Neon|Carbon)`) into Antigravity-style
 * grouped families with variant submenus, while leaving flat single-variant models untouched.
 */
export function groupModelPickerEntries(
  entries: readonly RawModelPickerEntry[],
  currentValue: string,
  locale: Locale = "zh",
  fallbackAgent?: string,
): GroupedModelFamily[] {
  interface Bucket {
    familyName: string;
    key: string;
    items: Array<{
      entry: RawModelPickerEntry;
      parsed: ParsedModelVariant;
      index: number;
    }>;
  }

  const buckets: Bucket[] = [];
  const byKey = new Map<string, Bucket>();

  entries.forEach((entry, index) => {
    const parsed = parseModelVariantName(entry.label);
    const key = `${(entry.group ?? "").trim().toLowerCase()}::${parsed.familyName.toLowerCase()}`;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = { familyName: parsed.familyName, key, items: [] };
      byKey.set(key, bucket);
      buckets.push(bucket);
    }
    bucket.items.push({ entry, parsed, index });
  });

  const result: GroupedModelFamily[] = [];
  for (const bucket of buckets) {
    const hasVariantToken = bucket.items.some((item) => Boolean(item.parsed.rawVariant));
    const shouldGroup = bucket.items.length >= 2 && hasVariantToken;

    if (!shouldGroup) {
      for (const { entry, parsed } of bucket.items) {
        const { badge, info } = extractModelBadgeAndInfo(
          { badge: entry.badge, description: entry.description, familyName: parsed.familyName },
          locale,
        );
        const isCurrent = entry.value === currentValue;
        const variantLabel = parsed.rawVariant
          ? formatModelVariantLabel(parsed.rawVariant, parsed.familyName, locale)
          : entry.label;
        const variant: ModelPickerVariant = {
          value: entry.value,
          rawLabel: entry.label,
          variantLabel,
          variantKey: parsed.variantKey ?? entry.value.toLowerCase(),
          badge,
          info,
          isDefault: Boolean(entry.isDefault),
          isCurrent,
        };
        result.push({
          id: entry.value,
          familyName: parsed.rawVariant ? parsed.familyName : entry.label,
          vendor: resolveModelVendor(entry, fallbackAgent),
          badge,
          info,
          isCurrent,
          hasSubmenu: false,
          activeVariant: variant,
          inlineVariantLabel: parsed.rawVariant ? variantLabel : undefined,
          variants: [variant],
        });
      }
      continue;
    }

    const allEffort = bucket.items.every((item) => item.parsed.variantKind === "effort");
    const variants: ModelPickerVariant[] = bucket.items
      .map(({ entry, parsed }, idx) => {
        const rawVar = parsed.rawVariant ?? "standard";
        const variantKey = parsed.variantKey ?? "standard";
        const { badge, info } = extractModelBadgeAndInfo(
          { badge: entry.badge, description: entry.description, familyName: bucket.familyName },
          locale,
        );
        return {
          rank: allEffort ? variantSortRank(variantKey, idx) : idx,
          variant: {
            value: entry.value,
            rawLabel: entry.label,
            variantLabel: formatModelVariantLabel(rawVar, bucket.familyName, locale),
            variantKey,
            badge,
            info,
            isDefault: Boolean(entry.isDefault),
            isCurrent: entry.value === currentValue,
          },
        };
      })
      .sort((a, b) => a.rank - b.rank)
      .map((item) => item.variant);

    const activeVariant = pickPreferredVariant(variants, bucket.familyName);
    const isCurrent = variants.some((v) => v.isCurrent);
    const familyBadge = activeVariant.badge ?? variants.find((v) => v.badge)?.badge;
    const familyInfo = activeVariant.info ?? variants.find((v) => v.info)?.info;
    const leadEntry = bucket.items[0]!.entry;

    result.push({
      id: `family:${bucket.key}`,
      familyName: bucket.familyName,
      vendor: resolveModelVendor(leadEntry, fallbackAgent),
      badge: familyBadge,
      info: familyInfo,
      isCurrent,
      hasSubmenu: true,
      activeVariant,
      inlineVariantLabel: activeVariant.variantLabel,
      variants,
    });
  }

  return result;
}

/**
 * Formats the compact composer trigger button (`[✦] Gemini Neon  极高  ⌄`) from the active model
 * entry, stripping clunky English parentheses into a clean inline variant suffix.
 */
export function formatModelTriggerDisplay(
  entry: { value?: string; label?: string; name?: string; group?: string } | undefined,
  fallbackLabel: string,
  fallbackAgent: string | undefined,
  locale: Locale = "zh",
): FormattedModelTrigger {
  const raw = entry?.label ?? entry?.name ?? fallbackLabel;
  const display = displayModelName(raw || fallbackLabel);
  const parsed = parseModelVariantName(display);
  const vendor = resolveModelVendor(
    { value: entry?.value, label: display, group: entry?.group },
    fallbackAgent,
  );
  if (!parsed.rawVariant) {
    return { vendor, primaryLabel: display };
  }
  return {
    vendor,
    primaryLabel: parsed.familyName,
    variantLabel: formatModelVariantLabel(parsed.rawVariant, parsed.familyName, locale),
  };
}

/** Formats remaining quota percentage cleanly (`剩余 65%` / `65% left` / `残り 65%`). */
export function formatQuotaRemaining(fraction: number, locale: Locale = "zh"): string {
  const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  if (locale === "zh") return `剩余 ${pct}%`;
  if (locale === "ja") return `残り ${pct}%`;
  return `${pct}% left`;
}

/** Visual severity tone for a quota window (`ok` > 20%, `warning` <= 20%, `danger` <= 5%). */
export function quotaWindowTone(fraction: number): "ok" | "warning" | "danger" {
  const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  if (pct <= 5) return "danger";
  if (pct <= 20) return "warning";
  return "ok";
}

/** Formats a quota window reset countdown (e.g. `"Resets in 4d 21h"`, `"Resets in 46m"`). */
export function formatQuotaResetCountdown(
  resetAt: ModelQuotaWindow["resetAt"],
  locale: Locale = "zh",
  nowMs = Date.now(),
): string | undefined {
  if (resetAt === undefined) return undefined;
  const targetMs = typeof resetAt === "number" ? resetAt : Date.parse(resetAt);
  if (!Number.isFinite(targetMs)) {
    return typeof resetAt === "string" && resetAt.trim() ? resetAt.trim() : undefined;
  }
  const diffMs = targetMs - nowMs;
  if (diffMs <= 60_000) {
    if (locale === "zh") return "即将重置";
    if (locale === "ja") return "まもなくリセット";
    return "Resets soon";
  }
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  let duration: string;
  if (days > 0) {
    duration = hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  } else if (hours > 0) {
    duration = minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  } else {
    duration = `${minutes}m`;
  }
  if (locale === "ja") return `${duration} 後にリセット`;
  return `Resets in ${duration}`;
}

/** One-line quota summary useful on compact mobile menus (`Gemini 65% · Claude 3%`). */
export function formatCompactQuotaSummary(
  quotas: readonly ModelQuotaGroup[] | undefined,
  locale: Locale = "zh",
): string | undefined {
  if (!quotas || quotas.length === 0) return undefined;
  const parts = quotas
    .map((group) => {
      const lowest = group.windows.reduce<ModelQuotaWindow | undefined>(
        (min, win) => (!min || win.remainingFraction < min.remainingFraction ? win : min),
        undefined,
      );
      if (!lowest) return undefined;
      const shortName = group.label.split(/\s+/)[0] ?? group.label;
      return `${shortName} ${Math.round(lowest.remainingFraction * 100)}%`;
    })
    .filter((p): p is string => Boolean(p));
  if (parts.length === 0) return undefined;
  return parts.join(locale === "zh" ? " · " : " · ");
}

/** Concise relative age label for a cached model/quota snapshot (e.g. `"5 分钟前"` / `"5m ago"` / `"5分前"`). */
export function formatCachedSnapshotAge(
  cachedAt: number | undefined,
  locale: Locale = "zh",
  nowMs = Date.now(),
): string | undefined {
  if (typeof cachedAt !== "number" || !Number.isFinite(cachedAt) || cachedAt <= 0) return undefined;
  const diffMs = Math.max(0, nowMs - cachedAt);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) {
    if (locale === "zh") return "刚刚";
    if (locale === "ja") return "たった今";
    return "just now";
  }
  if (minutes < 60) {
    if (locale === "zh") return `${minutes} 分钟前`;
    if (locale === "ja") return `${minutes}分前`;
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    if (locale === "zh") return `${hours} 小时前`;
    if (locale === "ja") return `${hours}時間前`;
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  if (locale === "zh") return `${days} 天前`;
  if (locale === "ja") return `${days}日前`;
  return `${days}d ago`;
}
