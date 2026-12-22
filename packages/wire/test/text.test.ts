import { describe, expect, it } from "vitest";
import {
  buildLiveActivitySnapshot,
  liveActivityActions,
  liveActivityPushToStartSchema,
  liveActivitySubscriptionSchema,
  permissionChoices,
  terminalState,
  type AttentionPhase,
} from "../src/live-activity.js";
import type { PermissionOption, SessionSummary } from "../src/model.js";
import { liveActivityStartText, pickText, textLocale, WIRE_TEXT, type LocalizedText, type TextLocale } from "../src/text.js";
import { buildWatchSnapshot, watchQuickPrompts, watchSnapshotSchema } from "../src/watch.js";

const LOCALES: TextLocale[] = ["zh", "en", "ja"];
const PHASES: AttentionPhase[] = ["waiting_for_approval", "waiting_for_input", "failed", "running", "starting", "completed", "stale"];

function entries(table: object, prefix = ""): Array<[string, LocalizedText]> {
  return Object.entries(table).flatMap(([key, value]): Array<[string, LocalizedText]> => {
    const name = `${prefix}${key}`;
    if (typeof value === "function") return [[name, (value as (arg: never) => LocalizedText)(2 as never)]];
    if ("zh" in value && typeof value.zh === "string") return [[name, value as LocalizedText]];
    return entries(value, `${name}.`);
  });
}

const session = (overrides: Partial<SessionSummary>): SessionSummary => ({
  id: "s1", nativeId: "s1", agent: "codex", cwd: "/repo", state: "idle", title: "Fix it",
  archived: false, createdAt: 1, updatedAt: 2, lastSeq: 1, pendingPermissions: 0, ...overrides,
});

describe("the shared push, Live Activity and Watch text table", () => {
  it("says every entry in all three languages", () => {
    const all = [
      ...entries(WIRE_TEXT),
      ...PHASES.flatMap((phase) => entries(liveActivityStartText(phase), `${phase}.`)),
      ...watchQuickPrompts("zh").map((prompt, index): [string, LocalizedText] => [
        `prompt.${prompt.id}`,
        { zh: prompt.prompt, en: watchQuickPrompts("en")[index]!.prompt, ja: watchQuickPrompts("ja")[index]!.prompt },
      ]),
    ];
    expect(all.length).toBeGreaterThan(60);
    for (const [name, text] of all) {
      for (const locale of LOCALES) expect(text[locale]?.trim(), `${name}.${locale}`).toBeTruthy();
      // An untranslated copy would show Chinese to everyone else.
      expect(text.en, name).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it("keeps Chinese, and an unknown or missing language, exactly as before", () => {
    expect(pickText(undefined, WIRE_TEXT.untitledSession)).toBe("新会话");
    expect(textLocale(undefined)).toBe("zh");
    expect(textLocale("fr")).toBe("zh");
    const snapshot = buildWatchSnapshot("Mac", [session({ state: "waiting", pendingPermissions: 1 })], [], true, {});
    expect(snapshot.statusLabel).toBe("1 项等待你的确认");
    expect(snapshot).not.toHaveProperty("locale");
  });

  it("writes the Watch snapshot and the Live Activity in the chosen language", () => {
    const waiting = session({ state: "waiting", pendingPermissions: 1, title: "" });
    expect(buildWatchSnapshot("Mac", [waiting], [], true, { locale: "en" }).statusLabel).toBe("1 waiting for you");
    expect(buildWatchSnapshot("Mac", [waiting], [], true, { locale: "ja" }).statusLabel).toBe("確認待ち 1 件");
    expect(buildWatchSnapshot("Mac", [waiting], [], true, { locale: "ja" }).locale).toBe("ja");
    const card = buildLiveActivitySnapshot("Mac", [waiting], [], true, "relay:mac", {}, "en");
    expect(card.title).toBe("Untitled Session");
    expect(card.subtitle).toBe("Needs your approval");
    expect(terminalState({ id: "t", title: "make", cwd: "/", cols: 80, rows: 24, createdAt: 1, activeAt: 1, exitCode: 2 }, "ja").detail)
      .toBe("終了 · コード 2");
  });

  it("keeps every permission button within what a Live Activity shows, in every language", () => {
    const options: PermissionOption[] = [
      { optionId: "accept", name: "Yes", kind: "allow_once" },
      { optionId: "acceptForSession", name: "Always", kind: "allow_always" },
      { optionId: "decline", name: "No", kind: "reject_once" },
      { optionId: "cancel", name: "Stop", kind: "reject_always" },
    ];
    for (const locale of LOCALES) {
      const labels = permissionChoices(options, locale).map((choice) => choice.label);
      expect(labels.every((label) => [...label].length <= 16), labels.join(", ")).toBe(true);
      const pending = session({
        state: "waiting", pendingPermissions: 1,
        permission: { requestId: "r1", title: "Run it?", options },
      } as Partial<SessionSummary>);
      // Only three fit; none was dropped for being too long.
      expect(liveActivityActions(pending, "relay:mac", locale).actions).toHaveLength(3);
    }
    expect(permissionChoices(options, "en").map((choice) => choice.label)).toEqual(["Decline", "Allow", "Allow in Session", "Decline & Stop"]);
  });

  it("accepts a registration with or without a language, and ignores one it doesn't know", () => {
    const base = {
      activityId: "a1", serviceUrl: "https://push.itool.tech", grant: "0".repeat(64),
      expiresAt: Date.now() + 60_000, computerKey: "relay:mac",
    };
    expect(liveActivitySubscriptionSchema.parse(base)).not.toHaveProperty("locale");
    expect(liveActivitySubscriptionSchema.parse({ ...base, locale: "ja" }).locale).toBe("ja");
    expect(liveActivitySubscriptionSchema.parse({ ...base, locale: "ko" }).locale).toBeUndefined();
    const start = { deviceId: "d1", pushToStartToken: "ab", platform: "ios", serviceUrl: base.serviceUrl, grant: base.grant, expiresAt: base.expiresAt, computerKey: base.computerKey };
    expect(liveActivityPushToStartSchema.parse({ ...start, locale: "en" }).locale).toBe("en");
    // An older host's schema, without the field, drops it rather than refusing the call.
    const older = liveActivitySubscriptionSchema.omit({ locale: true });
    expect(older.parse({ ...base, locale: "en" })).not.toHaveProperty("locale");
  });

  it("lets a Watch snapshot carry the phone's language", () => {
    const snapshot = buildWatchSnapshot("Mac", [], [], true, { locale: "en", computerKey: "relay:mac" });
    expect(watchSnapshotSchema.parse(snapshot).locale).toBe("en");
  });
});
