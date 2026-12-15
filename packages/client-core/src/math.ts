/**
 * High-performance, zero-dependency LaTeX math utilities shared across Desktop, Web, and Mobile.
 *
 * Design principles:
 * - O(1) fast-path (`hasMathSyntax`) so 95%+ of non-math messages allocate zero objects.
 * - Single-pass linear code-aware scanners that never corrupt fenced or inline code blocks.
 * - Safe delimiter rules that recognize OpenAI/Codex `\[...\]` and `\(...\)` plus `$$...$$`,
 *   while protecting currency (`$100`, `$9.9/mo`) and shell variables (`$HOME`, `$1`).
 * - Bounded recursive-descent LaTeX AST parser for native React Native rendering without WebViews.
 */

export type MarkdownMathSegment =
  | { kind: "markdown"; text: string }
  | { kind: "math"; tex: string };

export type LatexNode =
  | { type: "text"; value: string }
  | { type: "symbol"; value: string; italic?: boolean }
  | { type: "operator"; value: string }
  | { type: "bigop"; symbol: string; sub?: LatexNode[]; sup?: LatexNode[] }
  | { type: "frac"; num: LatexNode[]; den: LatexNode[]; barless?: boolean }
  | { type: "sqrt"; index?: LatexNode[]; body: LatexNode[] }
  | { type: "script"; base: LatexNode; sup?: LatexNode[]; sub?: LatexNode[] }
  | { type: "delim"; left: string; right: string; body: LatexNode[] }
  | { type: "accent"; accent: string; body: LatexNode[] }
  | { type: "matrix"; rows: LatexNode[][][]; left?: string; right?: string }
  | { type: "space"; size: "thin" | "med" | "quad" };

/** O(1) fast-path check: returns false immediately for ordinary text without math delimiters. */
export function hasMathSyntax(text: string): boolean {
  return text.includes("\\[") || text.includes("\\(") || text.includes("$");
}

function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

/**
 * Decides whether a single-dollar `$expr$` span is genuinely inline math rather than
 * currency (`$100`, `$9.9/mo`) or shell variables (`$HOME`, `$1`).
 */
function isStrictInlineDollarMath(expr: string, beforeChar: string | undefined, afterChar: string | undefined): boolean {
  if (!expr || expr.length > 500) return false;
  if (/^\s|\s$/.test(expr) || expr.includes("\n")) return false;
  // Never treat `$100` followed by currency text or `$9.9` as math.
  if (/^\d[\d.,]*(\s*[%kKmMbB]|\s*\/[a-zA-Z]+)?$/.test(expr)) return false;
  // Avoid matching `$foo` glued right onto an identifier before or after (e.g. `foo$bar$baz`).
  if (beforeChar && /[A-Za-z0-9]/.test(beforeChar)) return false;
  if (afterChar && /[A-Za-z0-9]/.test(afterChar)) return false;
  // Reject spans containing spaces next to plain currency numbers like `100 and 200`.
  if (/^\d/.test(expr) && /\s/.test(expr) && !/[\\^_=<>±×÷∑∫√]/.test(expr)) return false;
  // Unambiguous math signals: LaTeX command, superscript/subscript, relation/operator, function call, or single variable.
  if (/\\[a-zA-Z]+/.test(expr)) return true;
  if (/[_^]/.test(expr)) return true;
  if (/^[a-zA-Z](?:\([a-zA-Z0-9,\s]+\))?$/.test(expr)) return true;
  if (/^[a-zA-Z0-9\s()[\]{}.,'"+=<>!|*/-]+$/.test(expr) && /[=<>+\-*/]/.test(expr) && /[a-zA-Z]/.test(expr)) return true;
  return false;
}

function findClosingInlineCode(line: string, start: number): { ticks: number; end: number } {
  let ticks = 0;
  while (start + ticks < line.length && line[start + ticks] === "`") ticks++;
  const needle = "`".repeat(ticks);
  let pos = start + ticks;
  while (pos < line.length) {
    const idx = line.indexOf(needle, pos);
    if (idx < 0) return { ticks, end: start + ticks };
    // Exact backtick run match per CommonMark.
    const beforeSame = idx > start + ticks && line[idx - 1] === "`";
    const afterSame = idx + ticks < line.length && line[idx + ticks] === "`";
    if (!beforeSame && !afterSame) return { ticks, end: idx + ticks };
    pos = idx + ticks;
  }
  return { ticks, end: start + ticks };
}

function findMatchingDelimiter(line: string, from: number, close: string): number {
  let pos = from;
  while (pos < line.length) {
    if (line[pos] === "`") {
      pos = findClosingInlineCode(line, pos).end;
      continue;
    }
    if (line.startsWith(close, pos) && !isEscaped(line, pos)) return pos;
    pos++;
  }
  return -1;
}

/**
 * Normalizes LaTeX delimiters for `remark-math` configured with `{ singleDollarTextMath: false }`:
 * - `\[ ... \]` (single-line or multi-line) -> display `$$\n...\n$$`
 * - `$$ ... $$` on its own line -> display `$$\n...\n$$`
 * - `\(...\)` -> inline `$$...$$`
 * - Strict unambiguous `$...$` -> inline `$$...$$`
 *
 * Currency (`$100 to $200`) and shell variables (`$HOME`) remain completely untouched.
 */
export function normalizeMathDelimiters(markdown: string): string {
  if (!hasMathSyntax(markdown)) return markdown;

  const lines = markdown.split("\n");
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  let displayMode: "bracket" | "dollar" | null = null;
  let displayLines: string[] = [];

  const flushDisplay = () => {
    const body = displayLines.join("\n").trim();
    displayMode = null;
    displayLines = [];
    if (!body) return;
    if (out.length > 0 && out[out.length - 1]!.trim() !== "") out.push("");
    out.push("$$", body, "$$", "");
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (displayMode) {
      if (displayMode === "bracket") {
        const closeIdx = line.indexOf("\\]");
        if (closeIdx >= 0 && !isEscaped(line, closeIdx)) {
          const before = line.slice(0, closeIdx);
          if (before.trim()) displayLines.push(before);
          flushDisplay();
          const after = line.slice(closeIdx + 2).trim();
          if (after) out.push(normalizeInlineMathLine(after));
          continue;
        }
        displayLines.push(line);
        continue;
      }
      // displayMode === "dollar"
      if (trimmed === "$$" || (trimmed.endsWith("$$") && !isEscaped(trimmed, trimmed.length - 2))) {
        const before = trimmed === "$$" ? "" : line.slice(0, line.lastIndexOf("$$"));
        if (before.trim()) displayLines.push(before);
        flushDisplay();
        continue;
      }
      displayLines.push(line);
      continue;
    }

    const leadTrimmed = line.trimStart();
    if (!fenceChar) {
      const openFence = /^(`{3,}|~{3,})/.exec(leadTrimmed);
      if (openFence && line.length - leadTrimmed.length <= 3) {
        fenceChar = openFence[1]![0]!;
        fenceLen = openFence[1]!.length;
        out.push(line);
        continue;
      }
    } else {
      out.push(line);
      const closeFence = new RegExp(`^${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
      if (line.length - leadTrimmed.length <= 3 && closeFence.test(leadTrimmed)) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    // Single-line display bracket math: `\[ ... \]`
    if (trimmed.startsWith("\\[")) {
      const closeIdx = trimmed.indexOf("\\]", 2);
      if (closeIdx >= 2 && closeIdx === trimmed.length - 2 && !isEscaped(trimmed, closeIdx)) {
        const body = trimmed.slice(2, closeIdx).trim();
        if (body) {
          if (out.length > 0 && out[out.length - 1]!.trim() !== "") out.push("");
          out.push("$$", body, "$$", "");
          continue;
        }
      } else if (closeIdx < 0) {
        displayMode = "bracket";
        const rest = trimmed.slice(2).trim();
        displayLines = rest ? [rest] : [];
        continue;
      }
    }

    // Single-line or multi-line display dollar math: `$$ ... $$`
    if (trimmed.startsWith("$$")) {
      if (trimmed === "$$") {
        displayMode = "dollar";
        displayLines = [];
        continue;
      }
      if (trimmed.endsWith("$$") && trimmed.length > 4 && !isEscaped(trimmed, trimmed.length - 2)) {
        const body = trimmed.slice(2, -2).trim();
        if (body) {
          if (out.length > 0 && out[out.length - 1]!.trim() !== "") out.push("");
          out.push("$$", body, "$$", "");
          continue;
        }
      } else if (!trimmed.slice(2).includes("$$")) {
        displayMode = "dollar";
        displayLines = [trimmed.slice(2)];
        continue;
      }
    }

    out.push(normalizeInlineMathLine(line));
  }

  // Unclosed display math while streaming: keep original raw text without breaking layout.
  if (displayMode) {
    out.push(displayMode === "bracket" ? "\\[" : "$$", ...displayLines);
  }

  return out.join("\n");
}

function normalizeInlineMathLine(line: string): string {
  if (!hasMathSyntax(line)) return line;
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      const { end } = findClosingInlineCode(line, i);
      out += line.slice(i, end);
      i = end;
      continue;
    }
    if (line[i] === "\\" && line[i + 1] === "(" && !isEscaped(line, i)) {
      const close = findMatchingDelimiter(line, i + 2, "\\)");
      if (close > i + 2) {
        const expr = line.slice(i + 2, close).trim();
        if (expr) {
          out += `$$${expr}$$`;
          i = close + 2;
          continue;
        }
      }
    }
    if (line[i] === "\\" && line[i + 1] === "[" && !isEscaped(line, i)) {
      const close = findMatchingDelimiter(line, i + 2, "\\]");
      if (close > i + 2) {
        const expr = line.slice(i + 2, close).trim();
        if (expr) {
          out += `\n\n$$\n${expr}\n$$\n\n`;
          i = close + 2;
          continue;
        }
      }
    }
    if (line[i] === "$" && !isEscaped(line, i)) {
      if (line[i + 1] === "$") {
        const close = findMatchingDelimiter(line, i + 2, "$$");
        if (close > i + 2) {
          out += line.slice(i, close + 2);
          i = close + 2;
          continue;
        }
        out += "$$";
        i += 2;
        continue;
      }
      // Single dollar `$...$`
      let close = -1;
      for (let j = i + 1; j < line.length; j++) {
        if (line[j] === "`") {
          j = findClosingInlineCode(line, j).end - 1;
          continue;
        }
        if (line[j] === "$" && !isEscaped(line, j)) {
          if (line[j + 1] === "$") break;
          close = j;
          break;
        }
      }
      if (close > i + 1) {
        const expr = line.slice(i + 1, close);
        if (isStrictInlineDollarMath(expr, line[i - 1], line[close + 1])) {
          out += `$$${expr}$$`;
          i = close + 1;
          continue;
        }
      }
    }
    out += line[i]!;
    i++;
  }
  return out;
}

/**
 * Splits display math blocks (`\[...\]` and standalone `$$...$$`) out of Markdown so native
 * surfaces (iOS / Android) can render crisp Flexbox math blocks while keeping ordinary paragraphs
 * in `EnrichedMarkdownText`.
 */
export function splitMarkdownDisplayMath(markdown: string): MarkdownMathSegment[] {
  if (!markdown.includes("\\[") && !markdown.includes("$$")) {
    return [{ kind: "markdown", text: markdown }];
  }
  const lines = markdown.split("\n");
  const segments: MarkdownMathSegment[] = [];
  let mdLines: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  let displayMode: "bracket" | "dollar" | null = null;
  let displayLines: string[] = [];

  const flushMd = () => {
    if (!mdLines.length) return;
    const text = mdLines.join("\n");
    if (text.trim()) segments.push({ kind: "markdown", text });
    mdLines = [];
  };

  const flushMath = () => {
    const tex = displayLines.join("\n").trim();
    displayMode = null;
    displayLines = [];
    if (tex) {
      flushMd();
      segments.push({ kind: "math", tex });
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (displayMode) {
      if (displayMode === "bracket") {
        const closeIdx = line.indexOf("\\]");
        if (closeIdx >= 0 && !isEscaped(line, closeIdx)) {
          const before = line.slice(0, closeIdx);
          if (before.trim()) displayLines.push(before);
          flushMath();
          const after = line.slice(closeIdx + 2).trim();
          if (after) mdLines.push(after);
          continue;
        }
        displayLines.push(line);
        continue;
      }
      if (trimmed === "$$" || (trimmed.endsWith("$$") && !isEscaped(trimmed, trimmed.length - 2))) {
        const before = trimmed === "$$" ? "" : line.slice(0, line.lastIndexOf("$$"));
        if (before.trim()) displayLines.push(before);
        flushMath();
        continue;
      }
      displayLines.push(line);
      continue;
    }

    const leadTrimmed = line.trimStart();
    if (!fenceChar) {
      const openFence = /^(`{3,}|~{3,})/.exec(leadTrimmed);
      if (openFence && line.length - leadTrimmed.length <= 3) {
        fenceChar = openFence[1]![0]!;
        fenceLen = openFence[1]!.length;
        mdLines.push(line);
        continue;
      }
    } else {
      mdLines.push(line);
      const closeFence = new RegExp(`^${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
      if (line.length - leadTrimmed.length <= 3 && closeFence.test(leadTrimmed)) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    if (trimmed.startsWith("\\[")) {
      const closeIdx = trimmed.indexOf("\\]", 2);
      if (closeIdx >= 2 && closeIdx === trimmed.length - 2 && !isEscaped(trimmed, closeIdx)) {
        const tex = trimmed.slice(2, closeIdx).trim();
        if (tex) {
          flushMd();
          segments.push({ kind: "math", tex });
          continue;
        }
      } else if (closeIdx < 0) {
        displayMode = "bracket";
        const rest = trimmed.slice(2).trim();
        displayLines = rest ? [rest] : [];
        continue;
      }
    }

    if (trimmed.startsWith("$$")) {
      if (trimmed === "$$") {
        displayMode = "dollar";
        displayLines = [];
        continue;
      }
      if (trimmed.endsWith("$$") && trimmed.length > 4 && !isEscaped(trimmed, trimmed.length - 2)) {
        const tex = trimmed.slice(2, -2).trim();
        if (tex) {
          flushMd();
          segments.push({ kind: "math", tex });
          continue;
        }
      } else if (!trimmed.slice(2).includes("$$")) {
        displayMode = "dollar";
        displayLines = [trimmed.slice(2)];
        continue;
      }
    }

    mdLines.push(line);
  }

  if (displayMode) {
    mdLines.push(displayMode === "bracket" ? "\\[" : "$$", ...displayLines);
  }
  flushMd();
  return segments.length ? segments : [{ kind: "markdown", text: markdown }];
}

/**
 * Replaces inline LaTeX math (`\(...\)`, inline `$$...$$`, and strict `$...$`) with crisp Unicode
 * math text so native React Native paragraphs keep natural wrapping, selection, and 120fps scrolling.
 */
export function replaceInlineMathWithUnicode(markdown: string): string {
  if (!hasMathSyntax(markdown)) return markdown;
  const lines = markdown.split("\n");
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const leadTrimmed = line.trimStart();
    if (!fenceChar) {
      const openFence = /^(`{3,}|~{3,})/.exec(leadTrimmed);
      if (openFence && line.length - leadTrimmed.length <= 3) {
        fenceChar = openFence[1]![0]!;
        fenceLen = openFence[1]!.length;
        out.push(line);
        continue;
      }
    } else {
      out.push(line);
      const closeFence = new RegExp(`^${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
      if (line.length - leadTrimmed.length <= 3 && closeFence.test(leadTrimmed)) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    if (!hasMathSyntax(line)) {
      out.push(line);
      continue;
    }

    let rendered = "";
    let i = 0;
    while (i < line.length) {
      if (line[i] === "`") {
        const { end } = findClosingInlineCode(line, i);
        rendered += line.slice(i, end);
        i = end;
        continue;
      }
      if (line[i] === "\\" && line[i + 1] === "(" && !isEscaped(line, i)) {
        const close = findMatchingDelimiter(line, i + 2, "\\)");
        if (close > i + 2) {
          rendered += latexToUnicode(line.slice(i + 2, close));
          i = close + 2;
          continue;
        }
      }
      if (line[i] === "$" && !isEscaped(line, i)) {
        if (line[i + 1] === "$") {
          const close = findMatchingDelimiter(line, i + 2, "$$");
          if (close > i + 2) {
            rendered += latexToUnicode(line.slice(i + 2, close));
            i = close + 2;
            continue;
          }
        } else {
          let close = -1;
          for (let j = i + 1; j < line.length; j++) {
            if (line[j] === "`") {
              j = findClosingInlineCode(line, j).end - 1;
              continue;
            }
            if (line[j] === "$" && !isEscaped(line, j)) {
              if (line[j + 1] === "$") break;
              close = j;
              break;
            }
          }
          if (close > i + 1) {
            const expr = line.slice(i + 1, close);
            if (isStrictInlineDollarMath(expr, line[i - 1], line[close + 1])) {
              rendered += latexToUnicode(expr);
              i = close + 1;
              continue;
            }
          }
        }
      }
      rendered += line[i]!;
      i++;
    }
    out.push(rendered);
  }
  return out.join("\n");
}

// ── Bounded Recursive-Descent LaTeX AST Parser ────────────────────────────────

const GREEK_AND_SYMBOLS: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε",
  zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
  lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", varpi: "ϖ",
  rho: "ρ", varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ",
  phi: "ϕ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
  Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  infty: "∞", partial: "∂", nabla: "∇", forall: "∀", exists: "∃", nexists: "∄",
  emptyset: "∅", varnothing: "∅", hbar: "ℏ", ell: "ℓ", wp: "℘", Re: "ℜ", Im: "ℑ",
  pm: "±", mp: "∓", times: "×", div: "÷", cdot: "·", cdotp: "·", ast: "∗", star: "⋆",
  circ: "∘", bullet: "•", oplus: "⊕", otimes: "⊗", odot: "⊙",
  le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠", equiv: "≡", approx: "≈",
  sim: "∼", simeq: "≃", cong: "≅", propto: "∝", ll: "≪", gg: "≫",
  in: "∈", notin: "∉", ni: "∋", subset: "⊂", supset: "⊃", subseteq: "⊆", supseteq: "⊇",
  cup: "∪", cap: "∩", setminus: "∖", sqcup: "⊔", sqcap: "⊓",
  land: "∧", wedge: "∧", lor: "∨", vee: "∨", neg: "¬", lnot: "¬",
  to: "→", rightarrow: "→", leftarrow: "←", leftrightarrow: "↔", mapsto: "↦",
  Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", iff: "⇔", implies: "⇒",
  uparrow: "↑", downarrow: "↓",
  dots: "…", ldots: "…", cdots: "⋯", vdots: "⋮", ddots: "⋱",
  angle: "∠", perp: "⊥", parallel: "∥", triangle: "△", prime: "′",
  langle: "⟨", rangle: "⟩", lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉",
  Vert: "‖", "|": "‖", "{": "{", "}": "}", "%": "%", "&": "&", "#": "#", _: "_",
};

const OPERATORS = new Set([
  "sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan",
  "sinh", "cosh", "tanh", "coth", "exp", "log", "ln", "lg", "det", "dim",
  "ker", "hom", "arg", "deg", "gcd", "lcm", "max", "min", "sup", "inf",
  "lim", "limsup", "liminf", "Pr", "Tr", "rank", "diag", "sign", "softmax",
]);

const BIG_OPS: Record<string, string> = {
  sum: "∑",
  prod: "∏",
  coprod: "∐",
  int: "∫",
  iint: "∬",
  iiint: "∭",
  oint: "∮",
  bigcup: "⋃",
  bigcap: "⋂",
  bigoplus: "⨁",
  bigotimes: "⨂",
};

const ACCENTS: Record<string, string> = {
  hat: "̂", widehat: "̂", bar: "̄", overline: "̄", tilde: "̃", widetilde: "̃",
  vec: "⃗", dot: "̇", ddot: "̈", acute: "́", grave: "̀",
};

const BLACKBOARD: Record<string, string> = {
  A: "𝔸", B: "𝔹", C: "ℂ", D: "𝔻", E: "𝔼", F: "𝔽", G: "𝔾", H: "ℍ",
  I: "𝕀", J: "𝕁", K: "𝕂", L: "𝕃", M: "𝕄", N: "ℕ", O: "𝕆", P: "ℙ",
  Q: "ℚ", R: "ℝ", S: "𝕊", T: "𝕋", U: "𝕌", V: "𝕍", W: "𝕎", X: "𝕏", Y: "𝕐", Z: "ℤ",
};

const MATRIX_DELIMS: Record<string, [string, string]> = {
  pmatrix: ["(", ")"],
  bmatrix: ["[", "]"],
  Bmatrix: ["{", "}"],
  vmatrix: ["|", "|"],
  Vmatrix: ["‖", "‖"],
  cases: ["{", ""],
  matrix: ["", ""],
  smallmatrix: ["", ""],
  aligned: ["", ""],
  align: ["", ""],
  "align*": ["", ""],
  gathered: ["", ""],
  array: ["", ""],
};

const MAX_PARSE_DEPTH = 16;
const MAX_PARSE_STEPS = 4000;

class LatexParser {
  private pos = 0;
  private steps = 0;

  constructor(private readonly src: string) {}

  parse(stopAt?: string, depth = 0): LatexNode[] {
    const nodes: LatexNode[] = [];
    if (depth > MAX_PARSE_DEPTH) return nodes;
    while (this.pos < this.src.length && ++this.steps < MAX_PARSE_STEPS) {
      this.skipSpaces();
      if (this.pos >= this.src.length) break;
      if (stopAt && this.src.startsWith(stopAt, this.pos)) break;
      const ch = this.src[this.pos]!;
      if (ch === "}") break;
      if (ch === "^" || ch === "_") {
        const prev = nodes.pop() ?? { type: "text" as const, value: "" };
        nodes.push(this.parseScripts(prev, depth));
        continue;
      }
      const atom = this.parseAtom(depth);
      if (atom) {
        this.skipSpaces();
        if (this.pos < this.src.length && (this.src[this.pos] === "^" || this.src[this.pos] === "_")) {
          nodes.push(this.parseScripts(atom, depth));
        } else {
          nodes.push(atom);
        }
      }
    }
    return nodes;
  }

  private skipSpaces(): void {
    while (this.pos < this.src.length && /\s/.test(this.src[this.pos]!)) this.pos++;
  }

  private parseScripts(base: LatexNode, depth: number): LatexNode {
    let sup: LatexNode[] | undefined;
    let sub: LatexNode[] | undefined;
    while (this.pos < this.src.length && ++this.steps < MAX_PARSE_STEPS) {
      this.skipSpaces();
      const ch = this.src[this.pos];
      if (ch === "^") {
        this.pos++;
        sup = this.parseArg(depth + 1);
      } else if (ch === "_") {
        this.pos++;
        sub = this.parseArg(depth + 1);
      } else {
        break;
      }
    }
    if (base.type === "bigop") {
      return { ...base, ...(sup ? { sup } : {}), ...(sub ? { sub } : {}) };
    }
    return { type: "script", base, ...(sup ? { sup } : {}), ...(sub ? { sub } : {}) };
  }

  private parseArg(depth: number): LatexNode[] {
    this.skipSpaces();
    if (this.pos >= this.src.length || depth > MAX_PARSE_DEPTH) return [];
    if (this.src[this.pos] === "{") {
      this.pos++;
      const inner = this.parse("}", depth + 1);
      if (this.src[this.pos] === "}") this.pos++;
      return inner;
    }
    const atom = this.parseAtom(depth + 1);
    return atom ? [atom] : [];
  }

  private parseBracketArg(depth: number): LatexNode[] | undefined {
    this.skipSpaces();
    if (this.src[this.pos] !== "[") return undefined;
    this.pos++;
    const inner = this.parse("]", depth + 1);
    if (this.src[this.pos] === "]") this.pos++;
    return inner;
  }

  private parseRawBraceText(): string {
    this.skipSpaces();
    if (this.src[this.pos] !== "{") return "";
    this.pos++;
    let depth = 1;
    const start = this.pos;
    while (this.pos < this.src.length && depth > 0) {
      const ch = this.src[this.pos]!;
      if (ch === "\\" && this.pos + 1 < this.src.length) {
        this.pos += 2;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      this.pos++;
    }
    return this.src.slice(start, Math.max(start, this.pos - 1));
  }

  private readDelimiter(): string {
    this.skipSpaces();
    if (this.pos >= this.src.length) return "";
    const ch = this.src[this.pos]!;
    if (ch === ".") {
      this.pos++;
      return "";
    }
    if (ch === "\\") {
      this.pos++;
      const cmd = this.readCommandName();
      return GREEK_AND_SYMBOLS[cmd] ?? cmd;
    }
    this.pos++;
    return ch;
  }

  private readCommandName(): string {
    const start = this.pos;
    if (this.pos < this.src.length && /[a-zA-Z]/.test(this.src[this.pos]!)) {
      while (this.pos < this.src.length && /[a-zA-Z*]/.test(this.src[this.pos]!)) this.pos++;
      return this.src.slice(start, this.pos);
    }
    if (this.pos < this.src.length) {
      this.pos++;
      return this.src.slice(start, this.pos);
    }
    return "";
  }

  private parseAtom(depth: number): LatexNode | undefined {
    this.skipSpaces();
    if (this.pos >= this.src.length) return undefined;
    const ch = this.src[this.pos]!;

    if (ch === "{") {
      this.pos++;
      const inner = this.parse("}", depth + 1);
      if (this.src[this.pos] === "}") this.pos++;
      if (inner.length === 1) return inner[0];
      return { type: "delim", left: "", right: "", body: inner };
    }

    if (ch === "\\") {
      this.pos++;
      const cmd = this.readCommandName();
      if (!cmd) return undefined;

      if (cmd === "," || cmd === ":") return { type: "space", size: "thin" };
      if (cmd === ";" || cmd === " ") return { type: "space", size: "med" };
      if (cmd === "quad" || cmd === "qquad") return { type: "space", size: "quad" };
      if (cmd === "!" || cmd === "displaystyle" || cmd === "textstyle" || cmd === "limits" || cmd === "nolimits") {
        return undefined;
      }

      if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac" || cmd === "cfrac") {
        const num = this.parseArg(depth + 1);
        const den = this.parseArg(depth + 1);
        return { type: "frac", num, den };
      }

      if (cmd === "binom" || cmd === "dbinom" || cmd === "tbinom") {
        const num = this.parseArg(depth + 1);
        const den = this.parseArg(depth + 1);
        return { type: "delim", left: "(", right: ")", body: [{ type: "frac", num, den, barless: true }] };
      }

      if (cmd === "sqrt") {
        const index = this.parseBracketArg(depth + 1);
        const body = this.parseArg(depth + 1);
        return { type: "sqrt", ...(index ? { index } : {}), body };
      }

      if (cmd === "left") {
        const left = this.readDelimiter();
        const body = this.parse("\\right", depth + 1);
        let right = "";
        if (this.src.startsWith("\\right", this.pos)) {
          this.pos += 6;
          right = this.readDelimiter();
        }
        return { type: "delim", left, right, body };
      }

      if (cmd === "right") {
        this.readDelimiter();
        return undefined;
      }

      if (cmd === "big" || cmd === "Big" || cmd === "bigg" || cmd === "Bigg" || cmd === "bigl" || cmd === "bigr" || cmd === "Bigl" || cmd === "Bigr") {
        const d = this.readDelimiter();
        return d ? { type: "symbol", value: d } : undefined;
      }

      if (cmd === "text" || cmd === "textrm" || cmd === "mathrm" || cmd === "mathbf" || cmd === "textbf" || cmd === "operatorname" || cmd === "mathit" || cmd === "mathsf" || cmd === "mathtt" || cmd === "mathcal") {
        const raw = this.parseRawBraceText();
        return { type: cmd === "operatorname" ? "operator" : "text", value: raw };
      }

      if (cmd === "mathbb") {
        const raw = this.parseRawBraceText();
        const mapped = [...raw].map((c) => BLACKBOARD[c] ?? c).join("");
        return { type: "symbol", value: mapped };
      }

      if (cmd in ACCENTS) {
        const body = this.parseArg(depth + 1);
        return { type: "accent", accent: ACCENTS[cmd]!, body };
      }

      if (cmd === "begin") {
        const envName = this.parseRawBraceText().trim();
        if (envName === "array") this.parseRawBraceText(); // skip column spec like {cc}
        const endToken = `\\end{${envName}}`;
        const endIdx = this.src.indexOf(endToken, this.pos);
        const innerSrc = endIdx >= 0 ? this.src.slice(this.pos, endIdx) : this.src.slice(this.pos);
        this.pos = endIdx >= 0 ? endIdx + endToken.length : this.src.length;
        const rows = innerSrc
          .split(/\\\\/)
          .map((row) => row.trim())
          .filter((row) => row.length > 0)
          .map((row) => row.split("&").map((cell) => new LatexParser(cell.trim()).parse(undefined, depth + 1)));
        const [left, right] = MATRIX_DELIMS[envName] ?? ["", ""];
        return { type: "matrix", rows, ...(left ? { left } : {}), ...(right ? { right } : {}) };
      }

      if (cmd in BIG_OPS) {
        return { type: "bigop", symbol: BIG_OPS[cmd]! };
      }

      if (OPERATORS.has(cmd)) {
        return { type: "operator", value: cmd };
      }

      if (cmd in GREEK_AND_SYMBOLS) {
        return { type: "symbol", value: GREEK_AND_SYMBOLS[cmd]! };
      }

      if (cmd === "\\") {
        return { type: "text", value: "\n" };
      }

      return { type: "text", value: cmd };
    }

    // Consume numbers together for fewer AST nodes
    if (/[0-9]/.test(ch)) {
      const start = this.pos;
      while (this.pos < this.src.length && /[0-9.]/.test(this.src[this.pos]!)) this.pos++;
      return { type: "text", value: this.src.slice(start, this.pos) };
    }

    this.pos++;
    if (ch === "-") return { type: "symbol", value: "−" };
    if (ch === "*") return { type: "symbol", value: "∗" };
    if (/[a-zA-Z]/.test(ch)) return { type: "symbol", value: ch, italic: true };
    return { type: "symbol", value: ch };
  }
}

const AST_CACHE = new Map<string, LatexNode[]>();
const AST_CACHE_MAX = 256;

/** Parses a LaTeX math expression into a lightweight AST, cached with a 256-entry LRU map. */
export function parseLatexAst(tex: string): LatexNode[] {
  const key = tex.trim();
  const cached = AST_CACHE.get(key);
  if (cached) {
    AST_CACHE.delete(key);
    AST_CACHE.set(key, cached);
    return cached;
  }
  const parsed = new LatexParser(key).parse();
  AST_CACHE.set(key, parsed);
  if (AST_CACHE.size > AST_CACHE_MAX) {
    AST_CACHE.delete(AST_CACHE.keys().next().value!);
  }
  return parsed;
}

// ── Unicode Conversion (for Mobile Inline Math) ───────────────────────────────

const SUPERSCRIPTS: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "−": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", n: "ⁿ", i: "ⁱ",
};

const SUBSCRIPTS: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "−": "₋", "=": "₌", "(": "₍", ")": "₎",
  a: "ₐ", e: "ₑ", h: "ₕ", i: "ᵢ", j: "ⱼ", k: "ₖ", l: "ₗ", m: "ₘ", n: "ₙ", o: "ₒ", p: "ₚ", r: "ᵣ", s: "ₛ", t: "ₜ", u: "ᵤ", v: "ᵥ", x: "ₓ",
};

function mapChars(text: string, table: Record<string, string>): string | undefined {
  let out = "";
  for (const ch of text) {
    const mapped = table[ch];
    if (!mapped) return undefined;
    out += mapped;
  }
  return out;
}

function nodesToUnicode(nodes: readonly LatexNode[]): string {
  let out = "";
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const prev = nodes[i - 1];
    const padOp =
      node.type === "symbol" &&
      (node.value === "=" || node.value === "+" || node.value === "−" || node.value === "≤" || node.value === "≥" || node.value === "≠" || node.value === "≈" || node.value === "→" || node.value === "⇒" || node.value === "∈");
    if (padOp && out && !out.endsWith(" ")) out += " ";
    switch (node.type) {
      case "text":
        out += node.value;
        break;
      case "symbol":
        out += node.value;
        if (padOp) out += " ";
        else if (node.value === ",") out += " ";
        break;
      case "operator":
        if (prev && prev.type !== "space" && !out.endsWith(" ") && !/[([{\s]$/.test(out)) out += " ";
        out += node.value;
        if (i + 1 < nodes.length) {
          const next = nodes[i + 1]!;
          if (next.type !== "delim" && next.type !== "space") out += " ";
        }
        break;
      case "bigop": {
        out += node.symbol;
        if (node.sub) {
          const subText = nodesToUnicode(node.sub);
          out += mapChars(subText, SUBSCRIPTS) ?? `_${subText.length > 1 ? `(${subText})` : subText}`;
        }
        if (node.sup) {
          const supText = nodesToUnicode(node.sup);
          out += mapChars(supText, SUPERSCRIPTS) ?? `^${supText.length > 1 ? `(${supText})` : supText}`;
        }
        break;
      }
      case "frac": {
        const num = nodesToUnicode(node.num).trim();
        const den = nodesToUnicode(node.den).trim();
        if (node.barless) {
          out += `${num}, ${den}`;
        } else {
          const wrapNum = /[\s+−×]/.test(num) ? `(${num})` : num;
          const wrapDen = /[\s+−×/]/.test(den) ? `(${den})` : den;
          out += `${wrapNum}/${wrapDen}`;
        }
        break;
      }
      case "sqrt": {
        const body = nodesToUnicode(node.body).trim();
        const idx = node.index ? nodesToUnicode(node.index).trim() : "";
        const prefix = idx ? (mapChars(idx, SUPERSCRIPTS) ?? idx) : "";
        out += `${prefix}√(${body})`;
        break;
      }
      case "script": {
        out += nodesToUnicode([node.base]);
        if (node.sub) {
          const subText = nodesToUnicode(node.sub).trim();
          out += mapChars(subText, SUBSCRIPTS) ?? `_${subText.length > 1 ? `(${subText})` : subText}`;
        }
        if (node.sup) {
          const supText = nodesToUnicode(node.sup).trim();
          out += mapChars(supText, SUPERSCRIPTS) ?? `^${supText.length > 1 ? `(${supText})` : supText}`;
        }
        break;
      }
      case "delim":
        out += `${node.left}${nodesToUnicode(node.body)}${node.right}`;
        break;
      case "accent": {
        const body = nodesToUnicode(node.body);
        out += body.length === 1 ? `${body}${node.accent}` : `${body}${node.accent}`;
        break;
      }
      case "matrix": {
        const rows = node.rows.map((row) => row.map((cell) => nodesToUnicode(cell).trim()).join(", ")).join("; ");
        out += `${node.left ?? ""}${rows}${node.right ?? ""}`;
        break;
      }
      case "space":
        out += node.size === "quad" ? "  " : " ";
        break;
    }
  }
  return out.replace(/ {2,}/g, " ").trim();
}

const UNICODE_CACHE = new Map<string, string>();
const UNICODE_CACHE_MAX = 256;

/** Converts a LaTeX math expression into clean Unicode math text (256-entry LRU cache). */
export function latexToUnicode(tex: string): string {
  const key = tex.trim();
  const cached = UNICODE_CACHE.get(key);
  if (cached !== undefined) {
    UNICODE_CACHE.delete(key);
    UNICODE_CACHE.set(key, cached);
    return cached;
  }
  const result = nodesToUnicode(parseLatexAst(key));
  UNICODE_CACHE.set(key, result);
  if (UNICODE_CACHE.size > UNICODE_CACHE_MAX) {
    UNICODE_CACHE.delete(UNICODE_CACHE.keys().next().value!);
  }
  return result;
}
