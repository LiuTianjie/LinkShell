import { describe, expect, it } from "vitest";
import {
  hasMathSyntax,
  latexToUnicode,
  normalizeMathDelimiters,
  parseLatexAst,
  replaceInlineMathWithUnicode,
  splitMarkdownDisplayMath,
} from "../src/index.js";

describe("LaTeX math utilities", () => {
  it("uses an O(1) fast-path for ordinary non-math text", () => {
    expect(hasMathSyntax("Plain Chinese and English text without math.")).toBe(false);
    expect(hasMathSyntax("Use `console.log(x)` in JS")).toBe(false);
    expect(hasMathSyntax("Price is $100")).toBe(true);
    expect(hasMathSyntax("Inline \\(x^2\\)")).toBe(true);
    expect(hasMathSyntax("Display \\[E(h)\\]")).toBe(true);
  });

  it("normalizes Codex \\[...\\] and \\(...\\) delimiters while preserving code blocks and currency", () => {
    const codexMessage = [
      "新版使用固定的四维编码：",
      "",
      "\\[ E(h)=\\left[ \\sin\\frac{2\\pi h}{24}, \\cos\\frac{2\\pi h}{24}, \\sin\\frac{4\\pi h}{24}, \\cos\\frac{4\\pi h}{24} \\right] \\]",
      "",
      "行内示例：\\(\\alpha_i = \\frac{1}{N}\\) 且 $x^2 + y^2 = 1$。",
      "价格保持原样：$9.9/月 或 $49/年，以及 $100 到 $200，环境变量 $HOME 和 awk `$1`。",
      "```tex",
      "\\[ \\text{raw code block must stay untouched} \\]",
      "```",
    ].join("\n");

    const normalized = normalizeMathDelimiters(codexMessage);
    expect(normalized).toContain("$$\nE(h)=\\left[ \\sin\\frac{2\\pi h}{24}, \\cos\\frac{2\\pi h}{24}, \\sin\\frac{4\\pi h}{24}, \\cos\\frac{4\\pi h}{24} \\right]\n$$");
    expect(normalized).toContain("$$\\alpha_i = \\frac{1}{N}$$");
    expect(normalized).toContain("$$x^2 + y^2 = 1$$");
    // Currency and shell variables must never be turned into math.
    expect(normalized).toContain("$9.9/月 或 $49/年");
    expect(normalized).toContain("$100 到 $200");
    expect(normalized).toContain("$HOME");
    expect(normalized).toContain("`$1`");
    // Code block must stay completely raw.
    expect(normalized).toContain("\\[ \\text{raw code block must stay untouched} \\]");
  });

  it("keeps unclosed streaming display math safe without corrupting output", () => {
    const partial = "推导中：\n\\[\n\\frac{2\\pi h";
    expect(normalizeMathDelimiters(partial)).toContain("\\[");
    expect(splitMarkdownDisplayMath(partial)).toEqual([{ kind: "markdown", text: partial }]);
  });

  it("splits display math blocks for mobile native rendering while skipping code fences", () => {
    const input = [
      "新版使用固定的四维编码：",
      "",
      "\\[ E(h)=\\left[ \\sin\\frac{2\\pi h}{24}, \\cos\\frac{2\\pi h}{24} \\right] \\]",
      "",
      "```",
      "\\[ not math \\]",
      "```",
      "",
      "$$",
      "\\sum_{i=1}^{n} x_i^2",
      "$$",
    ].join("\n");

    const segments = splitMarkdownDisplayMath(input);
    expect(segments).toHaveLength(4);
    expect(segments[0]).toMatchObject({ kind: "markdown" });
    expect(segments[1]).toEqual({ kind: "math", tex: "E(h)=\\left[ \\sin\\frac{2\\pi h}{24}, \\cos\\frac{2\\pi h}{24} \\right]" });
    expect(segments[2]).toMatchObject({ kind: "markdown" });
    expect(segments[2]!.kind === "markdown" && segments[2]!.text).toContain("\\[ not math \\]");
    expect(segments[3]).toEqual({ kind: "math", tex: "\\sum_{i=1}^{n} x_i^2" });
  });

  it("parses fractions, scripts, delimiters, roots, big operators, and matrices into an AST", () => {
    const ast = parseLatexAst("E(h)=\\left[ \\sin\\frac{2\\pi h}{24}, \\sqrt{x^2 + 1} \\right]");
    const delim = ast.find((node) => node.type === "delim");
    expect(delim?.type === "delim" && delim.left).toBe("[");
    expect(delim?.type === "delim" && delim.right).toBe("]");
    expect(delim?.type === "delim" && delim.body.some((n) => n.type === "frac")).toBe(true);
    expect(delim?.type === "delim" && delim.body.some((n) => n.type === "sqrt")).toBe(true);

    const matrixAst = parseLatexAst("\\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}");
    expect(matrixAst[0]).toMatchObject({ type: "matrix", left: "[", right: "]" });
    expect(matrixAst[0]?.type === "matrix" && matrixAst[0].rows).toHaveLength(2);
  });

  it("converts inline LaTeX to crisp Unicode math while leaving code and currency untouched", () => {
    expect(latexToUnicode("\\alpha_i + x^2 \\le \\frac{2\\pi h}{24}")).toBe("αᵢ + x² ≤ 2πh/24");
    expect(latexToUnicode("\\frac{a + b}{c}")).toBe("(a + b)/c");
    const line = "权重 \\(\\alpha_i\\) 满足 $x^2 \\le 1$，价格 $100，代码 `\\(\\alpha\\)`";
    const rendered = replaceInlineMathWithUnicode(line);
    expect(rendered).toContain("αᵢ");
    expect(rendered).toContain("x² ≤ 1");
    expect(rendered).toContain("$100");
    expect(rendered).toContain("`\\(\\alpha\\)`");
  });
});
