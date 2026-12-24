import { describe, expect, it } from "vitest";
import {
  computeHunkInlineDiffs,
  computeHunksInlineDiffs,
  computeInlineDiffRanges,
  diffLines,
  hunks,
  overlayInlineDiffOnTokens,
  splitDiffDisplayPath,
  type InlineDiffRange,
  type StyledTokenSlice,
} from "../src/core/line-diff";

function extractRanges(text: string, ranges: readonly InlineDiffRange[]): string[] {
  return ranges.map((r) => text.slice(r.start, r.end));
}

describe("computeInlineDiffRanges", () => {
  it("highlights single-word identifier and literal edits on clean token boundaries", () => {
    const oldLine = "const userName = getUser(id);";
    const newLine = "const userEmail = getUser(id);";
    const res = computeInlineDiffRanges(oldLine, newLine);

    expect(extractRanges(oldLine, res.oldSpans)).toEqual(["userName"]);
    expect(extractRanges(newLine, res.newSpans)).toEqual(["userEmail"]);

    const numOld = "const count = 1;";
    const numNew = "const count = 2;";
    const numRes = computeInlineDiffRanges(numOld, numNew);
    expect(extractRanges(numOld, numRes.oldSpans)).toEqual(["1"]);
    expect(extractRanges(numNew, numRes.newSpans)).toEqual(["2"]);
  });

  it("highlights multiple disjoint word edits and merges adjacent changed tokens", () => {
    const oldLine = "const res = computeAlpha(first, second);";
    const newLine = "const res = computeBeta(first, third);";
    const res = computeInlineDiffRanges(oldLine, newLine);

    expect(extractRanges(oldLine, res.oldSpans)).toEqual(["computeAlpha", "second"]);
    expect(extractRanges(newLine, res.newSpans)).toEqual(["computeBeta", "third"]);

    const opOld = "if (ready && enabled) return true;";
    const opNew = "if (ready || enabled) return true;";
    const opRes = computeInlineDiffRanges(opOld, opNew);
    expect(extractRanges(opOld, opRes.oldSpans)).toEqual(["&&"]);
    expect(extractRanges(opNew, opRes.newSpans)).toEqual(["||"]);
  });

  it("handles pure intra-line insertions, deletions, and indentation changes", () => {
    const insOld = "export function render(a: number) {";
    const insNew = "export function render(a: number, b: string) {";
    const insRes = computeInlineDiffRanges(insOld, insNew);
    expect(insRes.oldSpans).toEqual([]);
    expect(extractRanges(insNew, insRes.newSpans)).toEqual([", b: string"]);

    const delOld = "return items.filter(Boolean).map(toNode);";
    const delNew = "return items.map(toNode);";
    const delRes = computeInlineDiffRanges(delOld, delNew);
    expect(extractRanges(delOld, delRes.oldSpans)).toEqual(["filter(Boolean)."]);
    expect(delRes.newSpans).toEqual([]);

    const indOld = "  const value = 42;";
    const indNew = "    const value = 42;";
    const indRes = computeInlineDiffRanges(indOld, indNew);
    expect(indRes.oldSpans).toEqual([]);
    expect(extractRanges(indNew, indRes.newSpans)).toEqual(["  "]);
  });

  it("returns empty ranges for identical, empty, oversized, or dissimilar lines (even deeply indented)", () => {
    expect(computeInlineDiffRanges("same line", "same line")).toEqual({
      oldSpans: [],
      newSpans: [],
    });
    expect(computeInlineDiffRanges("", "added line")).toEqual({
      oldSpans: [],
      newSpans: [],
    });
    expect(computeInlineDiffRanges("removed line", "")).toEqual({
      oldSpans: [],
      newSpans: [],
    });
    expect(computeInlineDiffRanges("   ", "     ")).toEqual({
      oldSpans: [],
      newSpans: [],
    });

    // Wholesale rewrite (< 30% similarity)
    expect(
      computeInlineDiffRanges(
        "import React from 'react';",
        "export default function App() {",
      ),
    ).toEqual({ oldSpans: [], newSpans: [] });

    // Deeply indented wholesale rewrite: leading spaces must not inflate similarity!
    expect(
      computeInlineDiffRanges(
        "                        const alpha = computeTotal(items);",
        "                        return renderSummary(result);",
      ),
    ).toEqual({ oldSpans: [], newSpans: [] });

    // > 500 char guard
    const longPrefix = "a".repeat(505);
    expect(
      computeInlineDiffRanges(`${longPrefix}1`, `${longPrefix}2`),
    ).toEqual({ oldSpans: [], newSpans: [] });
  });

  it("handles CJK, Japanese Kana, accented Latin, and astral emoji without splitting surrogate pairs", () => {
    const zhOld = "const label = '发送消息给代理';";
    const zhNew = "const label = '发送评论给代理';";
    const zhRes = computeInlineDiffRanges(zhOld, zhNew);
    expect(extractRanges(zhOld, zhRes.oldSpans)).toEqual(["消息"]);
    expect(extractRanges(zhNew, zhRes.newSpans)).toEqual(["评论"]);

    const jaOld = 'const msg = "ファイルを開く";';
    const jaNew = 'const msg = "ファイルを閉じる";';
    const jaRes = computeInlineDiffRanges(jaOld, jaNew);
    expect(extractRanges(jaOld, jaRes.oldSpans)).toEqual(["開く"]);
    expect(extractRanges(jaNew, jaRes.newSpans)).toEqual(["閉じる"]);

    const latinOld = 'const drink = "café noir";';
    const latinNew = 'const drink = "café blanc";';
    const latinRes = computeInlineDiffRanges(latinOld, latinNew);
    expect(extractRanges(latinOld, latinRes.oldSpans)).toEqual(["noir"]);
    expect(extractRanges(latinNew, latinRes.newSpans)).toEqual(["blanc"]);

    const emojiOld = 'const badge = "🚀 launch";';
    const emojiNew = 'const badge = "✨ launch";';
    const emojiRes = computeInlineDiffRanges(emojiOld, emojiNew);
    expect(extractRanges(emojiOld, emojiRes.oldSpans)).toEqual(["🚀"]);
    expect(extractRanges(emojiNew, emojiRes.newSpans)).toEqual(["✨"]);
  });
});

describe("computeHunkInlineDiffs & computeHunksInlineDiffs", () => {
  it("pairs adjacent del/add runs up to min(del, add) and leaves context and unmatched lines untouched", () => {
    const lines = diffLines(
      "const header = true;\nconst count = 1;\nconst oldOnly = true;\nconst footer = true;\n",
      "const header = true;\nconst count = 2;\nconst footer = true;\n",
    );
    const hunkList = hunks(lines, 3);
    const map = computeHunksInlineDiffs(hunkList);

    const sameLines = lines.filter((l) => l.kind === "same");
    for (const s of sameLines) {
      expect(map.has(s)).toBe(false);
    }

    const delCount = lines.find((l) => l.kind === "del" && l.text.includes("count"))!;
    const addCount = lines.find((l) => l.kind === "add" && l.text.includes("count"))!;
    const delExtra = lines.find((l) => l.kind === "del" && l.text.includes("oldOnly"))!;

    expect(extractRanges(delCount.text, map.get(delCount) ?? [])).toEqual(["1"]);
    expect(extractRanges(addCount.text, map.get(addCount) ?? [])).toEqual(["2"]);
    expect(map.has(delExtra)).toBe(false);
  });

  it("handles standalone computeHunkInlineDiffs across multiple del/add runs", () => {
    const lines = diffLines(
      "alpha(1)\nbeta(2)\nkeep()\ngamma(3)\n",
      "alpha(9)\nbeta(2)\nkeep()\ngamma(8)\n",
    );
    const map = computeHunkInlineDiffs(lines);
    const dels = lines.filter((l) => l.kind === "del");
    const adds = lines.filter((l) => l.kind === "add");
    expect(dels).toHaveLength(2);
    expect(adds).toHaveLength(2);
    expect(extractRanges(dels[0]!.text, map.get(dels[0]!) ?? [])).toEqual(["1"]);
    expect(extractRanges(adds[0]!.text, map.get(adds[0]!) ?? [])).toEqual(["9"]);
    expect(extractRanges(dels[1]!.text, map.get(dels[1]!) ?? [])).toEqual(["3"]);
    expect(extractRanges(adds[1]!.text, map.get(adds[1]!) ?? [])).toEqual(["8"]);
  });
});

describe("overlayInlineDiffOnTokens", () => {
  it("splits Shiki syntax tokens at mid-token boundaries while preserving token colors", () => {
    const text = "const msg = 'hello old world';";
    const shikiTokens: StyledTokenSlice[] = [
      { content: "const", color: "var(--code-token-keyword)" },
      { content: " msg = " },
      { content: "'hello old world'", color: "var(--code-token-string)" },
      { content: ";" },
    ];
    const start = text.indexOf("old");
    const segments = overlayInlineDiffOnTokens(text, shikiTokens, [
      { start, end: start + 3 },
    ]);

    expect(segments).toEqual([
      {
        changed: false,
        tokens: [
          { content: "const", color: "var(--code-token-keyword)" },
          { content: " msg = " },
          { content: "'hello ", color: "var(--code-token-string)" },
        ],
      },
      {
        changed: true,
        tokens: [{ content: "old", color: "var(--code-token-string)" }],
      },
      {
        changed: false,
        tokens: [
          { content: " world'", color: "var(--code-token-string)" },
          { content: ";" },
        ],
      },
    ]);
  });

  it("groups multi-token changed spans into one segment without losing per-token colors", () => {
    const text = "return foo(bar);";
    const shikiTokens: StyledTokenSlice[] = [
      { content: "return", color: "var(--code-token-keyword)" },
      { content: " " },
      { content: "foo", color: "var(--code-token-function)" },
      { content: "(" },
      { content: "bar", color: "var(--code-token-parameter)" },
      { content: ");" },
    ];
    const start = text.indexOf("foo");
    const end = text.indexOf(");");
    const segments = overlayInlineDiffOnTokens(text, shikiTokens, [{ start, end }]);

    expect(segments).toHaveLength(3);
    expect(segments[1]).toEqual({
      changed: true,
      tokens: [
        { content: "foo", color: "var(--code-token-function)" },
        { content: "(" },
        { content: "bar", color: "var(--code-token-parameter)" },
      ],
    });
    const reconstructed = segments
      .flatMap((seg) => seg.tokens.map((t) => t.content))
      .join("");
    expect(reconstructed).toBe(text);
  });

  it("falls back safely when tokens are missing, length-mismatched, or ranges overlap", () => {
    const plain = overlayInlineDiffOnTokens("abc def", undefined, [
      { start: 4, end: 7 },
      { start: 5, end: 99 },
    ]);
    expect(plain).toEqual([
      { changed: false, tokens: [{ content: "abc " }] },
      { changed: true, tokens: [{ content: "def" }] },
    ]);

    const mismatched = overlayInlineDiffOnTokens(
      "const a = 1;",
      [{ content: "stale", color: "red" }],
      [{ start: 10, end: 11 }],
    );
    expect(mismatched).toEqual([
      { changed: false, tokens: [{ content: "const a = " }] },
      { changed: true, tokens: [{ content: "1" }] },
      { changed: false, tokens: [{ content: ";" }] },
    ]);
  });
});

describe("splitDiffDisplayPath", () => {
  it("splits relative paths cleanly into basename and parentDir", () => {
    expect(splitDiffDisplayPath("apps/desktop-ui/src/App.tsx")).toEqual({
      basename: "App.tsx",
      parentDir: "apps/desktop-ui/src",
    });
    expect(splitDiffDisplayPath("README.md")).toEqual({
      basename: "README.md",
      parentDir: "",
    });
    expect(splitDiffDisplayPath("src\\core\\line-diff.ts")).toEqual({
      basename: "line-diff.ts",
      parentDir: "src/core",
    });
  });
});
