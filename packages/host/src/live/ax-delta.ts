import type { LiveAxElement, LiveAxSnapshot } from "@linkshell/wire";

/**
 * Normalizes model-shortened AX element IDs (empirically `gemini-4-live` occasionally
 * emits `"1"`, `"#12"`, `"E12"`, `"[e12]"`, or `"id=e12"` instead of `"e1"` / `"e12"`).
 */
export function normalizeAxId(rawId: string): string {
  const trimmed = rawId
    .trim()
    .replace(/^[["']+|[\]"']+$/g, "")
    .replace(/^id\s*=\s*/i, "")
    .replace(/^#/, "")
    .trim();
  if (/^\d+$/.test(trimmed)) return `e${trimmed}`;
  if (/^E(\d+)$/.test(trimmed)) return `e${trimmed.slice(1)}`;
  return trimmed;
}

function cleanText(value: string | undefined): string {
  if (!value) return "";
  return value.replace(/[\r\n\t]+/g, " ").replace(/"/g, "'").trim();
}

function fmtRect(b: [number, number, number, number]): string {
  return `${b[0].toFixed(3)},${b[1].toFixed(3)},${b[2].toFixed(3)},${b[3].toFixed(3)}`;
}

function formatElement(el: LiveAxElement): string {
  const parts = [`${el.id} ${el.r}`];
  const title = cleanText(el.t);
  if (title) parts.push(`"${title}"`);
  const val = cleanText(el.v);
  if (val) parts.push(`val="${val}"`);
  parts.push(`[${fmtRect(el.b)}]`);
  if (el.ax && el.ax.length > 0) parts.push(`ax=${el.ax.join(",")}`);
  if (el.f) parts.push("focus");
  if (el.dis) parts.push("disabled");
  return parts.join(" ");
}

function elementSignature(el: LiveAxElement): string {
  return `${el.r}|${el.t ?? ""}|${el.v ?? ""}|${fmtRect(el.b)}|${(el.ax ?? []).join(",")}|${el.f ? 1 : 0}|${el.dis ? 1 : 0}`;
}

export interface EncodedAxUpdate {
  text: string;
  isDelta: boolean;
  seq: number;
  unchanged: boolean;
}

export interface AxElementRecord {
  element: LiveAxElement;
  seq: number;
  appBundle: string;
  displayId: string;
}

export interface NearbyAxElementSummary {
  id: string;
  role: string;
  title?: string;
  center: [number, number];
  distance: number;
}

const MAX_AX_HISTORY = 10;

/** Returns true when normalized bounds `[x, y, w, h]` describe a visible on-screen rectangle. */
export function isValidAxBounds(b: [number, number, number, number]): boolean {
  const [bx, by, bw, bh] = b;
  if (!Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bw) || !Number.isFinite(bh)) return false;
  if (bw <= 0.0005 || bh <= 0.0005) return false;
  if (bx + bw <= 0.001 || by + bh <= 0.001 || bx >= 0.999 || by >= 0.999) return false;
  return true;
}

export function axElementCenter(b: [number, number, number, number]): [number, number] {
  const cx = Math.min(1, Math.max(0, b[0] + b[2] / 2));
  const cy = Math.min(1, Math.max(0, b[1] + b[3] / 2));
  return [Number(cx.toFixed(4)), Number(cy.toFixed(4))];
}

/** Euclidean distance from a normalized point `[x, y]` to the closest point on rect `[bx, by, bw, bh]` (`0` when inside). */
export function axRectDistance(point: [number, number], b: [number, number, number, number]): number {
  const [px, py] = point;
  const [bx, by, bw, bh] = b;
  const dx = px < bx ? bx - px : px > bx + bw ? px - (bx + bw) : 0;
  const dy = py < by ? by - py : py > by + bh ? py - (by + bh) : 0;
  return Math.hypot(dx, dy);
}

function normalizeMatchText(raw: string | undefined): string {
  if (!raw) return "";
  return raw.toLowerCase().replace(/[\s\u3000]+/g, " ").trim();
}

/** Checks whether an AX element's title or value semantically matches a requested UI text label. */
export function axElementMatchesText(el: LiveAxElement, query: string): boolean {
  const q = normalizeMatchText(query);
  if (!q) return false;
  const candidates = [normalizeMatchText(el.t), normalizeMatchText(el.v)].filter(Boolean);
  if (candidates.length === 0) return false;
  for (const c of candidates) {
    if (c === q || c.includes(q)) return true;
    if (c.length >= 2 && q.includes(c)) return true;
  }
  return false;
}

/**
 * Detects degenerate unlabeled elements clamped against the extreme screen edges (e.g. off-screen
 * scrolled web nodes or Finder desktop edge slivers at `y >= 0.985`) while keeping real Dock icons
 * (which carry role `btn` and a non-empty app title).
 */
export function isSuspiciousEdgeSliver(el: LiveAxElement): boolean {
  const [bx, by, bw, bh] = el.b;
  const [, cy] = axElementCenter(el.b);
  const hasLabel = Boolean(el.t?.trim() || el.v?.trim());
  if (hasLabel || el.r === "btn" || el.r === "menuitem" || el.r === "tab") return false;
  const nearBottomOrTopEdge = cy >= 0.985 || cy <= 0.005;
  const nearLeftOrRightEdge = bx + bw <= 0.008 || bx >= 0.992;
  const thinSliver = bw <= 0.02 || bh <= 0.02;
  return (nearBottomOrTopEdge || nearLeftOrRightEdge) && thinSliver;
}

/**
 * Compact single-line AX serializer with incremental delta encoding (~75% token reduction
 * inside the same frontmost window) plus a bounded snapshot history ring buffer for
 * AX ID drift detection and recovery.
 */
export class AxDeltaEncoder {
  private last?: LiveAxSnapshot;
  private history: LiveAxSnapshot[] = [];
  private lastSignatures = new Map<string, string>();
  private lastKey = "";

  reset(): void {
    this.last = undefined;
    this.history = [];
    this.lastSignatures.clear();
    this.lastKey = "";
  }

  latest(): LiveAxSnapshot | undefined {
    return this.last;
  }

  /** Serializes a complete non-delta AX snapshot (used by stateless per-turn REST adapters like `GeminiActionAdapter`). */
  formatFull(snapshot: LiveAxSnapshot | undefined = this.last): string {
    if (!snapshot) return "";
    const headerParts = [
      `AX#${snapshot.seq}`,
      `app=${snapshot.frontApp.bundle || "unknown"}`,
      `win="${cleanText(snapshot.frontApp.title)}"`,
      `sparse=${snapshot.sparse ? 1 : 0}`,
    ];
    if (snapshot.windowRect) headerParts.push(`rect=${fmtRect(snapshot.windowRect)}`);
    return [`[${headerParts.join(" ")}]`, ...snapshot.elements.map(formatElement)].join("\n");
  }

  findElement(rawId: string): LiveAxElement | undefined {
    const normalized = normalizeAxId(rawId);
    return this.last?.elements.find((el) => el.id === normalized || el.id === rawId.trim());
  }

  /**
   * Searches recent snapshots (newest to oldest) for an element by ID, optionally requiring
   * its bounds to have been near `near`. Used to recover original title/role when an `[eN]` tag
   * drifts onto a different element in a newer snapshot.
   */
  findElementInHistory(
    rawId: string,
    opts: { near?: [number, number]; maxDistance?: number; excludeLatest?: boolean } = {},
  ): AxElementRecord | undefined {
    const normalized = normalizeAxId(rawId);
    const trimmed = rawId.trim();
    const maxDist = opts.maxDistance ?? 0.14;
    const startIdx = opts.excludeLatest ? this.history.length - 2 : this.history.length - 1;
    for (let i = startIdx; i >= 0; i--) {
      const snap = this.history[i]!;
      const el = snap.elements.find((item) => item.id === normalized || item.id === trimmed);
      if (!el) continue;
      if (opts.near) {
        if (!isValidAxBounds(el.b)) continue;
        if (axRectDistance(opts.near, el.b) > maxDist) continue;
      }
      return {
        element: el,
        seq: snap.seq,
        appBundle: snap.frontApp.bundle,
        displayId: snap.display.id,
      };
    }
    return undefined;
  }

  /** Finds the best matching element in the latest snapshot by visible text (and optional role/near hint). */
  findMatchingElement(opts: {
    text: string;
    role?: string;
    near?: [number, number];
    maxDistance?: number;
  }): LiveAxElement | undefined {
    if (!this.last) return undefined;
    const q = normalizeMatchText(opts.text);
    if (!q) return undefined;
    const maxDist = opts.maxDistance ?? 0.22;

    let best: LiveAxElement | undefined;
    let bestScore = -Infinity;
    for (const el of this.last.elements) {
      if (!isValidAxBounds(el.b) || isSuspiciousEdgeSliver(el)) continue;
      if (opts.role && el.r !== opts.role) continue;
      if (!axElementMatchesText(el, q)) continue;
      const dist = opts.near ? axRectDistance(opts.near, el.b) : 0;
      if (opts.near && dist > maxDist) continue;

      const tNorm = normalizeMatchText(el.t);
      let score = tNorm === q ? 100 : tNorm.includes(q) ? 70 : 50;
      if (opts.near) {
        const [cx, cy] = axElementCenter(el.b);
        const centerDist = Math.hypot(cx - opts.near[0], cy - opts.near[1]);
        score -= dist * 120 + centerDist * 40;
      }
      // Prefer tighter interactive targets over huge container groups.
      score -= Math.min(20, el.b[2] * el.b[3] * 40);
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  }

  /** Returns up to `limit` valid elements in the latest snapshot closest to `point` for drift diagnostics. */
  findNearbyElements(point: [number, number], maxDistance = 0.18, limit = 5): NearbyAxElementSummary[] {
    if (!this.last) return [];
    const scored: Array<NearbyAxElementSummary & { centerDist: number }> = [];
    for (const el of this.last.elements) {
      if (!isValidAxBounds(el.b) || isSuspiciousEdgeSliver(el)) continue;
      const rectDist = axRectDistance(point, el.b);
      if (rectDist > maxDistance) continue;
      const center = axElementCenter(el.b);
      const centerDist = Math.hypot(center[0] - point[0], center[1] - point[1]);
      scored.push({
        id: el.id,
        role: el.r,
        ...(el.t?.trim() ? { title: cleanText(el.t).slice(0, 48) } : {}),
        center,
        distance: Number(rectDist.toFixed(4)),
        centerDist,
      });
    }
    scored.sort((a, b) => a.distance - b.distance || a.centerDist - b.centerDist);
    return scored.slice(0, limit).map(({ centerDist: _cd, ...rest }) => rest);
  }

  private recordSnapshot(snapshot: LiveAxSnapshot, sameContentAsLast: boolean): void {
    if (sameContentAsLast && this.history.length > 0) {
      this.history[this.history.length - 1] = snapshot;
      return;
    }
    this.history.push(snapshot);
    if (this.history.length > MAX_AX_HISTORY) {
      this.history.shift();
    }
  }

  /**
   * Finds the smallest interactive button-like element covering normalized `(x, y)`.
   * Used by the safety guard so `click_xy` cannot bypass sensitive-button confirmation.
   */
  findElementAtPoint(x: number, y: number): LiveAxElement | undefined {
    if (!this.last) return undefined;
    const INTERACTIVE = new Set(["btn", "menuitem", "link", "check", "radio", "switch", "tab"]);
    let best: LiveAxElement | undefined;
    let bestArea = 0.08;
    for (const el of this.last.elements) {
      if (!INTERACTIVE.has(el.r)) continue;
      const [bx, by, bw, bh] = el.b;
      if (x < bx || x > bx + bw || y < by || y > by + bh) continue;
      const area = bw * bh;
      if (area > 0 && area < bestArea) {
        bestArea = area;
        best = el;
      }
    }
    return best;
  }

  encode(snapshot: LiveAxSnapshot): EncodedAxUpdate {
    const key = `${snapshot.display.id}|${snapshot.frontApp.bundle}|${snapshot.frontApp.pid}|${cleanText(snapshot.frontApp.title)}`;
    if (this.last && key === this.lastKey && snapshot.hash === this.last.hash) {
      if (snapshot.seq >= this.last.seq) {
        this.last = snapshot;
        this.recordSnapshot(snapshot, true);
      }
      return { text: "", isDelta: true, seq: snapshot.seq, unchanged: true };
    }

    const nextSigs = new Map<string, string>();
    for (const el of snapshot.elements) {
      nextSigs.set(el.id, elementSignature(el));
    }

    if (this.last && key === this.lastKey && this.last.elements.length > 0) {
      const prevById = new Map<string, LiveAxElement>();
      for (const item of this.last.elements) prevById.set(item.id, item);
      const added: LiveAxElement[] = [];
      const changed: string[] = [];
      const removed: string[] = [];

      for (const el of snapshot.elements) {
        const prevSig = this.lastSignatures.get(el.id);
        const curSig = nextSigs.get(el.id)!;
        if (prevSig === undefined) {
          added.push(el);
        } else if (prevSig !== curSig) {
          changed.push(this.formatDiffLine(el, prevById.get(el.id)!));
        }
      }
      for (const oldId of this.lastSignatures.keys()) {
        if (!nextSigs.has(oldId)) removed.push(oldId);
      }

      const mutationCount = added.length + changed.length + removed.length;
      const denom = Math.max(1, Math.max(this.last.elements.length, snapshot.elements.length));
      if (mutationCount === 0) {
        this.last = snapshot;
        this.recordSnapshot(snapshot, true);
        this.lastSignatures = nextSigs;
        return { text: "", isDelta: true, seq: snapshot.seq, unchanged: true };
      }

      if (mutationCount / denom < 0.3) {
        const lines = [
          `[AX_DELTA#${snapshot.seq} base=${this.last.seq} sparse=${snapshot.sparse ? 1 : 0}]`,
          ...changed,
          ...added.map((el) => `+${formatElement(el)}`),
          ...(removed.length > 0 ? [`-${removed.join(",")}`] : []),
        ];
        this.last = snapshot;
        this.recordSnapshot(snapshot, false);
        this.lastSignatures = nextSigs;
        return { text: lines.join("\n"), isDelta: true, seq: snapshot.seq, unchanged: false };
      }
    }

    const headerParts = [
      `AX#${snapshot.seq}`,
      `app=${snapshot.frontApp.bundle || "unknown"}`,
      `win="${cleanText(snapshot.frontApp.title)}"`,
      `sparse=${snapshot.sparse ? 1 : 0}`,
    ];
    if (snapshot.windowRect) headerParts.push(`rect=${fmtRect(snapshot.windowRect)}`);
    const lines = [`[${headerParts.join(" ")}]`, ...snapshot.elements.map(formatElement)];
    this.last = snapshot;
    this.recordSnapshot(snapshot, false);
    this.lastSignatures = nextSigs;
    this.lastKey = key;
    return { text: lines.join("\n"), isDelta: false, seq: snapshot.seq, unchanged: false };
  }

  private formatDiffLine(next: LiveAxElement, prev: LiveAxElement): string {
    const parts = [`~${next.id}`];
    if (next.r !== prev.r) parts.push(next.r);
    if (next.t !== prev.t) parts.push(`"${cleanText(next.t)}"`);
    if (next.v !== prev.v) parts.push(`val="${cleanText(next.v)}"`);
    if (fmtRect(next.b) !== fmtRect(prev.b)) parts.push(`[${fmtRect(next.b)}]`);
    if ((next.ax ?? []).join(",") !== (prev.ax ?? []).join(",")) parts.push(`ax=${(next.ax ?? []).join(",")}`);
    if (Boolean(next.f) !== Boolean(prev.f)) parts.push(next.f ? "focus" : "!focus");
    if (Boolean(next.dis) !== Boolean(prev.dis)) parts.push(next.dis ? "disabled" : "!disabled");
    return parts.join(" ");
  }
}
