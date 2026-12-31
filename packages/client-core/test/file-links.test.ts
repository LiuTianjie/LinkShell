import { describe, expect, it, vi } from "vitest";
import {
  extractNonLineHashFragment,
  HostImageCache,
  isCarouselLanguage,
  isImagePath,
  isImageResource,
  normalizeMarkdownForDisplay,
  parentDirectory,
  parseCarouselSlides,
  parseFileLink,
  slugifyMarkdownHeading,
  splitMarkdownImages,
  unwrapMarkdownCarousels,
} from "../src/file-links.js";

describe("parseFileLink", () => {
  it("resolves Windows file:// URLs with non-line HTML fragments and queries", () => {
    expect(
      parseFileLink("file:///D:/DEV/xian/_artifacts/attack-effects-v82.html#weapons-001"),
    ).toEqual({
      path: "D:/DEV/xian/_artifacts/attack-effects-v82.html",
    });
    expect(
      parseFileLink("file:///D:/DEV/xian/_artifacts/attack-effects-v82.html?v=2#weapons-001"),
    ).toEqual({
      path: "D:/DEV/xian/_artifacts/attack-effects-v82.html",
    });
    expect(
      parseFileLink("file://localhost/D:/DEV/xian/_artifacts/demo.gif"),
    ).toEqual({
      path: "D:/DEV/xian/_artifacts/demo.gif",
    });
    expect(
      parseFileLink("/D:/DEV/xian/_artifacts/attack-effects-v82.html#weapons-001"),
    ).toEqual({
      path: "D:/DEV/xian/_artifacts/attack-effects-v82.html",
    });
    expect(
      parseFileLink("D:\\DEV\\xian\\_artifacts\\attack-effects-v82.html#weapons-001"),
    ).toEqual({
      path: "D:\\DEV\\xian\\_artifacts\\attack-effects-v82.html",
    });
    expect(
      parseFileLink("file://server/share/effects/slash.gif"),
    ).toEqual({
      path: "\\\\server\\share\\effects\\slash.gif",
    });
  });

  it("preserves line anchors, percent-encoded characters, and `#` inside directory names", () => {
    expect(parseFileLink("file:///C:/Users/dev/a.ts#L12-L20")).toEqual({
      path: "C:/Users/dev/a.ts",
      line: 12,
      endLine: 20,
    });
    expect(parseFileLink("file:///project/my%20file.ts:3:8")).toEqual({
      path: "/project/my file.ts",
      line: 3,
    });
    expect(parseFileLink("file:///D:/DEV/c%23/app.cs#L10")).toEqual({
      path: "D:/DEV/c#/app.cs",
      line: 10,
    });
    expect(parseFileLink("/repo/c#/app.cs")).toEqual({
      path: "/repo/c#/app.cs",
    });
    expect(parseFileLink("vscode://file/c%3A/Users/dev/a.ts:9")).toEqual({
      path: "c:/Users/dev/a.ts",
      line: 9,
    });
    expect(parseFileLink("/repo/src/infer.py:42-58")).toEqual({
      path: "/repo/src/infer.py",
      line: 42,
      endLine: 58,
    });
    expect(parseFileLink("C:\\repo\\src\\infer.py:42:5-58:10")).toEqual({
      path: "C:\\repo\\src\\infer.py",
      line: 42,
      endLine: 58,
    });
  });

  it("slugifies ASCII + CJK Markdown headings and extracts non-line hash fragments", () => {
    expect(slugifyMarkdownHeading("一、协议与跨端通信层 (Wire & Host)")).toBe(
      "一协议与跨端通信层-wire-host",
    );
    expect(extractNonLineHashFragment("README.md#installation")).toBe("installation");
    expect(extractNonLineHashFragment("#一协议与跨端通信层")).toBe("一协议与跨端通信层");
    expect(extractNonLineHashFragment("src/a.ts#L42-L50")).toBeUndefined();
    expect(extractNonLineHashFragment("/repo/c#/app.cs")).toBeUndefined();
  });

  it("joins relative paths against Windows and POSIX base directories", () => {
    expect(parseFileLink(".\\_artifacts\\slash.gif", "D:\\DEV\\xian")).toEqual({
      path: "D:\\DEV\\xian\\_artifacts\\slash.gif",
    });
    expect(parseFileLink("_artifacts/slash.gif?v=1", "D:\\DEV\\xian\\")).toEqual({
      path: "D:\\DEV\\xian\\_artifacts\\slash.gif",
    });
    expect(parseFileLink("docs/guide.md#install", "/Users/dev/app")).toEqual({
      path: "/Users/dev/app/docs/guide.md",
    });
    expect(parseFileLink("../cuotixia-fe/src/App.tsx#L12", "/Volumes/dev/tifenxia-fe")).toEqual({
      path: "/Volumes/dev/cuotixia-fe/src/App.tsx",
      line: 12,
    });
    expect(parseFileLink("..\\other-repo\\src\\a.ts:15", "C:\\Projects\\app")).toEqual({
      path: "C:\\Projects\\other-repo\\src\\a.ts",
      line: 15,
    });
    expect(parseFileLink("/Volumes/dev/tifenxia-fe/../serverx/bench.py")).toEqual({
      path: "/Volumes/dev/serverx/bench.py",
    });
    expect(parseFileLink("bench.py:42", "/Users/dev/app")).toEqual({
      path: "/Users/dev/app/bench.py",
      line: 42,
    });
    expect(parseFileLink("README.md:10-20", "/Users/dev/app")).toEqual({
      path: "/Users/dev/app/README.md",
      line: 10,
      endLine: 20,
    });
    expect(parseFileLink("src/a.ts#L42")).toBeUndefined();
    expect(parseFileLink("scripts\\build", undefined, { allowRelativeWithoutBase: true })).toEqual({
      path: "scripts\\build",
    });
  });

  it("rejects web URLs, pure anchors, and executable or data schemes", () => {
    for (const value of [
      "",
      "#weapons-001",
      "https://example.com/demo.gif",
      "http://localhost:3000/a.html",
      "mailto:a@b.com",
      "tel:123",
      "sms:123",
      "data:image/gif;base64,R0lGODlh",
      "javascript:alert(1)",
      "linkshell://pair?code=123456",
    ]) {
      expect(parseFileLink(value, "D:\\DEV\\xian")).toBeUndefined();
    }
  });
});

describe("path & image helpers", () => {
  it("recognizes image extensions and MIME types", () => {
    expect(isImagePath("D:\\DEV\\xian\\_artifacts\\slash.gif?v=1#top")).toBe(true);
    expect(isImagePath("/tmp/preview.WEBP")).toBe(true);
    expect(isImagePath("/tmp/attack-effects-v82.html")).toBe(false);
    expect(isImageResource("/tmp/blob", "image/gif")).toBe(true);
    expect(isImageResource("file:///D:/a.gif")).toBe(true);
    expect(isImageResource("file:///D:/a.html", "text/html")).toBe(false);
  });

  it("computes parent directories for POSIX and Windows paths", () => {
    expect(parentDirectory("D:\\DEV\\xian\\_artifacts\\attack-effects-v82.html")).toBe("D:\\DEV\\xian\\_artifacts");
    expect(parentDirectory("D:\\attack-effects-v82.html")).toBe("D:\\");
    expect(parentDirectory("D:/DEV/xian/_artifacts/attack-effects-v82.html")).toBe("D:/DEV/xian/_artifacts");
    expect(parentDirectory("/Users/dev/app/README.md")).toBe("/Users/dev/app");
    expect(parentDirectory("/README.md")).toBe("/");
  });
});

describe("splitMarkdownImages", () => {
  it("returns markdown untouched when no image syntax is present", () => {
    const text = "普通文本 [链接](file:///D:/DEV/xian/index.html#weapons-001)";
    expect(splitMarkdownImages(text)).toEqual([{ kind: "markdown", text }]);
  });

  it("extracts standalone, inline, linked, Windows-path, and HTML images", () => {
    const md = [
      "效果预览：",
      "![剑气特效](file:///D:/DEV/xian/_artifacts/slash.gif)",
      "Windows 路径：![火球](D:\\DEV\\xian\\_artifacts\\fire.gif \"火球\")",
      "带空格：![冰霜](<file:///D:/DEV/my dir/ice.gif>)",
      "嵌套链接：[![雷电](https://example.com/bolt.gif)](https://example.com/bolt.gif)",
      '<img src="/tmp/demo.gif" alt="HTML动图" />',
    ].join("\n\n");

    expect(splitMarkdownImages(md)).toEqual([
      { kind: "markdown", text: "效果预览：" },
      { kind: "image", url: "file:///D:/DEV/xian/_artifacts/slash.gif", alt: "剑气特效" },
      { kind: "markdown", text: "Windows 路径：" },
      { kind: "image", url: "D:\\DEV\\xian\\_artifacts\\fire.gif", alt: "火球" },
      { kind: "markdown", text: "带空格：" },
      { kind: "image", url: "file:///D:/DEV/my dir/ice.gif", alt: "冰霜" },
      { kind: "markdown", text: "嵌套链接：" },
      { kind: "image", url: "https://example.com/bolt.gif", alt: "雷电" },
      { kind: "image", url: "/tmp/demo.gif", alt: "HTML动图" },
    ]);
  });

  it("does not extract images inside fenced code blocks or inline code spans", () => {
    const md = [
      "行内代码：`![not-an-image](file:///D:/a.gif)`",
      "```markdown",
      "![fenced](file:///D:/b.gif)",
      "<img src=\"/tmp/c.gif\" />",
      "```",
      "真实图片：![real](file:///D:/real.gif)",
    ].join("\n");

    expect(splitMarkdownImages(md)).toEqual([
      {
        kind: "markdown",
        text: [
          "行内代码：`![not-an-image](file:///D:/a.gif)`",
          "```markdown",
          "![fenced](file:///D:/b.gif)",
          "<img src=\"/tmp/c.gif\" />",
          "```",
          "真实图片：",
        ].join("\n"),
      },
      { kind: "image", url: "file:///D:/real.gif", alt: "real" },
    ]);
  });

  it("keeps GFM tables intact and defers table images right below the table", () => {
    const md = [
      "| 技能 | 效果 |",
      "| --- | --- |",
      "| 剑气 | ![剑气](file:///D:/slash.gif) |",
      "",
      "总结完成。",
    ].join("\n");

    expect(splitMarkdownImages(md)).toEqual([
      {
        kind: "markdown",
        text: ["| 技能 | 效果 |", "| --- | --- |", "| 剑气 | 剑气 |"].join("\n"),
      },
      { kind: "image", url: "file:///D:/slash.gif", alt: "剑气" },
      { kind: "markdown", text: "总结完成。" },
    ]);
  });
});

describe("normalizeMarkdownForDisplay", () => {
  it("converts Windows backslash link/image destinations and raw HTML img tags without touching code", () => {
    const input = [
      "链接：[效果页](D:\\DEV\\xian\\_artifacts\\attack-effects-v82.html#weapons-001)",
      "图片：![剑气](D:\\DEV\\xian\\_artifacts\\slash.gif)",
      'HTML：<img src="D:\\DEV\\xian\\_artifacts\\fire.gif" alt="火焰" width="320" />',
      "行内代码：`![code](D:\\DEV\\xian\\_artifacts\\a.gif)`",
      "```md",
      '<img src="D:\\DEV\\xian\\_artifacts\\code.gif" />',
      "[raw](D:\\DEV\\xian\\_artifacts\\raw.html)",
      "```",
    ].join("\n");

    expect(normalizeMarkdownForDisplay(input)).toBe(
      [
        "链接：[效果页](D:/DEV/xian/_artifacts/attack-effects-v82.html#weapons-001)",
        "图片：![剑气](D:/DEV/xian/_artifacts/slash.gif)",
        "HTML：![火焰](D:/DEV/xian/_artifacts/fire.gif)",
        "行内代码：`![code](D:\\DEV\\xian\\_artifacts\\a.gif)`",
        "```md",
        '<img src="D:\\DEV\\xian\\_artifacts\\code.gif" />',
        "[raw](D:\\DEV\\xian\\_artifacts\\raw.html)",
        "```",
      ].join("\n"),
    );
  });
});

describe("paths with spaces written bare", () => {
  // What an agent writes for a file it made: the path as it is on disk, spaces and all.
  const shown = (markdown: string) => normalizeMarkdownForDisplay(markdown);
  /** The path the link opens: the destination CommonMark reads from `](<…>)`, as the clients resolve it. */
  const opens = (markdown: string, base?: string) => {
    const destination = /\]\(<([^>]*)>\)/.exec(shown(markdown))?.[1];
    return destination === undefined ? undefined : parseFileLink(destination, base)?.path;
  };

  it("keeps a Windows path whole, with either kind of slash", () => {
    expect(shown("- [有分 JSON（30省）](E:/dev/result/major_2026_v1/有分 30省.json)")).toBe(
      "- [有分 JSON（30省）](<E:/dev/result/major_2026_v1/有分 30省.json>)",
    );
    expect(opens("[计划](E:\\dev_zijia\\My Data\\result\\plan.json)")).toBe("E:/dev_zijia/My Data/result/plan.json");
    expect(opens("[share](\\\\nas\\Team Files\\a.md)")).toBe("//nas/Team Files/a.md");
  });

  it("keeps macOS and Linux paths whole, absolute, home-relative and relative", () => {
    expect(opens("[notes](/Users/me/My Project/notes.md)")).toBe("/Users/me/My Project/notes.md");
    expect(opens("[notes](~/Library/Application Support/app/log.txt)")).toBe("~/Library/Application Support/app/log.txt");
    expect(opens("[notes](./docs/release notes.md)", "/repo")).toBe("/repo/docs/release notes.md");
    expect(opens("[notes](docs/release notes.md)", "/repo")).toBe("/repo/docs/release notes.md");
  });

  it("takes a parenthesised part of the name for the name, not for a link title", () => {
    expect(opens("[有分](E:/out/有分 (30省).json)")).toBe("E:/out/有分 (30省).json");
    expect(opens("[v1](/tmp/report v1 (final))")).toBe("/tmp/report v1 (final)");
  });

  it("keeps a line number and a folder", () => {
    expect(parseFileLink(/<([^>]*)>/.exec(shown("[a](/repo/my app/a.ts:42)"))![1]!)).toEqual({ path: "/repo/my app/a.ts", line: 42 });
    expect(opens("[输出](E:/dev/result/major 2026/有分)")).toBe("E:/dev/result/major 2026/有分");
  });

  it("does the same for an image", () => {
    expect(splitMarkdownImages(shown("![图](E:/out/my charts/a.png)"))).toEqual([{ kind: "image", url: "E:/out/my charts/a.png", alt: "图" }]);
  });

  it("leaves a quoted title, a web address, prose and code alone", () => {
    for (const markdown of [
      '[a](/repo/a.ts "the entry point")',
      "[a](/repo/a.ts 'the entry point')",
      "[a](https://example.com/a b)",
      "see [1](the note above)",
      "[fig](Fig. 2 on the left)",
      "`[a](/repo/my app/a.ts)`",
      "```\n[a](/repo/my app/a.ts)\n```",
      "[a](</repo/my app/a.ts>)",
      "[a](/repo/app/a.ts)",
    ]) expect(shown(markdown)).toBe(markdown);
  });
});

describe("HostImageCache", () => {
  it("deduplicates concurrent loads, caches GIF data URIs, and retries after failures", async () => {
    const cache = new HostImageCache(200);
    const call = vi
      .fn()
      .mockResolvedValueOnce({ kind: "image" as const, mimeType: "image/gif", data: "R0lGODlhAQABAAAAACw=" });
    const reader = { call };

    const [a, b] = await Promise.all([
      cache.load("k1", reader, "D:/DEV/slash.gif"),
      cache.load("k1", reader, "D:/DEV/slash.gif"),
    ]);
    expect(a).toBe("data:image/gif;base64,R0lGODlhAQABAAAAACw=");
    expect(b).toBe(a);
    expect(call).toHaveBeenCalledTimes(1);
    expect(cache.peek("k1")).toBe(a);

    call.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({
      kind: "image" as const,
      mimeType: "image/gif",
      data: "R0lGODlh",
    });
    await expect(cache.load("k2", reader, "D:/DEV/retry.gif")).rejects.toThrow("boom");
    expect(cache.peek("k2")).toBeUndefined();
    await expect(cache.load("k2", reader, "D:/DEV/retry.gif")).resolves.toBe("data:image/gif;base64,R0lGODlh");
  });

  it("refreshes LRU eviction order in entries when peek() hits an older image", async () => {
    // Each resolved URI is ~30 chars ("data:image/gif;base64,AAAAAAAA"). Budget 65 fits 2 entries, not 3.
    const cache = new HostImageCache(65);
    const call = vi.fn().mockImplementation(async (_method: string, params: { path: string }) => ({
      kind: "image" as const,
      mimeType: "image/gif",
      data: params.path.slice(-8),
    }));
    const reader = { call };

    await cache.load("a", reader, "/AAAAAAAA");
    await cache.load("b", reader, "/BBBBBBBB");
    // Touch "a" via peek() so "b" becomes least recently used.
    expect(cache.peek("a")).toBe("data:image/gif;base64,AAAAAAAA");

    // Loading "c" must evict "b", NOT "a"!
    await cache.load("c", reader, "/CCCCCCCC");
    expect(cache.peek("a")).toBe("data:image/gif;base64,AAAAAAAA");
    expect(cache.peek("b")).toBeUndefined();
    expect(cache.peek("c")).toBe("data:image/gif;base64,CCCCCCCC");
  });
});

describe("Antigravity carousel fenced blocks", () => {
  it("recognizes carousel info strings and splits top-level slides without breaking nested code fences", () => {
    expect(isCarouselLanguage("carousel")).toBe(true);
    expect(isCarouselLanguage("CAROUSEL")).toBe(true);
    expect(isCarouselLanguage("typescript")).toBe(false);

    const body = [
      "![First](/abs/one.png)",
      "<!-- slide -->",
      "```html",
      "<!-- slide -->",
      "<p>literal</p>",
      "```",
      "<!-- slide -->",
      "![Second](/abs/two.png)",
    ].join("\n");

    expect(parseCarouselSlides(body)).toEqual([
      "![First](/abs/one.png)",
      "```html\n<!-- slide -->\n<p>literal</p>\n```",
      "![Second](/abs/two.png)",
    ]);
  });

  it("unwraps closed carousel fences for non-interactive renderers while leaving unclosed or nested fences alone", () => {
    const md = [
      "Intro",
      "````carousel",
      "![One](/a.png)",
      "<!-- slide -->",
      "```py",
      "print(1)",
      "```",
      "````",
      "```markdown",
      "````carousel",
      "![Literal](/b.png)",
      "````",
      "```",
    ].join("\n");

    const unwrapped = unwrapMarkdownCarousels(md);
    expect(unwrapped).toContain("![One](/a.png)\n\n```py\nprint(1)\n```");
    expect(unwrapped).toContain("```markdown\n````carousel\n![Literal](/b.png)\n````\n```");

    const streaming = "````carousel\n![Partial](/c.png)";
    expect(unwrapMarkdownCarousels(streaming)).toBe(streaming);
  });
});
