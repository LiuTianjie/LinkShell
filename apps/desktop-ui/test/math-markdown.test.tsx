import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

  it("matches rehype-katex HTML classes against the imported katex CSS so \\boxed{} stretches full width", async () => {
    await loadMathPlugins();

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push({ unmount: () => root.unmount(), host });

    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      root.render(<MarkdownView text={"$$\n\\boxed{G(B, A) = -G(A, B)}\n$$"} />);
    });

    const fbox = host.querySelector(".katex-html .fbox");
    expect(fbox).not.toBeNull();
    const stretchyClass = Array.from(fbox!.classList).find(
      (cls) => cls === "stretchy" || cls === "katex-stretchy",
    );
    expect(stretchyClass).toBeDefined();

    const baseNode = host.querySelector(".katex-html .base, .katex-html .katex-base");
    expect(baseNode).not.toBeNull();
    const baseClass = baseNode!.classList.contains("katex-base") ? "katex-base" : "base";

    // Ensure the katex CSS bundled by desktop-ui comes from the same katex version
    // that rehype-katex uses to emit HTML, otherwise `.stretchy` vs `.katex-stretchy`
    // mismatches collapse `\boxed{}` into a centered 0-width vertical line.
    const here = dirname(fileURLToPath(import.meta.url));
    const appRequire = createRequire(import.meta.url);
    const appKatexPkg = JSON.parse(readFileSync(appRequire.resolve("katex/package.json"), "utf8")) as {
      version: string;
    };
    const rehypeKatexRequire = createRequire(
      realpathSync(resolve(here, "../node_modules/rehype-katex/package.json")),
    );
    const rehypeKatexPkg = JSON.parse(
      readFileSync(rehypeKatexRequire.resolve("katex/package.json"), "utf8"),
    ) as { version: string };
    expect(appKatexPkg.version).toBe(rehypeKatexPkg.version);

    const katexCss = readFileSync(appRequire.resolve("katex/dist/katex.min.css"), "utf8");
    const stretchyRule = new RegExp(`\\.katex \\.${stretchyClass}\\{[^}]*width:100%`);
    expect(katexCss).toMatch(stretchyRule);
    expect(katexCss).toContain(`.katex .${baseClass}{`);
  });
});
