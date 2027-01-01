/**
 * Shared Mermaid diagram utilities and lazy SVG renderer for Desktop, Web, and Mobile.
 *
 * Design principles:
 * - Zero startup cost: `mermaid` v13 (DOM-free pure SVG pipeline) is imported dynamically only
 *   on the first actual Mermaid diagram render.
 * - Pure static SVG (`output.cssVariables = false`, `securityLevel = "strict"`): zero
 *   `<foreignObject>`, zero `<style>`, zero CSS custom properties — renders identically in
 *   browsers, Electron, standalone `data:image/svg+xml` lightboxes/exports, and native mobile
 *   `react-native-svg`.
 * - Calibrated to LinkShell's Warm Neutral + Brand Blue visual system in both light and dark
 *   appearances.
 * - Bounded LRU cache + in-flight deduplication so virtualized timelines remount instantaneously
 *   with zero layout shift.
 */

export type MermaidTheme = "light" | "dark";

type MarkdownMermaidSegment =
  | { kind: "markdown"; text: string }
  | { kind: "mermaid"; code: string };

export interface RenderedMermaidSvg {
  readonly svg: string;
  readonly width: number;
  readonly height: number;
  readonly viewBox: string;
  readonly diagramType?: string;
}

interface RenderMermaidOptions {
  readonly theme: MermaidTheme;
  /** Optional explicit font stack (e.g. desktop CSS font stack or mobile system font). */
  readonly fontFamily?: string;
  /** Force table-based text measurement even in browser environments (useful for deterministic tests). */
  readonly deterministic?: boolean;
}

const MERMAID_LANG_RE = /^(?:mermaid|mmd)$/i;
const MERMAID_PATH_RE = /\.(?:mmd|mermaid)$/i;
const MERMAID_FENCE_OPEN_RE = /^(`{3,}|~{3,})\s*(mermaid|mmd)(?:[\s{].*)?$/i;

/** Whether a Markdown fenced code block info string targets Mermaid. */
export function isMermaidLanguage(language: string | undefined): boolean {
  if (!language) return false;
  const firstToken = language.trim().split(/[\s{]/, 1)[0] ?? "";
  return MERMAID_LANG_RE.test(firstToken);
}

/** Whether a file path is a standalone Mermaid diagram source (`.mmd` / `.mermaid`). */
export function isMermaidPath(path: string): boolean {
  const clean = path.trim().replace(/[?#].*$/, "");
  return MERMAID_PATH_RE.test(clean);
}

/** O(1) fast-path check for whether Markdown text might contain a fenced Mermaid block. */
export function hasMermaidFence(markdown: string): boolean {
  if (!markdown.includes("```") && !markdown.includes("~~~")) return false;
  return /[`~]{3,}[ \t]*(?:mermaid|mmd)(?:[\s{\r\n]|$)/i.test(markdown);
}

/**
 * Splits closed fenced Mermaid blocks (```` ```mermaid ```` / `~~~mermaid`) out of Markdown so
 * native mobile surfaces (`EnrichedMarkdownText`) can render them as interactive vector diagrams.
 *
 * Unclosed fences (e.g. while an agent is still streaming) stay in the Markdown stream as normal
 * code blocks so users never see partial syntax errors mid-stream. Nested fences inside outer
 * non-Mermaid code blocks (e.g. a `markdown` example block) are preserved verbatim.
 */
export function splitMarkdownMermaid(markdown: string): MarkdownMermaidSegment[] {
  return splitPreviewFences(markdown, false) as MarkdownMermaidSegment[];
}

type PreviewSegment = MarkdownMermaidSegment | { kind: "html"; code: string; raw: string };

// One fence scanner keeps HTML examples inside other code blocks literal.
export function splitPreviewFences(markdown: string, html = true): PreviewSegment[] {
  if (!hasMermaidFence(markdown) && !(html && /[`~]{3,}[ \t]*html?\b/i.test(markdown))) {
    return [{ kind: "markdown", text: markdown }];
  }

  const lines = markdown.split("\n");
  const segments: PreviewSegment[] = [];
  let mdLines: string[] = [];

  let activeFence:
    | { char: string; length: number; kind?: "mermaid" | "html"; rawOpenLine: string; bodyLines: string[] }
    | null = null;

  const flushMd = () => {
    if (mdLines.length === 0) return;
    const text = mdLines.join("\n").replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "");
    mdLines = [];
    if (text.trim().length > 0) {
      segments.push({ kind: "markdown", text });
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const trimmedStart = line.trimStart();
    const indent = line.length - trimmedStart.length;

    if (!activeFence) {
      if (indent <= 3) {
        const mermaidOpen = MERMAID_FENCE_OPEN_RE.exec(trimmedStart);
        const preview = mermaidOpen ?? (html ? /^(`{3,}|~{3,})\s*html?(?:[\s{].*)?$/i.exec(trimmedStart) : null);
        if (preview) {
          const fence = preview[1]!;
          activeFence = {
            char: fence[0]!,
            length: fence.length,
            kind: mermaidOpen ? "mermaid" : "html",
            rawOpenLine: line,
            bodyLines: [],
          };
          continue;
        }
        const otherOpen = /^(`{3,}|~{3,})/.exec(trimmedStart);
        if (otherOpen) {
          const fence = otherOpen[1]!;
          activeFence = {
            char: fence[0]!,
            length: fence.length,
            rawOpenLine: line,
            bodyLines: [],
          };
          mdLines.push(line);
          continue;
        }
      }
      mdLines.push(line);
      continue;
    }

    const isClose =
      indent <= 3 &&
      trimmedStart.startsWith(activeFence.char.repeat(activeFence.length)) &&
      new RegExp(`^${activeFence.char === "`" ? "`" : "~"}{${activeFence.length},}\\s*$`).test(
        trimmedStart,
      );

    if (activeFence.kind) {
      if (isClose) {
        const code = activeFence.bodyLines.join("\n").trim();
        if (code.length > 0) {
          flushMd();
          segments.push(activeFence.kind === "html"
            ? { kind: "html", code, raw: [activeFence.rawOpenLine, ...activeFence.bodyLines, line].join("\n") }
            : { kind: "mermaid", code });
        } else {
          mdLines.push(activeFence.rawOpenLine, ...activeFence.bodyLines, line);
        }
        activeFence = null;
      } else {
        activeFence.bodyLines.push(line);
      }
    } else {
      mdLines.push(line);
      if (isClose) {
        activeFence = null;
      }
    }
  }

  // Unclosed preview fence (typically while streaming): keep raw Markdown untouched.
  if (activeFence?.kind) {
    mdLines.push(activeFence.rawOpenLine, ...activeFence.bodyLines);
  }
  flushMd();

  return segments.length > 0 ? segments : [{ kind: "markdown", text: markdown }];
}

const DEFAULT_MERMAID_FONT =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter Variable", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", system-ui, sans-serif';

/**
 * Calibrated Mermaid `themeVariables` aligned with LinkShell's Warm Neutral + Brand Blue
 * visual system (`docs/design/visual-system.md`).
 */
function buildMermaidThemeVariables(
  theme: MermaidTheme,
  fontFamily = DEFAULT_MERMAID_FONT,
): Record<string, string | number | boolean> {
  if (theme === "dark") {
    return {
      darkMode: true,
      background: "#171715",
      fontFamily,
      fontSize: "14px",
      radius: 6,
      strokeWidth: "1px",
      clusterStrokeWidth: "1px",
      nodePaddingX: 16,
      nodePaddingY: 10,

      // Warm charcoal surface hierarchy & AA+ ink
      mainBkg: "#232320",
      primaryColor: "#232320",
      primaryTextColor: "#f2f0ea",
      primaryBorderColor: "#4a4842",
      secondaryColor: "#2a2926",
      secondaryTextColor: "#f2f0ea",
      secondaryBorderColor: "#4a4842",
      tertiaryColor: "#1c1c1a",
      tertiaryTextColor: "#bcb9b0",
      tertiaryBorderColor: "#3c3a35",
      nodeBorder: "#4a4842",
      nodeTextColor: "#f2f0ea",
      textColor: "#f2f0ea",
      titleColor: "#f2f0ea",
      lineColor: "#98958c",
      arrowheadColor: "#98958c",
      defaultLinkColor: "#98958c",
      clusterBkg: "#1c1c1a",
      clusterBorder: "#3c3a35",
      edgeLabelBackground: "#171715",

      // Sequence / State / Class / ER / Gantt
      actorBkg: "#232320",
      actorBorder: "#4a4842",
      actorTextColor: "#f2f0ea",
      actorLineColor: "#525049",
      signalColor: "#98958c",
      signalTextColor: "#f2f0ea",
      labelBoxBkgColor: "#232320",
      labelBoxBorderColor: "#4a4842",
      labelTextColor: "#f2f0ea",
      loopTextColor: "#bcb9b0",
      noteBkgColor: "#272623",
      noteBorderColor: "#4a4842",
      noteTextColor: "#bcb9b0",
      activationBkgColor: "#2e2c28",
      activationBorderColor: "#8d9bff",
      sectionBkgColor: "#1c1c1a",
      altSectionBkgColor: "#232320",
      sectionBkgColor2: "#272623",
      gridColor: "#33322e",
      taskBkgColor: "#2e2c28",
      taskBorderColor: "#8d9bff",
      taskTextColor: "#f2f0ea",
      taskTextOutsideColor: "#f2f0ea",
      activeTaskBkgColor: "#5263e8",
      activeTaskBorderColor: "#8d9bff",
      doneTaskBkgColor: "#23362c",
      doneTaskBorderColor: "#54c48c",
      critBkgColor: "#452326",
      critBorderColor: "#f2747b",
      todayLineColor: "#8d9bff",

      // Categorical palette (pie, gitGraph, mindmap, xyChart) — warm dark editorial tones
      pie1: "#8d9bff",
      pie2: "#54c48c",
      pie3: "#eab34d",
      pie4: "#78a9d6",
      pie5: "#cfa0d6",
      pie6: "#66c2cc",
      pie7: "#98958c",
      pie8: "#f2747b",
      pieTitleTextColor: "#f2f0ea",
      pieSectionTextColor: "#161615",
      pieLegendTextColor: "#bcb9b0",
      pieStrokeColor: "#171715",
      pieOuterStrokeColor: "#3c3a35",

      git0: "#8d9bff",
      git1: "#54c48c",
      git2: "#78a9d6",
      git3: "#eab34d",
      git4: "#cfa0d6",
      git5: "#66c2cc",
      gitBranchLabel0: "#161615",
      gitBranchLabel1: "#161615",
      gitBranchLabel2: "#161615",
      gitBranchLabel3: "#161615",
      commitLabelColor: "#bcb9b0",
      commitLabelBackground: "#232320",
    };
  }

  return {
    darkMode: false,
    background: "#fcfbf8",
    fontFamily,
    fontSize: "14px",
    radius: 6,
    strokeWidth: "1px",
    clusterStrokeWidth: "1px",
    nodePaddingX: 16,
    nodePaddingY: 10,

    // Warm plaster surface hierarchy & AA+ ink
    mainBkg: "#ffffff",
    primaryColor: "#ffffff",
    primaryTextColor: "#1a1918",
    primaryBorderColor: "#ccc9c0",
    secondaryColor: "#f3f2ee",
    secondaryTextColor: "#1a1918",
    secondaryBorderColor: "#d5d2ca",
    tertiaryColor: "#f6f5f1",
    tertiaryTextColor: "#4a4844",
    tertiaryBorderColor: "#d5d2ca",
    nodeBorder: "#ccc9c0",
    nodeTextColor: "#1a1918",
    textColor: "#1a1918",
    titleColor: "#1a1918",
    lineColor: "#64615b",
    arrowheadColor: "#64615b",
    defaultLinkColor: "#64615b",
    clusterBkg: "#f6f5f1",
    clusterBorder: "#d5d2ca",
    edgeLabelBackground: "#fcfbf8",

    // Sequence / State / Class / ER / Gantt
    actorBkg: "#ffffff",
    actorBorder: "#ccc9c0",
    actorTextColor: "#1a1918",
    actorLineColor: "#c8c5bc",
    signalColor: "#64615b",
    signalTextColor: "#1a1918",
    labelBoxBkgColor: "#f6f5f1",
    labelBoxBorderColor: "#d5d2ca",
    labelTextColor: "#1a1918",
    loopTextColor: "#4a4844",
    noteBkgColor: "#f6f5f1",
    noteBorderColor: "#d5d2ca",
    noteTextColor: "#4a4844",
    activationBkgColor: "#f1f0eb",
    activationBorderColor: "#4c5fd5",
    sectionBkgColor: "#f6f5f1",
    altSectionBkgColor: "#ffffff",
    sectionBkgColor2: "#f1f0eb",
    gridColor: "#e4e2dc",
    taskBkgColor: "#f1f0eb",
    taskBorderColor: "#4c5fd5",
    taskTextColor: "#1a1918",
    taskTextOutsideColor: "#1a1918",
    activeTaskBkgColor: "#4c5fd5",
    activeTaskBorderColor: "#4254c7",
    doneTaskBkgColor: "#e5f2ea",
    doneTaskBorderColor: "#1d7849",
    critBkgColor: "#fae8e9",
    critBorderColor: "#c43038",
    todayLineColor: "#4c5fd5",

    // Categorical palette (pie, gitGraph, mindmap, xyChart) — warm light editorial tones
    pie1: "#4c5fd5",
    pie2: "#1d7849",
    pie3: "#915900",
    pie4: "#2b5f8f",
    pie5: "#84437a",
    pie6: "#146c78",
    pie7: "#64615b",
    pie8: "#c43038",
    pieTitleTextColor: "#1a1918",
    pieSectionTextColor: "#ffffff",
    pieLegendTextColor: "#4a4844",
    pieStrokeColor: "#fcfbf8",
    pieOuterStrokeColor: "#d5d2ca",

    git0: "#4c5fd5",
    git1: "#1d7849",
    git2: "#2b5f8f",
    git3: "#915900",
    git4: "#84437a",
    git5: "#146c78",
    gitBranchLabel0: "#ffffff",
    gitBranchLabel1: "#ffffff",
    gitBranchLabel2: "#ffffff",
    gitBranchLabel3: "#ffffff",
    commitLabelColor: "#4a4844",
    commitLabelBackground: "#f6f5f1",
  };
}

/** Parses intrinsic dimensions and `viewBox` from a Mermaid-generated `<svg>` string. */
function parseMermaidSvgDimensions(svg: string): {
  width: number;
  height: number;
  viewBox: string;
} {
  const vbMatch = /\bviewBox="([^"]+)"/i.exec(svg);
  if (vbMatch) {
    const parts = vbMatch[1]!
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2]! > 0 && parts[3]! > 0) {
      return {
        width: Math.ceil(parts[2]!),
        height: Math.ceil(parts[3]!),
        viewBox: vbMatch[1]!.trim(),
      };
    }
  }
  const widthMatch = /\bwidth="([\d.]+)(?:px)?"/i.exec(svg);
  const heightMatch = /\bheight="([\d.]+)(?:px)?"/i.exec(svg);
  const width = widthMatch ? Math.ceil(Number(widthMatch[1])) : 480;
  const height = heightMatch ? Math.ceil(Number(heightMatch[1])) : 240;
  return {
    width: Number.isFinite(width) && width > 0 ? width : 480,
    height: Number.isFinite(height) && height > 0 ? height : 240,
    viewBox: `0 0 ${Number.isFinite(width) && width > 0 ? width : 480} ${Number.isFinite(height) && height > 0 ? height : 240}`,
  };
}

/**
 * Produces a standalone SVG string with explicit numeric `width`/`height` and solid canvas
 * background, ideal for `<img src="data:image/svg+xml;base64,...">`, lightbox zoom, PNG clipboard
 * rasterization, and `.svg` downloads.
 */
export function buildStandaloneMermaidSvg(
  rendered: RenderedMermaidSvg,
  theme: MermaidTheme,
): string {
  const bg = theme === "dark" ? "#171715" : "#fcfbf8";
  const openEnd = rendered.svg.indexOf(">");
  if (openEnd < 0) return rendered.svg;
  let openTag = rendered.svg.slice(0, openEnd + 1);
  if (!/\bxmlns="/i.test(openTag)) {
    openTag = openTag.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (/\bwidth="/i.test(openTag)) {
    openTag = openTag.replace(/\bwidth="[^"]*"/i, `width="${rendered.width}"`);
  } else {
    openTag = openTag.replace(/>$/, ` width="${rendered.width}">`);
  }
  if (/\bheight="/i.test(openTag)) {
    openTag = openTag.replace(/\bheight="[^"]*"/i, `height="${rendered.height}"`);
  } else {
    openTag = openTag.replace(/>$/, ` height="${rendered.height}">`);
  }
  // Remove inline `max-width` style from standalone exports so image viewers use true intrinsic size.
  openTag = openTag.replace(/\sstyle="max-width:[^"]*"/i, "");

  const vbParts = rendered.viewBox.split(/[\s,]+/).map(Number);
  const bgRect =
    vbParts.length === 4 && vbParts.every(Number.isFinite)
      ? `<rect x="${vbParts[0]}" y="${vbParts[1]}" width="${vbParts[2]}" height="${vbParts[3]}" fill="${bg}"/>`
      : "";

  return `${openTag}${bgRect}${rendered.svg.slice(openEnd + 1)}`;
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  if (typeof btoa === "function") return btoa(binary);
  // Node.js / fallback without global btoa
  const BufferCtor = (globalThis as { Buffer?: { from(input: Uint8Array): { toString(enc: "base64"): string } } }).Buffer;
  if (BufferCtor) return BufferCtor.from(bytes).toString("base64");
  throw new Error("Base64 encoding unavailable");
}

/** Encodes a rendered Mermaid diagram as a self-contained `data:image/svg+xml;base64,...` URI. */
export function mermaidSvgToDataUri(
  rendered: RenderedMermaidSvg,
  theme: MermaidTheme,
): string {
  const standalone = buildStandaloneMermaidSvg(rendered, theme);
  return `data:image/svg+xml;base64,${encodeBase64Utf8(standalone)}`;
}

/** Decodes basic XML/HTML character references for renderers (such as `react-native-svg`) that keep raw text entities. */
export function decodeXmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/g, (full, hex, dec, named) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    switch (named) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "nbsp":
        return "\u00a0";
      default:
        return full;
    }
  });
}

// ── Lazy Mermaid v13 Engine & Bounded LRU Cache ───────────────────────────────

type MermaidModule = typeof import("mermaid");
type MermaidInstance = ReturnType<MermaidModule["createMermaid"]>;

let mermaidModulePromise: Promise<MermaidModule> | null = null;
const instances = new Map<string, MermaidInstance>();

const MERMAID_CACHE_LIMIT = 120;
const svgCache = new Map<string, RenderedMermaidSvg>();
const inflightRenders = new Map<string, Promise<RenderedMermaidSvg>>();
let renderCounter = 0;

function loadMermaidModule(): Promise<MermaidModule> {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import("mermaid").catch((err) => {
      mermaidModulePromise = null;
      throw err;
    });
  }
  return mermaidModulePromise;
}

function instanceKey(options: RenderMermaidOptions): string {
  return `${options.theme}\0${options.fontFamily ?? ""}\0${options.deterministic ? "1" : "0"}`;
}

function cacheKey(code: string, options: RenderMermaidOptions): string {
  return `${instanceKey(options)}\0${code}`;
}

async function getMermaidInstance(options: RenderMermaidOptions): Promise<MermaidInstance> {
  const key = instanceKey(options);
  const existing = instances.get(key);
  if (existing) return existing;

  const mod = await loadMermaidModule();
  const recheck = instances.get(key);
  if (recheck) return recheck;

  const instance = mod.createMermaid();
  const fontFamily = options.fontFamily ?? DEFAULT_MERMAID_FONT;
  instance.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: "base",
    themeVariables: buildMermaidThemeVariables(options.theme, fontFamily),
    fontFamily,
    fontSize: 14,
    flowchart: {
      wrappingWidth: 260,
      diagramPadding: 14,
      nodeSpacing: 36,
      rankSpacing: 44,
      curve: "rounded",
    },
    sequence: {
      diagramMarginX: 16,
      diagramMarginY: 14,
      boxMargin: 8,
      messageMargin: 32,
      mirrorActors: false,
    },
    ...(options.deterministic ? { deterministic: true } : {}),
    output: { cssVariables: false },
    limits: {
      maxSourceLength: 50_000,
      maxEdges: 500,
      maxNodes: 300,
    },
  });
  instances.set(key, instance);
  return instance;
}

function rememberSvg(key: string, result: RenderedMermaidSvg): void {
  svgCache.delete(key);
  svgCache.set(key, result);
  if (svgCache.size > MERMAID_CACHE_LIMIT) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) svgCache.delete(oldest);
  }
}

/** Synchronous cache lookup so virtualized rows remount with zero flicker or layout shift. */
export function peekMermaidSvg(
  code: string,
  options: RenderMermaidOptions,
): RenderedMermaidSvg | undefined {
  const trimmed = code.trim();
  if (!trimmed) return undefined;
  const key = cacheKey(trimmed, options);
  const hit = svgCache.get(key);
  if (hit) {
    // Refresh LRU position.
    svgCache.delete(key);
    svgCache.set(key, hit);
  }
  return hit;
}

/**
 * Renders Mermaid diagram source into a self-contained static SVG string using Mermaid v13's
 * DOM-free pipeline. Deduplicates concurrent renders and caches results in a bounded LRU.
 */
export async function renderMermaidSvg(
  code: string,
  options: RenderMermaidOptions,
): Promise<RenderedMermaidSvg> {
  const trimmed = code.trim();
  if (!trimmed) {
    throw new Error("Empty Mermaid diagram");
  }
  const key = cacheKey(trimmed, options);
  const cached = svgCache.get(key);
  if (cached) {
    svgCache.delete(key);
    svgCache.set(key, cached);
    return cached;
  }

  const pending = inflightRenders.get(key);
  if (pending) return pending;

  const task = (async (): Promise<RenderedMermaidSvg> => {
    const instance = await getMermaidInstance(options);
    const id = `ls-mmd-${++renderCounter}`;
    const res = await instance.render(id, trimmed);
    const dims = parseMermaidSvgDimensions(res.svg);
    const rendered: RenderedMermaidSvg = {
      svg: res.svg,
      width: dims.width,
      height: dims.height,
      viewBox: dims.viewBox,
      ...(res.diagramType ? { diagramType: res.diagramType } : {}),
    };
    rememberSvg(key, rendered);
    return rendered;
  })().finally(() => {
    inflightRenders.delete(key);
  });

  inflightRenders.set(key, task);
  return task;
}

export function clearMermaidCacheForTests(): void {
  svgCache.clear();
  inflightRenders.clear();
}
