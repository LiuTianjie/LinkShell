import { afterEach, describe, expect, it } from "vitest";
import {
  buildStandaloneMermaidSvg,
  clearMermaidCacheForTests,
  decodeXmlEntities,
  hasMermaidFence,
  isMermaidLanguage,
  isMermaidPath,
  mermaidSvgToDataUri,
  peekMermaidSvg,
  renderMermaidSvg,
  splitMarkdownMermaid,
} from "../src/mermaid.js";

describe("client-core Mermaid utilities and renderer", () => {
  afterEach(() => {
    clearMermaidCacheForTests();
  });

  it("recognizes Mermaid languages, file paths, and fences", () => {
    expect(isMermaidLanguage("mermaid")).toBe(true);
    expect(isMermaidLanguage("Mermaid")).toBe(true);
    expect(isMermaidLanguage("mmd")).toBe(true);
    expect(isMermaidLanguage("mermaid title=flow")).toBe(true);
    expect(isMermaidLanguage("typescript")).toBe(false);
    expect(isMermaidLanguage(undefined)).toBe(false);

    expect(isMermaidPath("docs/arch.mmd")).toBe(true);
    expect(isMermaidPath("docs/arch.mermaid?v=1")).toBe(true);
    expect(isMermaidPath("docs/README.md")).toBe(false);

    expect(hasMermaidFence("```mermaid\nflowchart TD\nA-->B\n```")).toBe(true);
    expect(hasMermaidFence("~~~mmd\ngraph LR\nA-->B\n~~~")).toBe(true);
    expect(hasMermaidFence("Plain prose mentioning mermaid without fences.")).toBe(false);
  });

  it("splits closed Mermaid fences while keeping streaming unclosed and nested fences untouched", () => {
    const sample = [
      "架构流程如下：",
      "",
      "```mermaid",
      "flowchart TD",
      "    A[GameSvr] --> B[操作统计和 Aim 序列]",
      "    A --> C[整局 FightRecords]",
      "```",
      "",
      "示例代码：",
      "",
      "````markdown",
      "```mermaid",
      "graph TD",
      "  X --> Y",
      "```",
      "````",
      "",
      "~~~mermaid",
      "sequenceDiagram",
      "  A->>B: ping",
      "~~~",
    ].join("\n");

    const segments = splitMarkdownMermaid(sample);
    expect(segments.map((s) => s.kind)).toEqual(["markdown", "mermaid", "markdown", "mermaid"]);
    expect(segments[1]).toEqual({
      kind: "mermaid",
      code: "flowchart TD\n    A[GameSvr] --> B[操作统计和 Aim 序列]\n    A --> C[整局 FightRecords]",
    });
    expect(segments[2]).toMatchObject({ kind: "markdown" });
    if (segments[2]?.kind === "markdown") {
      expect(segments[2].text).toContain("````markdown");
      expect(segments[2].text).toContain("X --> Y");
    }
    expect(segments[3]).toEqual({
      kind: "mermaid",
      code: "sequenceDiagram\n  A->>B: ping",
    });

    // Unclosed fence (e.g. while streaming) remains plain markdown
    const streaming = "思考中：\n\n```mermaid\nflowchart TD\n  A --> B";
    expect(splitMarkdownMermaid(streaming)).toEqual([{ kind: "markdown", text: streaming }]);

    // CRLF line endings (e.g. files from Windows hosts) split cleanly too
    const crlf = "标题\r\n\r\n```mermaid\r\nflowchart LR\r\n  A --> B\r\n```\r\n";
    expect(splitMarkdownMermaid(crlf)).toEqual([
      { kind: "markdown", text: "标题" },
      { kind: "mermaid", code: "flowchart LR\n  A --> B" },
    ]);
  });

  it("renders CJK flowcharts and other diagram types to pure static themed SVG without DOM", async () => {
    const code = [
      "flowchart TD",
      "    A[GameSvr] --> B[操作统计和 Aim 序列]",
      "    A --> C[整局 FightRecords]",
    ].join("\n");

    expect(peekMermaidSvg(code, { theme: "light" })).toBeUndefined();

    const light = await renderMermaidSvg(code, { theme: "light", deterministic: true });
    expect(light.svg).toContain("<svg");
    expect(light.svg).toContain("GameSvr");
    expect(light.svg).toContain("FightRecords");
    expect(light.svg).not.toContain("foreignObject");
    expect(light.svg).not.toContain("<style");
    expect(light.svg).not.toContain("var(");
    expect(light.svg).not.toContain("<script");
    expect(light.width).toBeGreaterThan(100);
    expect(light.height).toBeGreaterThan(60);

    // Synchronous cache hit after render
    expect(peekMermaidSvg(code, { theme: "light", deterministic: true })).toBe(light);

    // Dark theme uses dark charcoal node background instead of light white
    const dark = await renderMermaidSvg(code, { theme: "dark", deterministic: true });
    expect(dark.svg).toContain("#232320");
    expect(dark.svg).toContain("#f2f0ea");
    expect(dark.svg).not.toContain("var(");

    // Standalone data URI embeds explicit numeric dimensions and solid background
    const standalone = buildStandaloneMermaidSvg(light, "light");
    expect(standalone).toContain(`width="${light.width}"`);
    expect(standalone).toContain(`height="${light.height}"`);
    expect(standalone).toContain('fill="#fcfbf8"');

    const uri = mermaidSvgToDataUri(light, "light");
    expect(uri.startsWith("data:image/svg+xml;base64,")).toBe(true);

    // Sequence & state diagrams render cleanly too
    const seq = await renderMermaidSvg("sequenceDiagram\n  Client->>Server: Hello\n  Server-->>Client: OK", {
      theme: "light",
      deterministic: true,
    });
    expect(seq.svg).toContain("Client");
    expect(seq.svg).not.toContain("var(");
  });

  it("rejects invalid Mermaid syntax cleanly and decodes XML entities", async () => {
    await expect(
      renderMermaidSvg("flowchart TD\n  A --> --> --> ???", { theme: "light", deterministic: true }),
    ).rejects.toThrow();

    expect(decodeXmlEntities("a &lt; b &amp; c &gt; &quot;d&quot; &#39;e&#39; &#x21;")).toBe(
      'a < b & c > "d" \'e\' !',
    );
  });
});
