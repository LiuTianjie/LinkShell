import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const STYLES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles");

/** The files of the `components` layer: between them only source order breaks a tie. */
const COMPONENT_FILES = [
  "chrome.css",
  "shell.css",
  "session.css",
  "inspector.css",
  "remote.css",
  "system.css",
] as const;

interface Rule {
  file: string;
  line: number;
  /** At-rules around the rule other than `@layer` (`@media …`, `@container …`, `@supports …`). */
  conditions: string[];
  selectors: string[];
  declarations: Array<[property: string, value: string]>;
}

function stripComments(css: string): string {
  // Keep newlines so reported line numbers stay right.
  return css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
}

/** Splits on commas that are not inside parentheses (`:is(a, b)` stays one selector). */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

function parseRules(file: string, source = readFileSync(resolve(STYLES_DIR, file), "utf8")): Rule[] {
  const css = stripComments(source);
  const rules: Rule[] = [];
  const stack: Array<{ prelude: string; line: number }> = [];
  let buffer = "";
  let bufferLine = 1;
  let line = 1;
  for (const ch of css) {
    if (ch === "\n") line++;
    if (ch === "{") {
      stack.push({ prelude: buffer.trim(), line: bufferLine });
      buffer = "";
      bufferLine = line;
      continue;
    }
    if (ch === "}") {
      const open = stack.pop();
      if (open && !open.prelude.startsWith("@")) {
        const declarations = splitTopLevel(buffer, ";")
          .map((decl) => {
            const colon = decl.indexOf(":");
            if (colon < 0) return null;
            return [decl.slice(0, colon).trim(), decl.slice(colon + 1).replace(/\s+/g, " ").trim()] as [
              string,
              string,
            ];
          })
          .filter((decl): decl is [string, string] => decl !== null);
        rules.push({
          file,
          line: open.line,
          conditions: stack
            .map((entry) => entry.prelude)
            .filter((prelude) => prelude.startsWith("@") && !prelude.startsWith("@layer")),
          selectors: splitTopLevel(open.prelude.replace(/\s+/g, " "), ","),
          declarations,
        });
      }
      buffer = "";
      bufferLine = line;
      continue;
    }
    if (buffer.trim() === "" && ch.trim() !== "") bufferLine = line;
    buffer += ch;
  }
  return rules;
}

const styleFiles = readdirSync(STYLES_DIR).filter((name) => name.endsWith(".css"));

function geometryConflicts(files: ReadonlyArray<{ file: string; rules: Rule[] }>): string[] {
  const watched = new Set(["inline-size", "width", "block-size", "height", "display", "position"]);
  const seen = new Map<string, Map<string, { file: string; line: number; value: string }>>();
  const conflicts: string[] = [];
  for (const { file, rules } of files) {
    for (const rule of rules) {
      if (rule.conditions.length > 0) continue;
      for (const selector of rule.selectors) {
        if (!/^\.[A-Za-z0-9_-]+$/.test(selector)) continue;
        const byProperty = seen.get(selector) ?? new Map();
        seen.set(selector, byProperty);
        for (const [property, value] of rule.declarations) {
          if (!watched.has(property)) continue;
          const earlier = byProperty.get(property);
          if (earlier && earlier.file !== file && earlier.value !== value) {
            conflicts.push(
              `${selector} { ${property} }: ${earlier.file}:${earlier.line} says "${earlier.value}", ` +
                `${file}:${rule.line} says "${value}"`,
            );
          }
          if (!earlier || earlier.file === file) {
            byProperty.set(property, { file, line: rule.line, value });
          }
        }
      }
    }
  }
  return conflicts;
}

describe("stylesheet guards", () => {
  it("parses nested layers and at-rules, and catches a re-declared class", () => {
    const a = parseRules(
      "a.css",
      "@layer components {\n  .stop-btn { display: inline-flex; inline-size: auto; }\n  @media (width < 600px) { .stop-btn { inline-size: 10px; } }\n}",
    );
    const b = parseRules("b.css", "@layer components {\n  /* x */ .stop-btn, .other { inline-size: 26px; }\n}");
    expect(a.map((rule) => [rule.selectors, rule.conditions.length])).toEqual([
      [[".stop-btn"], 0],
      [[".stop-btn"], 1],
    ]);
    expect(b[0]?.line).toBe(2);
    expect(geometryConflicts([{ file: "a.css", rules: a }, { file: "b.css", rules: b }])).toEqual([
      '.stop-btn { inline-size }: a.css:2 says "auto", b.css:2 says "26px"',
    ]);
    // The real primitives must parse too, or the guards below would pass on nothing.
    const btn = parseRules("primitives.css").find((rule) => rule.selectors.includes(".ls-btn"));
    expect(btn?.declarations).toContainEqual(["block-size", "var(--ls-ctrl-md)"]);
  });

  it("never gives one bare class different box geometry in two component stylesheets", () => {
    // The original bug: two unrelated components both used `.ls-live-stop-btn`; the later file
    // made a text button 26px wide and its label stacked one character per line.
    const files = COMPONENT_FILES.map((file) => ({ file, rules: parseRules(file) }));
    expect(geometryConflicts(files)).toEqual([]);
  });

  it("keeps font sizes on the visual-system scale (via tokens outside tokens.css), pairs line-heights, and keeps weights at 400/500/600", () => {
    const tokenScale = new Set([
      "var(--ls-text-xs)",
      "var(--ls-text-sm)",
      "var(--ls-text-base)",
      "var(--ls-text-md)",
      "var(--ls-text-lg)",
      "var(--ls-text-xl)",
      "var(--ls-text-2xl)",
      "inherit",
    ]);
    // Each exception is a size the scale does not cover on purpose.
    const allowedExceptions: Record<string, string> = {
      // Code and terminal text follow the user's code font size setting (10–24px, spec).
      "var(--ls-code-font-size, 13px)": "code font size setting",
      "max(11px, calc(var(--ls-code-font-size, 13px) - 1px))": "inline code follows the code size setting",
      // Inline code inside prose scales proportionally to surrounding prose size (~12px at 14px prose).
      "0.857em": ".ls-markdown :not(pre) > code",
      // KaTeX glyphs are scaled relative to the prose they sit in.
      "1.04em": ".ls-markdown .katex",
      // A one-letter monogram drawn to fit the 56px Fusion app icon box, not running text.
      "19px": ".ls-fusion-icon__fallback",
    };
    const weights = new Set(["400", "500", "600", "inherit"]);
    const offScale: string[] = [];
    const missingLineHeight: string[] = [];

    for (const file of styleFiles) {
      for (const rule of parseRules(file)) {
        const hasLineHeight = rule.declarations.some(([prop]) => prop === "line-height");
        for (const [property, value] of rule.declarations) {
          if (property === "font-size") {
            if (!tokenScale.has(value) && !(value in allowedExceptions)) {
              offScale.push(`${file}:${rule.line} ${rule.selectors.join(", ")} { font-size: ${value} }`);
            }
            if (file !== "tokens.css" && value.startsWith("var(--ls-text-") && !hasLineHeight) {
              missingLineHeight.push(`${file}:${rule.line} ${rule.selectors.join(", ")} { font-size: ${value} }`);
            }
          }
          if (property === "font-weight" && !weights.has(value)) {
            offScale.push(`${file}:${rule.line} ${rule.selectors.join(", ")} { font-weight: ${value} }`);
          }
        }
      }
    }

    expect(offScale).toEqual([]);
    expect(missingLineHeight).toEqual([]);
  });

  it("uses motion duration tokens and avoids stale chrome/tab height fallbacks", () => {
    const rawDurations: string[] = [];
    const staleFallbacks: string[] = [];
    for (const file of styleFiles) {
      if (file === "tokens.css") continue;
      const source = readFileSync(resolve(STYLES_DIR, file), "utf8");
      if (/var\(--chrome-h,\s*(40|42)px\)|var\(--surface-tabs-h,\s*34px\)/.test(source)) {
        staleFallbacks.push(file);
      }
      for (const rule of parseRules(file, source)) {
        for (const [property, value] of rule.declarations) {
          if (
            (property === "transition" || property === "transition-duration") &&
            /\b(?:80|90|100|110|120|130|140|150|160|180|190|200)ms\b/.test(value)
          ) {
            rawDurations.push(`${file}:${rule.line} ${property}: ${value}`);
          }
        }
      }
    }
    expect(staleFallbacks).toEqual([]);
    expect(rawDurations).toEqual([]);
  });

  it("forbids legacy --sys-* custom properties in system.css and primitives.css", () => {
    const systemCss = readFileSync(resolve(STYLES_DIR, "system.css"), "utf8");
    const primitivesCss = readFileSync(resolve(STYLES_DIR, "primitives.css"), "utf8");
    expect(systemCss).not.toMatch(/--sys-/);
    expect(primitivesCss).not.toMatch(/--sys-/);
  });

  it("gates focus rings on keyboard modality and renders markdown images as block figures", () => {
    const tokensCss = readFileSync(resolve(STYLES_DIR, "tokens.css"), "utf8");
    expect(tokensCss).toMatch(
      /:root:not\(\[data-focus-modality="keyboard"\]\)\s*\{[^}]*--ls-focus-outline:\s*none;[^}]*--ls-focus-ring:\s*none;/,
    );

    const mdImgWrap = parseRules("session.css").find((rule) =>
      rule.selectors.includes(".ls-markdown .ls-md-image-wrap"),
    );
    expect(mdImgWrap?.declarations).toContainEqual(["display", "block"]);
    expect(mdImgWrap?.declarations).toContainEqual(["inline-size", "fit-content"]);
  });
});
