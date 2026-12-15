import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { loadMathPlugins } from "../src/core/markdown-math";
import { markdownBlocks } from "../src/core/markdown-shiki";
import { MarkdownView } from "../src/features/session/MarkdownView";

describe("MarkdownView lazy KaTeX rendering", () => {
  const roots: Array<{ unmount: () => void; host: HTMLElement }> = [];

  afterEach(() => {
    while (roots.length) {
      const entry = roots.pop()!;
      act(() => entry.unmount());
      entry.host.remove();
    }
  });

  it("renders Codex \\[...\\] display math and \\(...\\) inline math via KaTeX without touching currency", async () => {
    await loadMathPlugins();
    const sample = [
      "新版使用固定的四维编码：",
      "",
      "\\[ E(h)=\\left[ \\sin\\frac{2\\pi h}{24}, \\cos\\frac{2\\pi h}{24}, \\sin\\frac{4\\pi h}{24}, \\cos\\frac{4\\pi h}{24} \\right] \\]",
      "",
      "行内公式 \\(\\alpha_i = 1\\)，价格 $9.9/月 或 $49/年。",
    ].join("\n");

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push({ unmount: () => root.unmount(), host });

    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      root.render(<MarkdownView text={sample} />);
    });

    const display = host.querySelector(".katex-display");
    expect(display).not.toBeNull();
    // Four visual KaTeX fraction nodes rendered inside `.katex-html`
    expect(display?.querySelectorAll(".katex-html .mfrac").length).toBe(4);
    expect(host.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(2);
    expect(host.textContent).toContain("$9.9/月 或 $49/年");
    // Visible KaTeX HTML must not leak raw `\frac` or `\left[` syntax.
    const visibleHtmlText = Array.from(host.querySelectorAll(".katex-html"))
      .map((el) => el.textContent ?? "")
      .join(" ");
    expect(visibleHtmlText).not.toContain("\\frac");
    expect(visibleHtmlText).not.toContain("\\left[");
  });

  it("keeps multi-line display math with blank lines in a single memoized block", () => {
    const md = [
      "Intro paragraph.",
      "",
      "$$",
      "a = 1",
      "",
      "b = 2",
      "$$",
      "",
      "Outro paragraph.",
    ].join("\n");
    const blocks = markdownBlocks(md);
    expect(blocks).toHaveLength(3);
    expect(blocks[1]).toContain("a = 1\n\nb = 2");
  });
});
