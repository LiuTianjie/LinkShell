import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// Chinese is the source language, so a Chinese literal outside a `{ zh, en, ja }` triplet is text
// English and Japanese users would see untranslated. The exceptions below are not shown as written.
const SRC = join(__dirname, "../src");
const CJK = /[\u3040-\u30ff\u4e00-\u9fff]/;

const ALLOWED: ReadonlyArray<[file: string, pattern: RegExp]> = [
  // Already localized: locale ternaries and per-language tables.
  ["*", /locale === "(?:zh|ja|en)"/],
  ["*", /\b(?:zh|ja):/],
  ["screens/home-screen.tsx", /^\s*(?:need|fail|run|pin|term|snooze|found|archived): "/],
  ["screens/changes-screen.tsx", /以下の行単位|请根据以下行级/],
  ["components/markdown.tsx", /\b(?:label|pluralLabels): /],
  ["lib/coding-ux.ts", /任务执行出错|エラーが発生しました|本轮任务已完成|現在のターンが完了しました/],
  ["lib/live-hud-model.ts", /\bpick\("/],
  // Host- or gateway-worded text that is matched, not shown.
  ["screens/session-screen.tsx", /分叉并继续\|独占打开/],
  ["screens/screen-screen.tsx", /未配置\.\*/],
  ["components/connection-banner.tsx", /"连接已断开": DISCONNECTED|\/\^请求超时|连接已断开\|正在重新连接|重新配对\|没有权限连接/],
  ["components/timeline/tool-call.tsx", /ended === "成功"/],
  ["lib/client.tsx", /连接已断开\|电脑不在线/],
  ["lib/screen-playback.ts", /text\.startsWith\("正在"\) && text !== "屏幕已暂停"/],
  ["lib/screen-session.tsx", /^(?:export )?const SCREEN_(?:TAKEN|IDLE) = /],
  // Kept so stored snippets and searches written in Chinese keep matching.
  ["lib/terminal-snippets.ts", /^const CLEAR_LABEL = /],
  ["lib/search.ts", /"终端"/],
  // Native surfaces (Watch, Live Activity, native modules) have their own check: native-i18n.test.ts.
  // Never shown: passed to a check that ignores it.
  ["components/notification-action-sync.tsx", /"允许" : "拒绝"/],
  // Development builds only.
  ["components/voice-input-bar.tsx", /^\s*"[^"]*",$|模拟语音/],
  ["lib/computers.ts", /"本机开发"/],
  ["lib/client.tsx", /"本机开发"/],
];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "dev" ? [] : sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

function code(line: string): string {
  if (/^\s*(?:\/\/|\*|\/\*|\{\/\*)/.test(line)) return "";
  return line.replace(/\{?\/\*.*?\*\/\}?/g, "").replace(/\s\/\/\s.*$/, "");
}

describe("phone UI text goes through the locale", () => {
  const files = sources(SRC).map((path) => ({ file: relative(SRC, path).split("\\").join("/"), text: readFileSync(path, "utf8") }));

  it("has no Chinese literal outside a zh/en/ja triplet", () => {
    const found: string[] = [];
    for (const { file, text } of files) {
      text.split("\n").forEach((raw, index) => {
        const line = code(raw);
        if (!CJK.test(line)) return;
        if (ALLOWED.some(([scope, pattern]) => (scope === "*" || scope === file) && pattern.test(line))) return;
        found.push(`${file}:${index + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    expect(found).toEqual([]);
  });

  it("has no empty translation in a triplet", () => {
    const empty: string[] = [];
    for (const { file, text } of files) {
      for (const match of text.matchAll(/\b(?:zh|en|ja):\s*(?:""|''|``)/g)) {
        empty.push(`${file}:${text.slice(0, match.index).split("\n").length}`);
      }
    }
    expect(empty).toEqual([]);
  });
});
