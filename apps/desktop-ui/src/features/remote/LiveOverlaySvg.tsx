import { useEffect, useRef, type JSX } from "react";
import type { LiveMode, LiveOverlayColor, LiveOverlayItem } from "@linkshell/wire";
import type { LiveOverlayFrame } from "../../core/live-store";
import "./LiveOverlaySvg.css";

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_SVG_OVERLAY_BYTES = 65_536;

/** Canonical SVG tag allowlist; all active/scriptable/embedding/external elements are excluded. */
const CANONICAL_SVG_TAGS: Readonly<Record<string, string>> = {
  svg: "svg",
  g: "g",
  defs: "defs",
  symbol: "symbol",
  clippath: "clipPath",
  mask: "mask",
  pattern: "pattern",
  marker: "marker",
  path: "path",
  circle: "circle",
  ellipse: "ellipse",
  rect: "rect",
  line: "line",
  polyline: "polyline",
  polygon: "polygon",
  text: "text",
  tspan: "tspan",
  textpath: "textPath",
  lineargradient: "linearGradient",
  radialgradient: "radialGradient",
  stop: "stop",
  filter: "filter",
  fegaussianblur: "feGaussianBlur",
  feoffset: "feOffset",
  feblend: "feBlend",
  fecolormatrix: "feColorMatrix",
  fedropshadow: "feDropShadow",
  feflood: "feFlood",
  fecomposite: "feComposite",
  femerge: "feMerge",
  femergenode: "feMergeNode",
  title: "title",
  desc: "desc",
  use: "use",
  style: "style",
};

const HREF_ALLOWED_TAGS = new Set([
  "use",
  "textpath",
  "lineargradient",
  "radialgradient",
  "pattern",
]);

const BLOCKED_ATTR_NAMES = new Set([
  "src",
  "srcdoc",
  "srcset",
  "action",
  "formaction",
  "poster",
  "ping",
  "data",
  "form",
  "xmlns",
]);

const LOCAL_ID_RE = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const LOCAL_FRAG_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;
const CSS_URL_RE = /url\s*\(\s*(['"]?)([^)'"]*?)\1\s*\)/gi;

function hasForbiddenSchemeOrCss(raw: string): boolean {
  let compact = "";
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) > 0x20) compact += raw[i]!;
  }
  compact = compact.toLowerCase();
  return (
    compact.includes("javascript:") ||
    compact.includes("vbscript:") ||
    compact.includes("data:") ||
    compact.includes("file:") ||
    compact.includes("ftp:") ||
    compact.includes("blob:") ||
    compact.includes("http:") ||
    compact.includes("https:") ||
    compact.includes("//") ||
    compact.includes("expression(") ||
    compact.includes("@import") ||
    compact.includes("-moz-binding") ||
    compact.includes("behavior:")
  );
}

function sanitizeUrlFunctions(value: string, scopePrefix: string): string | null {
  let rejected = false;
  const rewritten = value.replace(CSS_URL_RE, (_match, _quote: string, target: string) => {
    const trimmed = target.trim();
    if (!LOCAL_FRAG_RE.test(trimmed)) {
      rejected = true;
      return "";
    }
    const id = trimmed.slice(1);
    return `url(#${scopePrefix}${id})`;
  });
  return rejected ? null : rewritten;
}

function sanitizeStyleText(rawCss: string, scopePrefix: string): string | null {
  if (!rawCss.trim() || rawCss.includes("<") || rawCss.includes("\\") || hasForbiddenSchemeOrCss(rawCss)) {
    return null;
  }
  return sanitizeUrlFunctions(rawCss, scopePrefix);
}

function sanitizeSvgAttrValue(
  tagLower: string,
  attrName: string,
  rawValue: string,
  scopePrefix: string,
): { name: string; value: string } | null {
  const lower = attrName.toLowerCase();
  const localLower = lower.includes(":") ? lower.slice(lower.indexOf(":") + 1) : lower;

  // Strip event handlers (`onload`, `onclick`, `onerror`, `onbegin`, etc.) and namespace declarations.
  if (localLower.startsWith("on") || lower.startsWith("xmlns")) return null;
  if (BLOCKED_ATTR_NAMES.has(localLower)) return null;

  // Normalize `xlink:href` -> SVG2 `href` and permit ONLY local fragment `#id` on safe elements.
  if (localLower === "href") {
    if (!HREF_ALLOWED_TAGS.has(tagLower)) return null;
    const trimmed = rawValue.trim();
    if (!LOCAL_FRAG_RE.test(trimmed)) return null;
    return { name: "href", value: `#${scopePrefix}${trimmed.slice(1)}` };
  }

  // Drop any other prefixed attributes (e.g., xml:base, ev:event, xlink:actuate).
  if (lower.includes(":")) return null;

  if (hasForbiddenSchemeOrCss(rawValue)) return null;
  if (localLower === "style" && rawValue.includes("\\")) return null;

  if (localLower === "id") {
    const trimmed = rawValue.trim();
    if (!LOCAL_ID_RE.test(trimmed)) return null;
    return { name: "id", value: `${scopePrefix}${trimmed}` };
  }

  if (/url\s*\(/i.test(rawValue)) {
    const rewritten = sanitizeUrlFunctions(rawValue, scopePrefix);
    if (rewritten === null) return null;
    return { name: attrName, value: rewritten };
  }

  return { name: attrName, value: rawValue };
}

function rebuildSanitizedSvgNode(
  source: Element,
  scopePrefix: string,
  depth: number,
): SVGElement | null {
  if (depth > 24) return null;
  const tagLower = source.localName.toLowerCase();
  const canonicalTag = CANONICAL_SVG_TAGS[tagLower];
  if (!canonicalTag) return null;

  const target = document.createElementNS(SVG_NS, canonicalTag);

  if (tagLower === "style") {
    const safeCss = sanitizeStyleText(source.textContent ?? "", scopePrefix);
    if (!safeCss) return null;
    target.appendChild(document.createTextNode(safeCss));
    return target;
  }

  for (const attr of Array.from(source.attributes)) {
    const safe = sanitizeSvgAttrValue(tagLower, attr.name, attr.value, scopePrefix);
    if (safe) {
      target.setAttribute(safe.name, safe.value);
    }
  }

  // `<use>` without a verified local fragment `href` is a no-op / stripped external ref.
  if (tagLower === "use" && !target.getAttribute("href")) {
    return null;
  }

  for (const child of Array.from(source.childNodes)) {
    if (child.nodeType === 1) {
      const rebuilt = rebuildSanitizedSvgNode(child as Element, scopePrefix, depth + 1);
      if (rebuilt) target.appendChild(rebuilt);
    } else if (child.nodeType === 3) {
      const text = child.nodeValue;
      if (text) target.appendChild(document.createTextNode(text));
    }
  }

  return target;
}

/**
 * Defense-in-depth DOM-based SVG sanitizer for `k: "svg"` overlay items.
 * Parses strictly as `image/svg+xml`, strips XML PIs / DOCTYPEs, enforces an SVG element allowlist
 * (blocking `<script>`, `<foreignObject>`, `<iframe>`, `<image>`, `<a>`, SMIL `<animate>`, etc.),
 * strips all `on*` event handlers, `javascript:`/`data:` schemes, and external URLs, and rebuilds
 * clean namespaced SVG DOM nodes without `innerHTML`.
 */
function buildSanitizedSvgElement(
  rawSvg: string,
  scopePrefix = "",
): SVGSVGElement | null {
  if (typeof rawSvg !== "string" || !rawSvg.trim() || rawSvg.length > MAX_SVG_OVERLAY_BYTES) {
    return null;
  }
  if (typeof DOMParser === "undefined" || typeof document === "undefined") {
    return null;
  }
  const stripped = rawSvg
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .replace(/<!ENTITY[\s\S]*?>/gi, "")
    .trim();
  if (!stripped) return null;

  const doc = new DOMParser().parseFromString(stripped, "image/svg+xml");
  if (doc.getElementsByTagName("parsererror").length > 0) return null;
  const root = doc.documentElement;
  if (!root || root.localName.toLowerCase() !== "svg") return null;

  const rebuilt = rebuildSanitizedSvgNode(root, scopePrefix, 0);
  if (!rebuilt || rebuilt.localName.toLowerCase() !== "svg") return null;
  rebuilt.setAttribute("pointer-events", "none");
  return rebuilt as SVGSVGElement;
}

/** Pure string helper that sanitizes `<svg>` markup and returns safe serialized SVG (or `""` if invalid). */
export function sanitizeSvgMarkup(rawSvg: string, scopePrefix = ""): string {
  const el = buildSanitizedSvgElement(rawSvg, scopePrefix);
  if (!el || typeof XMLSerializer === "undefined") return "";
  return new XMLSerializer().serializeToString(el);
}

interface SpringAxis {
  pos: number;
  vel: number;
  target: number;
}

/**
 * Analytic critically-damped spring step (frame-rate independent across 60/90/120 Hz).
 * `x(t+dt) = target + (dx + (v + ω*dx)*dt) * exp(-ω*dt)`.
 */
export function stepCriticallyDampedSpring(
  axis: SpringAxis,
  omega: number,
  dtSec: number,
): boolean {
  const dt = Math.min(0.05, Math.max(0.001, dtSec));
  const dx = axis.pos - axis.target;
  const decay = Math.exp(-omega * dt);
  const coeff = axis.vel + omega * dx;
  axis.pos = axis.target + (dx + coeff * dt) * decay;
  axis.vel = (axis.vel - omega * coeff * dt) * decay;
  const settled = Math.abs(axis.pos - axis.target) < 0.25 && Math.abs(axis.vel) < 1;
  if (settled) {
    axis.pos = axis.target;
    axis.vel = 0;
  }
  return settled;
}

function colorToken(color: LiveOverlayColor | undefined, mode: LiveMode): string {
  switch (color) {
    case "ok":
      return "var(--ls-ok)";
    case "warn":
      return "var(--ls-waiting)";
    case "danger":
      return "var(--ls-danger)";
    case "accent":
      return "var(--ls-accent)";
    default:
      return mode === "tutor" ? "var(--ls-ok)" : "var(--ls-accent)";
  }
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function resolvePathStroke(
  item: { c?: LiveOverlayColor; hex?: unknown },
  mode: LiveMode,
): string {
  if (typeof item.hex === "string" && HEX_COLOR_RE.test(item.hex)) {
    return item.hex;
  }
  return colorToken(item.c, mode);
}

function resolveFillOpacity(item: { fillOpacity?: unknown }): number {
  if (typeof item.fillOpacity === "number" && Number.isFinite(item.fillOpacity)) {
    return Math.min(1, Math.max(0, item.fillOpacity));
  }
  return 0.24;
}

function createSvgEl<K extends keyof SVGElementTagNameMap>(tag: K): SVGElementTagNameMap[K] {
  return document.createElementNS(SVG_NS, tag);
}

interface ActiveShape {
  el: SVGGElement;
  kind: "box" | "arrow" | "ripple" | "path" | "svg";
  expiresAt: number;
  startedAt: number;
  ttl: number;
  circle?: SVGCircleElement;
  x?: number;
  y?: number;
  svgKey?: string;
}

const DRAWABLE_SVG_SELECTOR = "path, circle, ellipse, rect, polyline, polygon, line";

function animateSvgStrokeDrawIn(svgEl: SVGSVGElement): void {
  if (typeof window === "undefined") return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const shapes = svgEl.querySelectorAll(DRAWABLE_SVG_SELECTOR);
  let idx = 0;
  for (const node of Array.from(shapes)) {
    const geom = node as SVGGeometryElement;
    if (typeof geom.getTotalLength !== "function" || typeof geom.animate !== "function") continue;
    let length: number;
    try {
      length = geom.getTotalLength();
    } catch {
      continue;
    }
    if (!Number.isFinite(length) || length <= 0) continue;
    const stroke = geom.getAttribute("stroke");
    const delay = Math.min(idx * 110, 1400);
    const duration = 320;
    if (stroke && stroke !== "none") {
      geom.style.strokeDasharray = `${length.toFixed(1)}`;
      geom.animate(
        [{ strokeDashoffset: `${length.toFixed(1)}` }, { strokeDashoffset: "0" }],
        { duration, delay, easing: "ease-out", fill: "backwards" },
      );
    } else {
      geom.animate(
        [{ opacity: 0 }, { opacity: 1 }],
        { duration: 220, delay, easing: "ease-out", fill: "backwards" },
      );
    }
    idx += 1;
  }
}

interface LiveOverlaySvgProps {
  width: number;
  height: number;
  mode: LiveMode;
  subscribeOverlay: (listener: (frame: LiveOverlayFrame) => void) => () => void;
  getInitialFrame?: () => LiveOverlayFrame;
}

/**
 * Zero-React-re-render-per-frame `<svg>` vector overlay for Browser / WebRTC stages.
 * All animation updates mutate SVG DOM nodes directly inside `requestAnimationFrame`
 * and halt the loop completely when settled (0% CPU at rest).
 */
export function LiveOverlaySvg({
  width,
  height,
  mode,
  subscribeOverlay,
  getInitialFrame,
}: LiveOverlaySvgProps): JSX.Element {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const shapesLayerRef = useRef<SVGGElement | null>(null);
  const cursorGroupRef = useRef<SVGGElement | null>(null);
  const cursorPathRef = useRef<SVGPathElement | null>(null);
  const cursorHaloRef = useRef<SVGCircleElement | null>(null);
  const cursorLabelGroupRef = useRef<SVGGElement | null>(null);
  const cursorLabelRectRef = useRef<SVGRectElement | null>(null);
  const cursorLabelTextRef = useRef<SVGTextElement | null>(null);

  const sizeRef = useRef({ width, height, mode });
  sizeRef.current = { width, height, mode };

  useEffect(() => {
    const svg = svgRef.current;
    const shapesLayer = shapesLayerRef.current;
    const cursorGroup = cursorGroupRef.current;
    const cursorPath = cursorPathRef.current;
    const cursorHalo = cursorHaloRef.current;
    const labelGroup = cursorLabelGroupRef.current;
    const labelRect = cursorLabelRectRef.current;
    const labelText = cursorLabelTextRef.current;
    if (!svg || !shapesLayer || !cursorGroup || !cursorPath || !cursorHalo || !labelGroup || !labelRect || !labelText) {
      return undefined;
    }

    let rafId = 0;
    let expiryTimerId: ReturnType<typeof setTimeout> | undefined;
    let lastTs = 0;
    let cursorVisible = false;
    let cursorScale = 1;
    let cursorTapAt = -Infinity;
    let minAcceptedEpoch = 0;
    let lastEpoch = 0;
    let lastSeq = 0;
    const axisX: SpringAxis = { pos: 0, vel: 0, target: 0 };
    const axisY: SpringAxis = { pos: 0, vel: 0, target: 0 };
    const activeShapes = new Map<string, ActiveShape>();

    const clearExpiryTimer = () => {
      if (expiryTimerId !== undefined) {
        clearTimeout(expiryTimerId);
        expiryTimerId = undefined;
      }
    };

    const scheduleStaticExpiry = () => {
      clearExpiryTimer();
      let soonest = Infinity;
      for (const shape of activeShapes.values()) {
        if (shape.kind !== "ripple" && shape.expiresAt < soonest) {
          soonest = shape.expiresAt;
        }
      }
      if (!Number.isFinite(soonest)) return;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const delay = Math.max(16, Math.ceil(soonest - now));
      expiryTimerId = setTimeout(() => {
        expiryTimerId = undefined;
        const ts = typeof performance !== "undefined" ? performance.now() : Date.now();
        for (const [id, shape] of activeShapes) {
          if (shape.kind !== "ripple" && ts >= shape.expiresAt) {
            shape.el.remove();
            activeShapes.delete(id);
          }
        }
        scheduleStaticExpiry();
      }, delay);
    };

    const clearShapes = () => {
      clearExpiryTimer();
      for (const entry of activeShapes.values()) {
        entry.el.remove();
      }
      activeShapes.clear();
    };

    const upsertShape = (item: Exclude<LiveOverlayItem, { k: "cursor" }>, now: number) => {
      const { width: w, height: h, mode: m } = sizeRef.current;
      const stroke = colorToken("c" in item ? item.c : undefined, m);
      const existing = activeShapes.get(item.id);
      if (item.k === "svg") {
        const sx = (item.x ?? 0) * w;
        const sy = (item.y ?? 0) * h;
        const sw = Math.max(1, (item.w ?? 1) * w);
        const sh = Math.max(1, (item.h ?? 1) * h);
        const svgKey = `${sx.toFixed(1)}:${sy.toFixed(1)}:${sw.toFixed(1)}:${sh.toFixed(1)}:${item.svg}`;
        const ttl = item.ttl ?? 15_000;
        if (existing && existing.kind === "svg" && existing.svgKey === svgKey) {
          existing.expiresAt = now + ttl;
          existing.ttl = ttl;
          return;
        }
      }
      if (existing) {
        existing.el.remove();
        activeShapes.delete(item.id);
      }

      const g = createSvgEl("g");
      if (item.k === "box") {
        const [rx, ry, rw, rh] = item.r;
        const x = rx * w;
        const y = ry * h;
        const bw = Math.max(8, rw * w);
        const bh = Math.max(8, rh * h);

        const rect = createSvgEl("rect");
        rect.setAttribute("x", x.toFixed(1));
        rect.setAttribute("y", y.toFixed(1));
        rect.setAttribute("width", bw.toFixed(1));
        rect.setAttribute("height", bh.toFixed(1));
        rect.setAttribute("rx", "6");
        rect.setAttribute("fill", stroke);
        rect.setAttribute("fill-opacity", "0.10");
        rect.setAttribute("stroke", stroke);
        rect.setAttribute("stroke-width", "2");
        g.appendChild(rect);

        if (item.label) {
          const textW = Math.min(220, Math.max(36, item.label.length * 7.5 + 14));
          const lx = Math.max(4, Math.min(w - textW - 4, x));
          const ly = y > 26 ? y - 22 : Math.min(h - 22, y + bh + 6);
          const pill = createSvgEl("rect");
          pill.setAttribute("x", lx.toFixed(1));
          pill.setAttribute("y", ly.toFixed(1));
          pill.setAttribute("width", textW.toFixed(1));
          pill.setAttribute("height", "18");
          pill.setAttribute("rx", "4");
          pill.setAttribute("fill", stroke);
          g.appendChild(pill);

          const txt = createSvgEl("text");
          txt.setAttribute("x", (lx + 7).toFixed(1));
          txt.setAttribute("y", (ly + 12.5).toFixed(1));
          txt.setAttribute("fill", "#ffffff");
          txt.setAttribute("font-size", "11");
          txt.setAttribute("font-weight", "600");
          txt.textContent = item.label.slice(0, 28);
          g.appendChild(txt);
        }

        const ttl = item.ttl ?? 3500;
        shapesLayer.appendChild(g);
        activeShapes.set(item.id, { el: g, kind: "box", expiresAt: now + ttl, startedAt: now, ttl });
      } else if (item.k === "arrow") {
        const x1 = item.from[0] * w;
        const y1 = item.from[1] * h;
        const x2 = item.to[0] * w;
        const y2 = item.to[1] * h;
        const dx = x2 - x1;
        const dy = y2 - y1;
        const len = Math.hypot(dx, dy) || 1;
        const cx = (x1 + x2) / 2 - (dy / len) * (len * 0.12);
        const cy = (y1 + y2) / 2 + (dx / len) * (len * 0.12);

        const path = createSvgEl("path");
        path.setAttribute("d", `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`);
        path.setAttribute("fill", "none");
        path.setAttribute("stroke", stroke);
        path.setAttribute("stroke-width", "2");
        path.setAttribute("stroke-linecap", "round");
        g.appendChild(path);

        // Tangent at t = 1 points along (x2 - cx, y2 - cy).
        const angle = Math.atan2(y2 - cy, x2 - cx);
        const headLen = 9;
        const p1x = x2 - headLen * Math.cos(angle - Math.PI / 6);
        const p1y = y2 - headLen * Math.sin(angle - Math.PI / 6);
        const p2x = x2 - headLen * Math.cos(angle + Math.PI / 6);
        const p2y = y2 - headLen * Math.sin(angle + Math.PI / 6);
        const head = createSvgEl("polygon");
        head.setAttribute("points", `${x2.toFixed(1)},${y2.toFixed(1)} ${p1x.toFixed(1)},${p1y.toFixed(1)} ${p2x.toFixed(1)},${p2y.toFixed(1)}`);
        head.setAttribute("fill", stroke);
        g.appendChild(head);

        if (item.label) {
          const textW = Math.min(220, Math.max(36, item.label.length * 7.5 + 14));
          const lx = Math.max(4, Math.min(w - textW - 4, cx - textW / 2));
          const ly = Math.max(4, Math.min(h - 22, cy - 22));
          const pill = createSvgEl("rect");
          pill.setAttribute("x", lx.toFixed(1));
          pill.setAttribute("y", ly.toFixed(1));
          pill.setAttribute("width", textW.toFixed(1));
          pill.setAttribute("height", "18");
          pill.setAttribute("rx", "4");
          pill.setAttribute("fill", stroke);
          g.appendChild(pill);

          const txt = createSvgEl("text");
          txt.setAttribute("x", (lx + 7).toFixed(1));
          txt.setAttribute("y", (ly + 12.5).toFixed(1));
          txt.setAttribute("fill", "#ffffff");
          txt.setAttribute("font-size", "11");
          txt.setAttribute("font-weight", "600");
          txt.textContent = item.label.slice(0, 28);
          g.appendChild(txt);
        }

        const ttl = item.ttl ?? 3500;
        shapesLayer.appendChild(g);
        activeShapes.set(item.id, { el: g, kind: "arrow", expiresAt: now + ttl, startedAt: now, ttl });
      } else if (item.k === "ripple") {
        const cx = item.x * w;
        const cy = item.y * h;
        const circle = createSvgEl("circle");
        circle.setAttribute("cx", cx.toFixed(1));
        circle.setAttribute("cy", cy.toFixed(1));
        circle.setAttribute("r", "4");
        circle.setAttribute("fill", "none");
        circle.setAttribute("stroke", stroke);
        circle.setAttribute("stroke-width", "2");
        circle.setAttribute("stroke-opacity", "0.75");
        g.appendChild(circle);

        const ttl = item.ttl ?? 450;
        shapesLayer.appendChild(g);
        activeShapes.set(item.id, {
          el: g,
          kind: "ripple",
          expiresAt: now + ttl,
          startedAt: now,
          ttl,
          circle,
          x: cx,
          y: cy,
        });
        cursorTapAt = now;
      } else if (item.k === "path" && item.pts.length >= 2) {
        const pathStroke = resolvePathStroke(item as { c?: LiveOverlayColor; hex?: unknown }, m);
        const fillOpacity = resolveFillOpacity(item as { fillOpacity?: unknown });
        const d = item.pts
          .map((pt, idx) => `${idx === 0 ? "M" : "L"} ${(pt[0] * w).toFixed(1)} ${(pt[1] * h).toFixed(1)}`)
          .join(" ") + (item.closed ? " Z" : "");
        const path = createSvgEl("path");
        path.setAttribute("d", d);
        path.setAttribute("stroke", pathStroke);
        path.setAttribute("stroke-width", String(item.w ?? 3));
        path.setAttribute("stroke-linecap", "round");
        path.setAttribute("stroke-linejoin", "round");
        path.setAttribute("fill", item.fill && item.closed ? pathStroke : "none");
        if (item.fill && item.closed) path.setAttribute("fill-opacity", fillOpacity.toFixed(2));
        g.appendChild(path);

        if (item.label) {
          const lx = Math.max(4, Math.min(w - 100, item.pts[0]![0] * w));
          const ly = Math.max(20, item.pts[0]![1] * h - 8);
          const txt = createSvgEl("text");
          txt.setAttribute("x", lx.toFixed(1));
          txt.setAttribute("y", ly.toFixed(1));
          txt.setAttribute("fill", pathStroke);
          txt.setAttribute("font-size", "11");
          txt.setAttribute("font-weight", "600");
          txt.textContent = item.label.slice(0, 28);
          g.appendChild(txt);
        }

        const ttl = item.ttl ?? 15_000;
        shapesLayer.appendChild(g);
        activeShapes.set(item.id, { el: g, kind: "path", expiresAt: now + ttl, startedAt: now, ttl });
      } else if (item.k === "svg") {
        const safeId = item.id.replace(/[^A-Za-z0-9_-]/g, "_");
        const sanitized = buildSanitizedSvgElement(item.svg, `ls-${safeId}-`);
        if (!sanitized) return;

        const sx = (item.x ?? 0) * w;
        const sy = (item.y ?? 0) * h;
        const sw = Math.max(1, (item.w ?? 1) * w);
        const sh = Math.max(1, (item.h ?? 1) * h);
        const svgKey = `${sx.toFixed(1)}:${sy.toFixed(1)}:${sw.toFixed(1)}:${sh.toFixed(1)}:${item.svg}`;
        sanitized.setAttribute("x", sx.toFixed(1));
        sanitized.setAttribute("y", sy.toFixed(1));
        sanitized.setAttribute("width", sw.toFixed(1));
        sanitized.setAttribute("height", sh.toFixed(1));
        if (!sanitized.getAttribute("preserveAspectRatio")) {
          sanitized.setAttribute("preserveAspectRatio", "xMidYMid meet");
        }
        g.setAttribute("data-live-svg-id", item.id);
        g.setAttribute("pointer-events", "none");
        g.appendChild(sanitized);

        const ttl = item.ttl ?? 15_000;
        shapesLayer.appendChild(g);
        animateSvgStrokeDrawIn(sanitized);
        activeShapes.set(item.id, {
          el: g,
          kind: "svg",
          expiresAt: now + ttl,
          startedAt: now,
          ttl,
          svgKey,
        });
      }
    };

    const updateCursorLabel = (label: string | undefined, stroke: string) => {
      if (!label) {
        labelGroup.setAttribute("opacity", "0");
        return;
      }
      const trimmed = label.slice(0, 24);
      const pillW = Math.min(180, Math.max(28, trimmed.length * 7 + 12));
      labelRect.setAttribute("width", pillW.toFixed(1));
      labelRect.setAttribute("fill", stroke);
      labelText.textContent = trimmed;
      labelGroup.setAttribute("opacity", "1");
    };

    const renderCursor = () => {
      if (!cursorVisible) {
        cursorGroup.setAttribute("opacity", "0");
        return;
      }
      const { width: w, height: h } = sizeRef.current;
      cursorGroup.setAttribute("opacity", "1");
      cursorGroup.setAttribute(
        "transform",
        `translate(${axisX.pos.toFixed(1)}, ${axisY.pos.toFixed(1)}) scale(${cursorScale.toFixed(3)})`,
      );
      const pillW = Number(labelRect.getAttribute("width") || "32");
      const flipX = axisX.pos + 16 + pillW > w - 6 ? -pillW - 8 : 14;
      const flipY = axisY.pos + 28 > h - 6 ? -20 : 12;
      labelGroup.setAttribute("transform", `translate(${flipX.toFixed(1)}, ${flipY.toFixed(1)})`);
    };

    const tick = (ts: number) => {
      rafId = 0;
      const now = ts || performance.now();
      const dt = lastTs > 0 ? (now - lastTs) / 1000 : 1 / 60;
      lastTs = now;

      let needsMore = false;

      if (cursorVisible) {
        const omega = sizeRef.current.mode === "tutor" ? 18 : 24;
        const settledX = stepCriticallyDampedSpring(axisX, omega, dt);
        const settledY = stepCriticallyDampedSpring(axisY, omega, dt);
        const tapElapsed = now - cursorTapAt;
        if (tapElapsed >= 0 && tapElapsed < 120) {
          const p = tapElapsed / 120;
          cursorScale = 1 - 0.14 * Math.sin(p * Math.PI);
          needsMore = true;
        } else {
          cursorScale = 1;
        }
        renderCursor();
        if (!settledX || !settledY) needsMore = true;
      }

      for (const [id, shape] of activeShapes) {
        if (now >= shape.expiresAt) {
          shape.el.remove();
          activeShapes.delete(id);
          continue;
        }
        if (shape.kind === "ripple" && shape.circle) {
          const p = Math.max(0, Math.min(1, (now - shape.startedAt) / shape.ttl));
          const eased = 1 - (1 - p) ** 3;
          const r = 4 + 22 * eased;
          shape.circle.setAttribute("r", r.toFixed(1));
          shape.circle.setAttribute("stroke-opacity", (0.75 * (1 - p)).toFixed(3));
          needsMore = true;
        }
      }

      if (needsMore) {
        rafId = requestAnimationFrame(tick);
      } else {
        lastTs = 0;
      }
    };

    const scheduleTick = () => {
      if (!rafId && typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(tick);
      }
    };

    const applyFrame = (frame: LiveOverlayFrame) => {
      if (frame.epoch < minAcceptedEpoch) return;
      if (frame.epoch < lastEpoch) return;
      if (frame.epoch === lastEpoch && frame.seq !== 0 && frame.seq <= lastSeq) return;
      if (frame.epoch > minAcceptedEpoch && frame.dimmed) {
        minAcceptedEpoch = frame.epoch;
      }
      lastEpoch = frame.epoch;
      lastSeq = frame.seq;

      svg.style.opacity = frame.dimmed ? "0.22" : "1";
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();

      if (frame.items.length === 0) {
        cursorVisible = false;
        renderCursor();
        clearShapes();
        return;
      }

      const { width: w, height: h, mode: m } = sizeRef.current;
      let sawCursor = false;
      const seenIds = new Set<string>();

      for (const item of frame.items) {
        if (item.k === "cursor") {
          sawCursor = true;
          const tx = item.x * w;
          const ty = item.y * h;
          if (!cursorVisible) {
            axisX.pos = tx;
            axisX.vel = 0;
            axisY.pos = ty;
            axisY.vel = 0;
            cursorVisible = true;
          }
          axisX.target = tx;
          axisY.target = ty;
          const stroke = colorToken(undefined, m);
          cursorPath.setAttribute("fill", stroke);
          cursorHalo.setAttribute("fill", stroke);
          updateCursorLabel(item.label, stroke);
          if (item.s === "click") cursorTapAt = now;
        } else {
          seenIds.add(item.id);
          upsertShape(item, now);
        }
      }

      if (!sawCursor) {
        cursorVisible = false;
      }
      const hasSvg = frame.items.some((item) => item.k === "svg");
      const appendSvg = frame.items.some((item) => item.k === "svg" && item.append === true);
      const hasPath = frame.items.some((item) => item.k === "path");
      for (const [id, entry] of activeShapes) {
        if (entry.kind === "ripple") continue;
        if (entry.kind === "svg" && (!hasSvg || appendSvg) && now < entry.expiresAt) continue;
        if (entry.kind === "path" && !hasPath && now < entry.expiresAt) continue;
        if (!seenIds.has(id)) {
          entry.el.remove();
          activeShapes.delete(id);
        }
      }
      renderCursor();
      scheduleStaticExpiry();
      scheduleTick();
    };

    const initial = getInitialFrame?.();
    if (initial && initial.items.length > 0) {
      applyFrame(initial);
    }

    const unsubscribe = subscribeOverlay(applyFrame);
    return () => {
      unsubscribe();
      if (rafId && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      clearShapes();
    };
  }, [getInitialFrame, subscribeOverlay]);

  return (
    <svg
      ref={svgRef}
      className="ls-live-overlay-svg"
      viewBox={`0 0 ${Math.max(1, width)} ${Math.max(1, height)}`}
      aria-hidden="true"
    >
      <g ref={shapesLayerRef} />
      <g ref={cursorGroupRef} opacity="0">
        <circle ref={cursorHaloRef} cx="0" cy="0" r="10" opacity="0.18" />
        <path
          ref={cursorPathRef}
          d="M 0 0 L 0 15.5 L 4.2 12 L 7.6 18 L 10 16.8 L 6.7 10.9 L 12 10.4 Z"
          stroke="#ffffff"
          strokeWidth="1.25"
          strokeLinejoin="round"
        />
        <g ref={cursorLabelGroupRef} opacity="0">
          <rect ref={cursorLabelRectRef} x="0" y="0" width="44" height="18" rx="4" />
          <text
            ref={cursorLabelTextRef}
            x="6"
            y="12.5"
            fill="#ffffff"
            fontSize="11"
            fontWeight="600"
          />
        </g>
      </g>
    </svg>
  );
}
