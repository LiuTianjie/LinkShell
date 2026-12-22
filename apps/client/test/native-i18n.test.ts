import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// What the Watch, its complications, the Live Activity and the native modules write themselves goes
// through one per-target language table: `watchText` / `appText` / `screenText` / `language.pick`
// in Swift, `AppLanguage.text` / `ScreenText.text` in Kotlin, `moduleText` in the module's JS. A
// Chinese literal outside those is text English and Japanese users would see untranslated.
const ROOT = resolve(import.meta.dirname, "..");
const CJK = /[\u3040-\u30ff\u4e00-\u9fff]/;

const ALLOWED: ReadonlyArray<[file: string, pattern: RegExp, reason: string]> = [
  ["plugins/watch/WatchModels.swift", /^你$/, "matched, not shown: how rows from older phones say they are the user's"],
  ["plugins/watch/WatchSnapshotBuilder.swift", /^(正在执行|実行中): $/, "matched, not shown: a sub-agent step in any language"],
  ["plugins/live-activity/LiveActivityActionIntent.swift", /./, "App Intent metadata: extracted at build time from literals, never shown (not discoverable)"],
  ["plugins/live-activity/LiveActivityBrowseIntent.swift", /./, "App Intent metadata: extracted at build time from literals, never shown (not discoverable)"],
  ["modules/link-screen/ios/LinkScreenModule.swift", /^(屏幕画面被另一台设备接手了|长时间没有操作，画面已断开)$/, "the host's words, compared by the app and shown in its language"],
  ["modules/link-screen/android/src/main/java/expo/modules/linkscreen/LinkScreenView.kt", /^(屏幕画面被另一台设备接手了|长时间没有操作，画面已断开)$/, "the host's words, compared by the app and shown in its language"],
];

function files(dir: string, pattern: RegExp, deep = false): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return deep ? files(path, pattern, deep) : [];
    return pattern.test(entry.name) ? [path] : [];
  });
}

/** The Swift the Live Activity plugin writes ahead of `LiveActivityViews.swift`. */
function liveActivityPrefix(): string {
  const plugin = readFileSync(join(ROOT, "plugins/with-live-activity.js"), "utf8");
  const match = plugin.match(/const SWIFT_SOURCE_CONTENT = (`[\s\S]*?`)\s*\+\s*fs\.readFileSync/);
  if (!match) throw new Error("SWIFT_SOURCE_CONTENT not found");
  return new Function(`return ${match[1]};`)() as string;
}

interface Literal { value: string; start: number; end: number }

/** Swift/Kotlin/TS string literals outside comments, with `\(…)` interpolations (and their nested literals) kept whole. */
function literals(source: string): Literal[] {
  const out: Literal[] = [];
  let i = 0;
  const readString = (from: number): number => {
    let j = from + 1;
    while (j < source.length && source[j] !== '"') {
      if (source[j] === "\\" && source[j + 1] === "(") {
        let depth = 1;
        j += 2;
        while (j < source.length && depth > 0) {
          if (source[j] === '"') j = readString(j);
          else {
            if (source[j] === "(") depth += 1;
            if (source[j] === ")") depth -= 1;
            j += 1;
          }
        }
        continue;
      }
      j += source[j] === "\\" ? 2 : 1;
    }
    return j + 1;
  };
  while (i < source.length) {
    if (source.startsWith("//", i)) {
      i = source.indexOf("\n", i);
      if (i < 0) break;
    } else if (source.startsWith("/*", i)) {
      i = source.indexOf("*/", i) + 2;
      if (i < 2) break;
    } else if (source.startsWith('#"', i)) {
      // Swift raw strings (regexes): quotes inside don't end them.
      const end = source.indexOf('"#', i + 2) + 2;
      out.push({ value: source.slice(i + 2, end - 2), start: i, end });
      i = end;
    } else if (source.startsWith('"""', i)) {
      i = source.indexOf('"""', i + 3) + 3;
    } else if (source[i] === '"') {
      const end = readString(i);
      out.push({ value: source.slice(i + 1, end - 1), start: i, end });
      i = end;
    } else if (source[i] === "`" || source[i] === "'") {
      // TS template and plain strings in the module's index.tsx.
      const quote = source[i]!;
      let j = i + 1;
      while (j < source.length && source[j] !== quote) j += source[j] === "\\" ? 2 : 1;
      out.push({ value: source.slice(i + 1, j), start: i, end: j + 1 });
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return out;
}

interface Triplet { zh: string; en: string; ja: string; at: number }

/** `zh: "…", en: "…", ja: "…"` (Swift and TS) and `.text(context, "…", "…", "…")` (Kotlin). */
function triplets(source: string, list: Literal[]): { found: Triplet[]; covered: Set<number>; broken: string[] } {
  const found: Triplet[] = [];
  const covered = new Set<number>();
  const broken: string[] = [];
  const before = (literal: Literal, chars = 40) => source.slice(Math.max(0, literal.start - chars), literal.start);
  for (let k = 0; k < list.length; k += 1) {
    const lit = list[k]!;
    if (/zh:\s*$/.test(before(lit))) {
      const en = list[k + 1], ja = list[k + 2];
      if (!en || !ja || !/^,\s*en:\s*$/.test(source.slice(lit.end, en.start)) || !/^,\s*ja:\s*$/.test(source.slice(en.end, ja.start))) {
        broken.push(lit.value);
        continue;
      }
      found.push({ zh: lit.value, en: en.value, ja: ja.value, at: lit.start });
      [k, k + 1, k + 2].forEach((index) => covered.add(index));
    } else if (/\.text\(\s*\w+,\s*$/.test(before(lit))) {
      const en = list[k + 1], ja = list[k + 2];
      if (!en || !ja || !/^,\s*$/.test(source.slice(lit.end, en.start)) || !/^,\s*$/.test(source.slice(en.end, ja.start))) {
        broken.push(lit.value);
        continue;
      }
      found.push({ zh: lit.value, en: en.value, ja: ja.value, at: lit.start });
      [k, k + 1, k + 2].forEach((index) => covered.add(index));
    }
  }
  return { found, covered, broken };
}

const SOURCES: Array<{ file: string; text: string }> = [
  ...files("plugins/watch", /\.swift$/),
  ...files("plugins/live-activity", /\.swift$/),
  ...files("modules/link-layout/ios", /\.swift$/),
  ...files("modules/link-screen/ios", /\.swift$/),
  ...files("modules/link-layout/android/src/main/java", /\.kt$/, true),
  ...files("modules/link-screen/android/src/main/java", /\.kt$/, true),
  "modules/link-layout/index.tsx",
].map((file) => ({ file: relative(ROOT, join(ROOT, file)).split("\\").join("/"), text: readFileSync(join(ROOT, file), "utf8") }))
  .concat([{ file: "plugins/with-live-activity.js (Swift)", text: liveActivityPrefix() }]);

describe("native surfaces speak zh / en / ja", () => {
  const parsed = SOURCES.map(({ file, text }) => {
    const list = literals(text);
    return { file, list, ...triplets(text, list) };
  });

  it("has every language table complete: three non-empty values, English without Chinese", () => {
    const problems: string[] = [];
    let count = 0;
    for (const { file, found, broken } of parsed) {
      for (const value of broken) problems.push(`${file}: incomplete triplet for "${value}"`);
      for (const { zh, en, ja } of found) {
        count += 1;
        if (!zh.trim() || !en.trim() || !ja.trim()) problems.push(`${file}: empty translation of "${zh}"`);
        if (CJK.test(en)) problems.push(`${file}: English of "${zh}" is "${en}"`);
        if (zh !== "，" && zh !== "、" && en === zh && CJK.test(zh)) problems.push(`${file}: "${zh}" untranslated`);
      }
    }
    expect(problems).toEqual([]);
    // The Watch app alone has a few hundred; a parser that finds none is broken, not the sources clean.
    expect(count).toBeGreaterThan(400);
  });

  it("has no Chinese literal outside a table", () => {
    const found: string[] = [];
    for (const { file, list, covered } of parsed) {
      list.forEach((literal, index) => {
        if (covered.has(index) || !CJK.test(literal.value)) return;
        if (ALLOWED.some(([scope, pattern]) => scope === file && pattern.test(literal.value))) return;
        found.push(`${file}: "${literal.value.slice(0, 60)}"`);
      });
    }
    expect(found).toEqual([]);
  });

  it("chooses the language the same way in every Swift target", () => {
    for (const file of ["plugins/watch/WatchLanguage.swift", "modules/link-layout/ios/AppLanguage.swift", "modules/link-screen/ios/ScreenText.swift"]) {
      const source = readFileSync(join(ROOT, file), "utf8");
      // One stored key for the app's choice, written by LinkLayout (phone) or the snapshot (Watch).
      expect(source, file).toContain('"LinkShellAppLanguage"');
      expect(source, file).toMatch(/hasPrefix\("zh"\)[\s\S]*hasPrefix\("ja"\)[\s\S]*\.en/);
    }
  });
});

describe.skipIf(process.platform !== "darwin")("Watch bubbles", () => {
  it("place a row by its role, and by the Chinese title when an older phone sent none", () => {
    const dir = mkdtempSync(join(tmpdir(), "linkshell-watch-role-"));
    try {
      const watch = join(ROOT, "plugins/watch");
      const models = readFileSync(join(watch, "WatchModels.swift"), "utf8")
        .split("public struct WatchQuickPrompt")[0]!
        .replace("import SwiftUI\n", "")
        .replace("import UIKit\n", "");
      writeFileSync(join(dir, "Models.swift"), models);
      writeFileSync(join(dir, "main.swift"), String.raw`import Foundation
func item(_ json: String) -> WatchTimelineItem { try! JSONDecoder().decode(WatchTimelineItem.self, from: Data(json.utf8)) }
let cases: [(String, Bool)] = [
  (#"{"id":"1","kind":"image","role":"user","title":"You · Images (1)","text":"x"}"#, true),
  (#"{"id":"2","kind":"image","role":"agent","title":"你 · 附图(1)","text":"x"}"#, false),
  (#"{"id":"3","kind":"image","title":"你 · 附图(1)","text":"x"}"#, true),
  (#"{"id":"4","kind":"image","title":"Agent · 附图(1)","text":"x"}"#, false),
  (#"{"id":"5","kind":"image","title":"You · Images (1)","text":"x"}"#, false),
]
for (json, expected) in cases where item(json).isFromUser != expected { print("wrong: \(json)"); exit(1) }
let snapshot = try! JSONDecoder().decode(WatchSnapshot.self, from: Data(#"{"version":1,"generatedAt":1,"computerKey":"k","computerName":"Mac","online":true,"statusLabel":"s","waitingCount":0,"runningCount":0,"failedCount":0,"completedCount":0,"computers":[],"sessions":[],"terminals":[],"locale":"ja"}"#.utf8))
if snapshot.locale != "ja" { print("locale lost"); exit(1) }
print("roles passed")
`);
      const binary = join(dir, "roles");
      execFileSync("xcrun", ["swiftc", join(watch, "WatchLanguage.swift"), join(dir, "Models.swift"), join(dir, "main.swift"), "-o", binary], { stdio: "pipe" });
      expect(execFileSync(binary, { encoding: "utf8" })).toContain("roles passed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
