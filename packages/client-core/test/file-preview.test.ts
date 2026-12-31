import { describe, expect, it } from "vitest";
import {
  FileChangedWhileReadingError,
  appendFileChunk,
  countTextLines,
  isSameFileRevision,
  readFileAtLine,
  staticHtmlPreview,
  questionPreview,
  type FileReadResult,
  type KnownFileRevision,
} from "../src/index.js";

function makeChunk(overrides: Partial<FileReadResult> = {}): FileReadResult {
  return {
    path: "/work/app.ts",
    kind: "text",
    size: 100,
    modifiedAt: 1_700_000_000,
    truncated: true,
    nextOffset: 50,
    text: "line1\nline2\n",
    ...overrides,
  };
}

describe("file preview revision guard (F1)", () => {
  it("appends consecutive chunks when revision matches and cursor advances", () => {
    const first = makeChunk({ nextOffset: 50, text: "a\nb\n" });
    const second = makeChunk({ truncated: false, nextOffset: undefined, text: "c\nd" });
    expect(isSameFileRevision(first, second)).toBe(true);

    const merged = appendFileChunk(first, second, 50);
    expect(merged.text).toBe("a\nb\nc\nd");
    expect(merged.truncated).toBe(false);
  });

  it("throws FileChangedWhileReadingError on size, modifiedAt, path, kind, or stalled cursor drift", () => {
    const base = makeChunk({ size: 100, modifiedAt: 1000, nextOffset: 50 });

    // modifiedAt drift
    expect(() =>
      appendFileChunk(base, makeChunk({ modifiedAt: 2000, truncated: false, nextOffset: undefined }), 50),
    ).toThrow(FileChangedWhileReadingError);

    // size drift
    expect(() =>
      appendFileChunk(base, makeChunk({ size: 105, truncated: false, nextOffset: undefined }), 50),
    ).toThrow(FileChangedWhileReadingError);

    // path drift
    expect(() =>
      appendFileChunk(base, makeChunk({ path: "/work/other.ts", truncated: false, nextOffset: undefined }), 50),
    ).toThrow(FileChangedWhileReadingError);

    // non-advancing cursor
    expect(() => appendFileChunk(base, makeChunk({ truncated: true, nextOffset: 50 }), 50)).toThrow(
      FileChangedWhileReadingError,
    );

    // unexpected offset mismatch
    expect(() =>
      appendFileChunk(base, makeChunk({ truncated: false, nextOffset: undefined }), 40),
    ).toThrow(FileChangedWhileReadingError);
  });

  it("readFileAtLine loads until target line and cleanly restarts from offset 0 when maxRestarts > 0", async () => {
    let calls = 0;
    const readWithMidMutation = async (offset?: number): Promise<FileReadResult> => {
      calls += 1;
      if (calls === 1) {
        return makeChunk({ modifiedAt: 1000, nextOffset: 10, truncated: true, text: "1\n2\n" });
      }
      if (calls === 2) {
        // File mutated on disk before chunk 2!
        expect(offset).toBe(10);
        return makeChunk({ modifiedAt: 2000, nextOffset: undefined, truncated: false, text: "3\n4\n" });
      }
      if (calls === 3) {
        // Clean restart from offset 0
        expect(offset).toBeUndefined();
        return makeChunk({ modifiedAt: 2000, nextOffset: 10, truncated: true, text: "v2-1\nv2-2\n" });
      }
      expect(offset).toBe(10);
      return makeChunk({ modifiedAt: 2000, nextOffset: undefined, truncated: false, text: "v2-3\nv2-4\nv2-5" });
    };

    // With maxRestarts: 0 (default), fails fast instead of returning mixed-version text
    calls = 0;
    await expect(readFileAtLine(readWithMidMutation, 4)).rejects.toThrow(FileChangedWhileReadingError);

    // With maxRestarts: 1, cleanly restarts and returns consistent v2 text
    calls = 0;
    const consistent = await readFileAtLine(readWithMidMutation, 4, { maxRestarts: 1 });
    expect(consistent.modifiedAt).toBe(2000);
    expect(consistent.text).toBe("v2-1\nv2-2\nv2-3\nv2-4\nv2-5");
  });

  it("reuses cached chunk 0 on unchanged:true and continues fetching deeper chunks when needed", async () => {
    expect(countTextLines("")).toBe(0);
    expect(countTextLines("a\nb\nc")).toBe(3);

    const cached = makeChunk({
      size: 200,
      modifiedAt: 5000,
      truncated: true,
      nextOffset: 50,
      text: "l1\nl2\n",
    });
    const seenCalls: Array<{ offset?: number; known?: KnownFileRevision }> = [];
    const reader = async (offset?: number, known?: KnownFileRevision): Promise<FileReadResult> => {
      seenCalls.push({ offset, known });
      if (offset === undefined) {
        return {
          path: cached.path,
          kind: "text",
          size: cached.size,
          modifiedAt: cached.modifiedAt,
          truncated: false,
          unchanged: true,
        };
      }
      return makeChunk({
        size: 200,
        modifiedAt: 5000,
        truncated: false,
        nextOffset: undefined,
        text: "l3\nl4\nl5",
      });
    };

    // Target line 2 is already in cached chunk 0 -> 1 lightweight stat RPC, 0 payload transfer!
    const fast = await readFileAtLine(reader, 2, { cached });
    expect(fast).toBe(cached);
    expect(seenCalls).toEqual([{ offset: undefined, known: { size: 200, modifiedAt: 5000 } }]);

    // Target line 5 is beyond cached chunk 0 -> reuses chunk 0 and fetches only offset 50!
    seenCalls.length = 0;
    const extended = await readFileAtLine(reader, 5, { cached });
    expect(extended.text).toBe("l1\nl2\nl3\nl4\nl5");
    expect(seenCalls).toEqual([
      { offset: undefined, known: { size: 200, modifiedAt: 5000 } },
      { offset: 50, known: { size: 200, modifiedAt: 5000 } },
    ]);
  });

  it("keeps option mockups inert and preserves the spacing of text previews", () => {
    const input = '<div style="padding:8px;background:url(https://example.org)" onclick="run()">' +
      '<a href="https://example.org">Choose</a><script>run()</script><iframe src="https://example.org"></iframe></div>';
    const page = questionPreview(input, "dark").html;
    expect(page).toContain('<div style="padding:8px">Choose</div>');
    expect(page).not.toMatch(/run\(|example\.org|<iframe|<script/);
    expect(staticHtmlPreview(input)).toContain("<div>Choose</div>");
    expect(questionPreview("```txt\n   +--+\n   |  |\n```", "dark").text).toBe("   +--+\n   |  |");
  });

  it("staticHtmlPreview emits explicit dark/light surfaces so dark-mode WebViews never flash white", () => {
    const auto = staticHtmlPreview("<p>Hello</p>");
    expect(auto).toContain("@media(prefers-color-scheme:dark){html,body{background:#000;color:#f3f3f6}}");
    const dark = staticHtmlPreview("<p>Hello</p>", "dark");
    expect(dark).toContain(":root{color-scheme:dark}html,body{background:#000;color:#f3f3f6}");
    const light = staticHtmlPreview("<p>Hello</p>", "light");
    expect(light).toContain(":root{color-scheme:light}html,body{background:#fff;color:#101014}");
  });
});
