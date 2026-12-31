import { isHiddenItem, type TranscriptAdapter, type TimelineItem } from "@linkshell/client-core";
import { timelineItemSearchText } from "./session-helpers";
import "./session-search.css";

export const FIND_ALL_HIGHLIGHT_NAME = "ls-find-all";
export const FIND_CURRENT_HIGHLIGHT_NAME = "ls-find-current";

const MAX_SESSION_SEARCH_MATCHES = 2000;

interface HighlightRegistryLike {
  set(name: string, highlight: unknown): void;
  delete(name: string): boolean;
}

type HighlightConstructorLike = new (...ranges: AbstractRange[]) => unknown;

function getHighlightApi(): {
  registry: HighlightRegistryLike;
  HighlightCtor: HighlightConstructorLike;
} | null {
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return null;
  const registry = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights;
  const HighlightCtor = (globalThis as unknown as { Highlight?: HighlightConstructorLike }).Highlight;
  if (!registry || typeof registry.set !== "function" || typeof HighlightCtor !== "function") {
    return null;
  }
  return { registry, HighlightCtor };
}

/**
 * True when the runtime supports the CSS Custom Highlight API (`CSS.highlights` + `Highlight`).
 * Electron 44 / Chromium 152+, Safari 17.2+, and Firefox 140+ support this natively; JSDOM and
 * older engines gracefully fall back to DOM `<mark>` wrapping.
 */
export function supportsCustomHighlights(): boolean {
  return getHighlightApi() !== null;
}

export interface SessionSearchMatch {
  itemId: string;
  occurrenceInItem: number;
  charStart: number;
  charEnd: number;
  globalIndex: number;
}

const lowerTextCache = new WeakMap<TimelineItem, string>();

function cachedLowerSearchText(item: TimelineItem): string {
  let lower = lowerTextCache.get(item);
  if (lower === undefined) {
    lower = timelineItemSearchText(item).toLowerCase();
    lowerTextCache.set(item, lower);
  }
  return lower;
}

/**
 * Data-layer search across ALL timeline items (including off-screen virtualized entries).
 * Tracks every non-overlapping match offset so `i / N` totals and Next/Prev navigation stay exact.
 */
export function collectSessionSearchMatches(
  items: readonly TimelineItem[] | undefined,
  query: string,
  adapter?: TranscriptAdapter,
): SessionSearchMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle || !items || items.length === 0) return [];
  const matches: SessionSearchMatch[] = [];
  const len = needle.length;
  for (const item of items) {
    if (adapter && isHiddenItem(item, adapter)) continue;
    const lower = cachedLowerSearchText(item);
    if (!lower) continue;
    let cursor = 0;
    let occurrenceInItem = 0;
    let idx = lower.indexOf(needle, cursor);
    while (idx !== -1) {
      matches.push({
        itemId: item.id,
        occurrenceInItem,
        charStart: idx,
        charEnd: idx + len,
        globalIndex: matches.length,
      });
      if (matches.length >= MAX_SESSION_SEARCH_MATCHES) {
        return matches;
      }
      occurrenceInItem += 1;
      cursor = idx + len;
      idx = lower.indexOf(needle, cursor);
    }
  }
  return matches;
}

const SKIP_HIGHLIGHT_SELECTOR = [
  ".ls-turn-user-meta",
  ".ls-turn-agent-actions",
  ".ls-code-header",
  ".ls-md-table-actions",
  ".ls-image-hover-actions",
  ".ls-copy-status",
  ".ls-sr-only",
  "[aria-hidden='true']",
].join(",");

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DETAILS",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "SUMMARY",
  "TABLE",
  "TD",
  "TH",
  "TR",
  "UL",
]);

function closestBlockElement(node: Text, stopAt: Element): Element {
  let el: Element | null = node.parentElement;
  while (el && el !== stopAt) {
    if (BLOCK_TAGS.has(el.tagName)) return el;
    el = el.parentElement;
  }
  return stopAt;
}

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

function collectRangesInElement(root: Element, lowerNeedle: string): Range[] {
  const doc = root.ownerDocument;
  if (!doc || typeof doc.createTreeWalker !== "function" || typeof doc.createRange !== "function") {
    return [];
  }

  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const text = node.nodeValue;
      if (!text) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(SKIP_HIGHLIGHT_SELECTOR)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  // Build a block-separated flat buffer mapping character ranges back to exact DOM Text nodes.
  // Keeping adjacent inline spans (e.g. Shiki syntax tokens) contiguous allows multi-token queries
  // like `const count` to highlight losslessly without mutating a single DOM node.
  const segments: TextSegment[] = [];
  const chunks: string[] = [];
  let offset = 0;
  let lastBlock: Element | null = null;
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const block = closestBlockElement(textNode, root);
    if (lastBlock !== null && block !== lastBlock) {
      chunks.push("\n");
      offset += 1;
    }
    lastBlock = block;
    const value = textNode.nodeValue ?? "";
    if (value.length > 0) {
      segments.push({ node: textNode, start: offset, end: offset + value.length });
      chunks.push(value);
      offset += value.length;
    }
    current = walker.nextNode();
  }

  if (segments.length === 0) return [];
  const lower = chunks.join("").toLowerCase();
  const needleLen = lowerNeedle.length;
  const ranges: Range[] = [];

  let segIdx = 0;
  let matchIdx = lower.indexOf(lowerNeedle, 0);
  while (matchIdx !== -1) {
    const matchEnd = matchIdx + needleLen;
    while (segIdx < segments.length && segments[segIdx]!.end <= matchIdx) {
      segIdx += 1;
    }
    if (segIdx >= segments.length) break;

    const startSeg = segments[segIdx]!;
    let endSegIdx = segIdx;
    while (endSegIdx < segments.length && segments[endSegIdx]!.end < matchEnd) {
      endSegIdx += 1;
    }
    if (endSegIdx < segments.length) {
      const endSeg = segments[endSegIdx]!;
      const startOffset = matchIdx - startSeg.start;
      const endOffset = matchEnd - endSeg.start;
      if (
        startOffset >= 0 &&
        startOffset <= startSeg.node.length &&
        endOffset >= 0 &&
        endOffset <= endSeg.node.length
      ) {
        const range = doc.createRange();
        range.setStart(startSeg.node, startOffset);
        range.setEnd(endSeg.node, endOffset);
        ranges.push(range);
      }
    }
    matchIdx = lower.indexOf(lowerNeedle, matchEnd);
  }

  return ranges;
}

export function clearSessionHighlights(): void {
  const api = getHighlightApi();
  if (!api) return;
  api.registry.delete(FIND_ALL_HIGHLIGHT_NAME);
  api.registry.delete(FIND_CURRENT_HIGHLIGHT_NAME);
}

/**
 * DOM-layer Custom Highlight API painter: walks mounted `[data-turn-item-id]` elements inside
 * `container` via `TreeWalker` and registers `ls-find-all` + `ls-find-current` into `CSS.highlights`.
 * Returns the active match's `Range` (if currently mounted) so callers can scroll it cleanly into view.
 */
export function applySessionHighlights(
  container: HTMLElement | null,
  query: string,
  active?: { itemId?: string; occurrenceInItem?: number },
): Range | null {
  const api = getHighlightApi();
  if (!api) return null;

  const lowerNeedle = query.trim().toLowerCase();
  if (!container || !lowerNeedle) {
    api.registry.delete(FIND_ALL_HIGHLIGHT_NAME);
    api.registry.delete(FIND_CURRENT_HIGHLIGHT_NAME);
    return null;
  }

  const allRanges: Range[] = [];
  let activeRange: Range | null = null;
  const itemEls = container.querySelectorAll<HTMLElement>("[data-turn-item-id]");
  const targetItemId = active?.itemId;
  const targetOcc = Math.max(0, active?.occurrenceInItem ?? 0);

  for (const itemEl of itemEls) {
    const itemId = itemEl.dataset.turnItemId;
    const itemRanges = collectRangesInElement(itemEl, lowerNeedle);
    if (itemRanges.length === 0) continue;

    if (itemId && itemId === targetItemId) {
      const clampedOcc = Math.min(targetOcc, itemRanges.length - 1);
      for (let i = 0; i < itemRanges.length; i++) {
        const range = itemRanges[i]!;
        if (i === clampedOcc && activeRange === null) {
          activeRange = range;
        } else {
          allRanges.push(range);
        }
      }
    } else {
      for (const range of itemRanges) {
        allRanges.push(range);
      }
    }
  }

  if (allRanges.length > 0) {
    api.registry.set(FIND_ALL_HIGHLIGHT_NAME, new api.HighlightCtor(...allRanges));
  } else {
    api.registry.delete(FIND_ALL_HIGHLIGHT_NAME);
  }

  if (activeRange) {
    api.registry.set(FIND_CURRENT_HIGHLIGHT_NAME, new api.HighlightCtor(activeRange));
  } else {
    api.registry.delete(FIND_CURRENT_HIGHLIGHT_NAME);
  }

  return activeRange;
}

/**
 * Scrolls `scroller` so a highlighted `Range` rests comfortably inside the visible viewport.
 * Returns `false` when layout rects aren't measurable (e.g. JSDOM), letting callers fall back.
 */
export function scrollHighlightRangeIntoView(
  scroller: HTMLElement | null,
  range: Range | null,
): boolean {
  if (!scroller || !range || typeof range.getBoundingClientRect !== "function") return false;
  const rangeRect = range.getBoundingClientRect();
  const scrollerRect = scroller.getBoundingClientRect();
  if (
    scrollerRect.height <= 0 ||
    (rangeRect.height === 0 && rangeRect.width === 0)
  ) {
    return false;
  }
  const margin = Math.min(84, scrollerRect.height * 0.2);
  const visibleTop = scrollerRect.top + margin;
  const visibleBottom = scrollerRect.bottom - margin;
  if (rangeRect.top >= visibleTop && rangeRect.bottom <= visibleBottom) {
    return true;
  }
  const targetTop =
    scroller.scrollTop +
    (rangeRect.top - scrollerRect.top) -
    (scrollerRect.height - rangeRect.height) * 0.42;
  scroller.scrollTop = Math.max(0, targetTop);
  return true;
}
