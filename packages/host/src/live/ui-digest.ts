import type { LiveAxElement, LiveAxSnapshot } from "@linkshell/wire";
import { isSuspiciousEdgeSliver, isValidAxBounds } from "./ax-delta.js";

/**
 * Compact, model-facing description of the frontmost window, attached to tool responses.
 *
 * Why: Gemini Live only sees the clean video frame, and its pixel grounding on small controls
 * (a 48 px Calculator key on a 2560 px display) is off by 5–10 % of the screen. The AX tree knows
 * every labeled control's exact centre, so we hand the model those labels and centres on the same
 * 0–1000 grid it natively grounds in; it can then click by label, or by an exact coordinate.
 */
export interface UiDigest {
  app: string;
  bundle?: string;
  /** Window rect `[x, y, w, h]` on the 0–1000 grid. */
  window?: [number, number, number, number];
  /** `"<label>@x,y"` (0–1000 grid), reading order. */
  controls: string[];
  /** Visible values of static text (e.g. a Calculator display), reading order. */
  readouts?: string[];
  /** Number of labeled controls left out to keep the digest short. */
  more?: number;
}

export const UI_INTERACTIVE_ROLES = new Set([
  "btn",
  "input",
  "textarea",
  "search",
  "tab",
  "link",
  "menu",
  "item",
  "check",
  "radio",
  "slider",
  "combo",
  "popup",
]);

/** Roles that are just containers: a click that lands on one of these hit no control. */
export const UI_BACKGROUND_ROLES = new Set(["other", "group", "window", "scroll", "splitter", "unknown", "layout", ""]);

/** Spoken-style names for controls that carry no label, so icon-only checkboxes/buttons still show up. */
const ROLE_NAMES: Record<string, string> = {
  btn: "按钮",
  check: "复选框",
  radio: "单选",
  tab: "标签页",
  link: "链接",
  input: "输入框",
  textarea: "输入框",
  search: "搜索框",
  combo: "下拉框",
  popup: "弹出菜单",
  slider: "滑块",
  menu: "菜单",
  item: "项目",
};

const to1000 = (v: number): number => Math.max(0, Math.min(1000, Math.round(v * 1000)));

function clean(raw: string | undefined, max = 24): string {
  if (!raw) return "";
  const s = raw.replace(/[\u200e\u200f\u202a-\u202e]/g, "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function centreOf(el: LiveAxElement): [number, number] {
  return [el.b[0] + el.b[2] / 2, el.b[1] + el.b[3] / 2];
}

function insideRect(pt: [number, number], rect: [number, number, number, number] | undefined, pad = 0.004): boolean {
  if (!rect) return true;
  return pt[0] >= rect[0] - pad && pt[0] <= rect[0] + rect[2] + pad && pt[1] >= rect[1] - pad && pt[1] <= rect[1] + rect[3] + pad;
}

function readingOrder(a: { c: [number, number] }, b: { c: [number, number] }): number {
  // Same visual row when centres are within ~1 % of the screen height.
  const dy = a.c[1] - b.c[1];
  if (Math.abs(dy) > 0.01) return dy;
  return a.c[0] - b.c[0];
}

export function buildUiDigest(
  snapshot: LiveAxSnapshot | undefined,
  opts: { maxControls?: number; maxReadouts?: number; includeReadouts?: boolean } = {},
): UiDigest | undefined {
  if (!snapshot) return undefined;
  const maxControls = opts.maxControls ?? 40;
  const maxReadouts = opts.maxReadouts ?? 6;
  const win = snapshot.windowRect;

  const controls: Array<{ label: string; c: [number, number]; interactive: boolean }> = [];
  const readouts: Array<{ label: string; c: [number, number] }> = [];
  const seen = new Set<string>();
  for (const el of snapshot.elements) {
    if (el.dis || !isValidAxBounds(el.b) || isSuspiciousEdgeSliver(el)) continue;
    const c = centreOf(el);
    if (!insideRect(c, win)) continue;
    const interactive = UI_INTERACTIVE_ROLES.has(el.r);
    if (el.r === "text" || el.r === "heading") {
      const value = clean(el.v || el.t, 32);
      if (value) readouts.push({ label: value, c });
      continue;
    }
    const label = clean(el.t) || (interactive ? clean(el.v) : "") || (interactive ? `[${ROLE_NAMES[el.r] ?? el.r}]` : "");
    if (!label) continue;
    const key = `${label}@${to1000(c[0])},${to1000(c[1])}`;
    if (seen.has(key)) continue;
    seen.add(key);
    controls.push({ label, c, interactive });
  }

  // Keep interactive controls first when we must drop some, then present in reading order.
  const ranked = [...controls].sort((a, b) => Number(b.interactive) - Number(a.interactive));
  const kept = ranked.slice(0, maxControls).sort(readingOrder);
  const out: UiDigest = {
    app: clean(snapshot.frontApp.title, 48) || snapshot.frontApp.bundle,
    ...(snapshot.frontApp.bundle ? { bundle: snapshot.frontApp.bundle } : {}),
    ...(win ? { window: [to1000(win[0]), to1000(win[1]), to1000(win[2]), to1000(win[3])] as [number, number, number, number] } : {}),
    controls: kept.map((x) => `${x.label}@${to1000(x.c[0])},${to1000(x.c[1])}`),
  };
  // Big apps (IDEs, browsers) have hundreds of static texts; their "readouts" are just noise.
  if (opts.includeReadouts !== false && readouts.length > 0 && snapshot.elements.length <= 80) {
    out.readouts = readouts.sort(readingOrder).slice(0, maxReadouts).map((r) => r.label);
  }
  if (controls.length > kept.length) out.more = controls.length - kept.length;
  return out;
}

/** Readouts only (static text values), for small-app follow-ups where the controls did not change. */
export function buildUiReadouts(snapshot: LiveAxSnapshot | undefined, max = 6): string[] | undefined {
  if (!snapshot || snapshot.elements.length > 80) return undefined;
  const digest = buildUiDigest(snapshot, { maxControls: 0, maxReadouts: max });
  return digest?.readouts && digest.readouts.length > 0 ? digest.readouts : undefined;
}

/**
 * True when a click hit only an empty container of an app other than the one the model was
 * looking at. Such a click hit no control; worse, it brought that other app to the front.
 */
export function isBackgroundMiss(
  hit: { app: string; role: string; title?: string; bounds?: [number, number, number, number]; bundle?: string } | undefined,
  preFront: { bundle: string; title: string } | undefined,
): boolean {
  if (!hit || !preFront) return false;
  if (!UI_BACKGROUND_ROLES.has(hit.role) || hit.title) return false;
  const sameApp = hit.bundle
    ? hit.bundle === preFront.bundle
    : hit.app.trim().toLowerCase() === preFront.title.trim().toLowerCase();
  if (sameApp) return false;
  const area = hit.bounds ? hit.bounds[2] * hit.bounds[3] : 1;
  return area >= 0.08;
}

function rectContains(b: [number, number, number, number], pt: [number, number]): boolean {
  return pt[0] >= b[0] && pt[0] <= b[0] + b[2] && pt[1] >= b[1] && pt[1] <= b[1] + b[3];
}

function rectDistance(pt: [number, number], b: [number, number, number, number]): number {
  const dx = pt[0] < b[0] ? b[0] - pt[0] : pt[0] > b[0] + b[2] ? pt[0] - (b[0] + b[2]) : 0;
  const dy = pt[1] < b[1] ? b[1] - pt[1] : pt[1] > b[1] + b[3] ? pt[1] - (b[1] + b[3]) : 0;
  return Math.hypot(dx, dy);
}

function controlLabel(el: LiveAxElement): string {
  return clean(el.t) || clean(el.v) || `[${ROLE_NAMES[el.r] ?? el.r}]`;
}

/**
 * Near-miss correction for coordinate clicks. The model's visual estimate of a small control
 * (a Gmail row checkbox is ~20 px) is often a few pixels off and lands on the empty container
 * next to it. If the point is not on any control or labeled text, and exactly one small
 * interactive control sits within ~20 px, aim at that control's centre instead.
 */
export function snapToNearbyControl(
  snapshot: LiveAxSnapshot | undefined,
  pt: [number, number],
  opts: { maxDist?: number; maxArea?: number } = {},
): { point: [number, number]; label: string } | undefined {
  if (!snapshot) return undefined;
  const maxDist = opts.maxDist ?? 0.008;
  const maxArea = opts.maxArea ?? 0.003;
  const usable = snapshot.elements.filter((el) => !el.dis && isValidAxBounds(el.b) && !isSuspiciousEdgeSliver(el));
  // Already on a control, or on a piece of labeled content (a row title, a link text): leave it.
  if (usable.some((el) => rectContains(el.b, pt) && (UI_INTERACTIVE_ROLES.has(el.r) || Boolean(el.t?.trim() || el.v?.trim())))) {
    return undefined;
  }
  const near = usable
    .filter((el) => UI_INTERACTIVE_ROLES.has(el.r) && el.b[2] * el.b[3] <= maxArea)
    .map((el) => ({ el, d: rectDistance(pt, el.b) }))
    .filter((x) => x.d <= maxDist)
    .sort((a, b) => a.d - b.d);
  if (near.length === 0) return undefined;
  // Two candidates about equally close: ambiguous, don't guess.
  if (near.length > 1 && near[1]!.d < near[0]!.d * 1.8 + 0.002) return undefined;
  const el = near[0]!.el;
  return {
    point: [Number((el.b[0] + el.b[2] / 2).toFixed(4)), Number((el.b[1] + el.b[3] / 2).toFixed(4))],
    label: controlLabel(el),
  };
}

/** Controls around a point, ui-style (`"<label>@x,y"`, 0–1000), nearest first. */
export function nearbyControls(
  snapshot: LiveAxSnapshot | undefined,
  pt: [number, number],
  radius = 0.08,
  limit = 8,
): string[] {
  if (!snapshot) return [];
  return snapshot.elements
    .filter((el) => !el.dis && isValidAxBounds(el.b) && !isSuspiciousEdgeSliver(el))
    .filter((el) => UI_INTERACTIVE_ROLES.has(el.r) || Boolean(el.t?.trim()))
    .map((el) => ({ el, d: rectDistance(pt, el.b) }))
    .filter((x) => x.d <= radius)
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map(({ el }) => `${controlLabel(el)}@${to1000(el.b[0] + el.b[2] / 2)},${to1000(el.b[1] + el.b[3] / 2)}`);
}

/** True when the visible controls changed enough that the model needs a fresh map (new page/view). */
export function uiChangedSubstantially(pre: LiveAxSnapshot | undefined, post: LiveAxSnapshot | undefined): boolean {
  if (!post) return false;
  if (!pre) return true;
  if (pre.frontApp.bundle !== post.frontApp.bundle) return true;
  const labels = (s: LiveAxSnapshot) =>
    new Set(s.elements.filter((el) => UI_INTERACTIVE_ROLES.has(el.r) && el.t?.trim()).map((el) => `${el.r}:${el.t!.trim()}`));
  const a = labels(pre);
  const b = labels(post);
  if (a.size === 0 && b.size === 0) return false;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  const union = a.size + b.size - inter;
  return union > 0 && inter / union < 0.6;
}
