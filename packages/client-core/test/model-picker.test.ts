import { describe, expect, it } from "vitest";
import {
  extractModelBadgeAndInfo,
  formatCachedSnapshotAge,
  formatCompactQuotaSummary,
  formatModelTriggerDisplay,
  formatQuotaRemaining,
  formatQuotaResetCountdown,
  groupModelPickerEntries,
  quotaWindowTone,
  resolveModelVendor,
} from "../src/model-picker.js";

describe("model-picker grouping, vendors, badges, and quotas", () => {
  const antigravityEntries = [
    { value: "MODEL_NEON_LOW", label: "Gemini Neon (Low)", badge: "New" },
    { value: "MODEL_NEON_MEDIUM", label: "Gemini Neon (Medium)", badge: "New" },
    { value: "MODEL_NEON_HIGH", label: "Gemini Neon (High)", badge: "New" },
    { value: "MODEL_NEON_XHIGH", label: "Gemini Neon (XHigh)", badge: "New" },
    { value: "MODEL_CARBON_LOW", label: "Gemini Carbon (Low)" },
    { value: "MODEL_CARBON_MEDIUM", label: "Gemini Carbon (Medium)" },
    { value: "MODEL_CARBON_HIGH", label: "Gemini Carbon (High)" },
    { value: "MODEL_HELIUM_LOW", label: "Gemini Helium (Low)", description: "New" },
    { value: "MODEL_HELIUM_MEDIUM", label: "Gemini Helium (Medium)", description: "New" },
    { value: "MODEL_HYDROGEN_LOW", label: "Gemini Hydrogen (Low)" },
    { value: "MODEL_HYDROGEN_MEDIUM", label: "Gemini Hydrogen (Medium)" },
    { value: "MODEL_HYDROGEN_XHIGH", label: "Gemini Hydrogen (XHigh)" },
    { value: "MODEL_ORCH_NEON", label: "Orchestrator (Neon)", description: "New" },
    { value: "MODEL_ORCH_CARBON", label: "Orchestrator (Carbon)", description: "New" },
    { value: "MODEL_CLAUDE_OPUS_LOW", label: "Claude Opus 5.5 (Low)" },
    { value: "MODEL_CLAUDE_OPUS_MEDIUM", label: "Claude Opus 5.5 (Medium)" },
    { value: "MODEL_CLAUDE_OPUS_HIGH", label: "Claude Opus 5.5 (High)" },
    { value: "MODEL_CLAUDE_SONNET_LOW", label: "Claude Sonnet 5.5 (Low)" },
    { value: "MODEL_CLAUDE_SONNET_MEDIUM", label: "Claude Sonnet 5.5 (Medium)" },
    { value: "MODEL_CLAUDE_SONNET_HIGH", label: "Claude Sonnet 5.5 (High)" },
  ];

  it("collapses 20 flat Antigravity models into 7 clean family rows with vendor icons, inline localized variants, and badges", () => {
    const groups = groupModelPickerEntries(
      antigravityEntries,
      "MODEL_NEON_XHIGH",
      "zh",
      "antigravity",
    );

    expect(groups.map((g) => g.familyName)).toEqual([
      "Gemini Neon",
      "Gemini Carbon",
      "Gemini Helium",
      "Gemini Hydrogen",
      "Orchestrator",
      "Claude Opus 5.5",
      "Claude Sonnet 5.5",
    ]);

    // Active family displays the selected effort ("极高"), vendor "gemini", and inline "新" badge
    expect(groups[0]).toMatchObject({
      vendor: "gemini",
      isCurrent: true,
      hasSubmenu: true,
      inlineVariantLabel: "极高",
      badge: "新",
      info: undefined,
    });
    expect(groups[0]!.variants.map((v) => v.variantLabel)).toEqual(["低", "中", "高", "极高"]);

    // Legacy host sending description: "New" promotes to inline badge with zero extra description line
    expect(groups[2]).toMatchObject({
      familyName: "Gemini Helium",
      badge: "新",
      info: undefined,
      inlineVariantLabel: "中",
    });

    // Orchestrator maps Neon/Carbon to "Gemini Neon" / "Gemini Carbon" and uses "新功能" badge in ZH
    expect(groups[4]).toMatchObject({
      familyName: "Orchestrator",
      vendor: "orchestrator",
      badge: "新功能",
      inlineVariantLabel: "Gemini Neon",
    });
    expect(groups[4]!.variants.map((v) => v.variantLabel)).toEqual(["Gemini Neon", "Gemini Carbon"]);

    // Claude families resolve to "claude" vendor (NOT "antigravity") and preview "中"
    expect(groups[5]).toMatchObject({
      familyName: "Claude Opus 5.5",
      vendor: "claude",
      inlineVariantLabel: "中",
      hasSubmenu: true,
    });
    expect(groups[5]!.variants.map((v) => v.variantLabel)).toEqual(["低", "中", "高"]);
  });

  it("keeps single-variant flat model lists (e.g. Codex) as direct rows without submenus", () => {
    const groups = groupModelPickerEntries(
      [
        { value: "gpt-5.3", label: "GPT-5.3 Codex" },
        { value: "gpt-5.4", label: "GPT-5.4", isDefault: true },
      ],
      "gpt-5.4",
      "zh",
      "codex",
    );
    expect(groups).toHaveLength(2);
    expect(groups.every((g) => !g.hasSubmenu)).toBe(true);
    expect(groups[0]!.vendor).toBe("codex");
    expect(groups[1]!.isCurrent).toBe(true);
  });

  it("formats composer trigger display cleanly without parentheses and detects underlying model vendor", () => {
    expect(
      formatModelTriggerDisplay(
        { value: "MODEL_NEON_XHIGH", label: "Gemini Neon (XHigh)" },
        "Gemini Neon (XHigh)",
        "antigravity",
        "zh",
      ),
    ).toEqual({
      vendor: "gemini",
      primaryLabel: "Gemini Neon",
      variantLabel: "极高",
    });

    expect(
      formatModelTriggerDisplay(
        { value: "MODEL_CLAUDE_OPUS_HIGH", label: "Claude Opus 5.5 (High)" },
        "Claude Opus 5.5 (High)",
        "antigravity",
        "en",
      ),
    ).toEqual({
      vendor: "claude",
      primaryLabel: "Claude Opus 5.5",
      variantLabel: "High",
    });

    expect(resolveModelVendor({ value: "deepseek-r1", label: "DeepSeek R1" }, "opencode")).toBe("deepseek");
  });

  it("separates real info prose from badge tags", () => {
    expect(
      extractModelBadgeAndInfo(
        { badge: "New", description: "Best for deep reasoning and multi-file edits" },
        "zh",
      ),
    ).toEqual({
      badge: "新",
      info: "Best for deep reasoning and multi-file edits",
    });
  });

  it("formats quota remaining percentages, tones, countdowns, and compact summaries", () => {
    const now = Date.UTC(2026, 11, 31, 10, 0, 0);
    expect(formatQuotaRemaining(0.65, "zh")).toBe("剩余 65%");
    expect(formatQuotaRemaining(0.03, "en")).toBe("3% left");
    expect(quotaWindowTone(0.65)).toBe("ok");
    expect(quotaWindowTone(0.15)).toBe("warning");
    expect(quotaWindowTone(0.03)).toBe("danger");

    expect(formatQuotaResetCountdown(now + (4 * 24 + 21) * 3_600_000, "zh", now)).toBe("Resets in 4d 21h");
    expect(formatQuotaResetCountdown(now + 46 * 60_000, "zh", now)).toBe("Resets in 46m");
    expect(formatQuotaResetCountdown(now + 10_000, "zh", now)).toBe("即将重置");

    expect(
      formatCompactQuotaSummary(
        [
          { label: "Gemini Models", windows: [{ label: "Weekly limit", remainingFraction: 0.65 }] },
          { label: "Claude and GPT models", windows: [{ label: "Weekly limit", remainingFraction: 0.03 }] },
        ],
        "zh",
      ),
    ).toBe("Gemini 65% · Claude 3%");

    expect(formatCachedSnapshotAge(now - 20_000, "zh", now)).toBe("刚刚");
    expect(formatCachedSnapshotAge(now - 5 * 60_000, "zh", now)).toBe("5 分钟前");
    expect(formatCachedSnapshotAge(now - 2 * 3_600_000, "zh", now)).toBe("2 小时前");
    expect(formatCachedSnapshotAge(now - 3 * 86_400_000, "zh", now)).toBe("3 天前");
    expect(formatCachedSnapshotAge(now - 5 * 60_000, "en", now)).toBe("5m ago");
    expect(formatCachedSnapshotAge(now - 5 * 60_000, "ja", now)).toBe("5分前");
    expect(formatCachedSnapshotAge(undefined, "zh", now)).toBeUndefined();
  });
});
