import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { TimelineItem } from "@linkshell/client-core";
import type { Row } from "../src/lib/timeline-rows";

vi.mock("@/lib/observability", () => ({ captureClientError: vi.fn() }));
vi.mock("@/lib/locale", () => ({ useLocale: () => ({ pick: (copy: { en: string }) => copy.en }) }));
vi.mock("@/components/fixed-text", () => ({ Text: "Text" }));
vi.mock("@/theme/colors", () => ({ colors: { tertiaryLabel: "#888" } }));
vi.mock("@/theme/type", () => ({ type: { footnote: {} } }));

const { ContentBoundary } = await import("../src/components/content-boundary");
const { ROW_FALLBACK_COPY, RowBoundary, rowResetKey } = await import("../src/components/timeline/row-boundary");

const agent = (text: string): TimelineItem => ({ kind: "agent", id: "a1", ts: 1, text }) as TimelineItem;
const itemRow = (item: TimelineItem): Row => ({ type: "item", key: item.id, item, gap: 8 });

type State = { failed: boolean; failedKey: unknown };
const props = (resetKey: unknown) => ({ resetKey, source: "timeline-row", fallback: null, children: null });

/** React's two static steps after a child throws, then the next render's props. */
function failOn(resetKey: unknown): State {
  const caught = { failed: false, failedKey: undefined, ...ContentBoundary.getDerivedStateFromError() } as State;
  return { ...caught, ...ContentBoundary.getDerivedStateFromProps(props(resetKey), caught) };
}
function rerender(state: State, resetKey: unknown): State {
  return { ...state, ...ContentBoundary.getDerivedStateFromProps(props(resetKey), state) };
}

describe("timeline row boundary", () => {
  it("wraps a row in a content boundary keyed on the row's item, with a one-line fallback", () => {
    const item = agent("hello");
    const row = itemRow(item);
    const tree = RowBoundary({ row, children: "content" }) as ReactElement<{ source: string; resetKey: unknown; fallback: ReactElement; children: unknown }>;
    expect(tree.type).toBe(ContentBoundary);
    expect(tree.props.source).toBe("timeline-row");
    expect(tree.props.resetKey).toBe(item);
    expect(tree.props.children).toBe("content");
    const fallback = (tree.props.fallback.type as () => ReactElement<{ numberOfLines: number; children: string }>)();
    expect(fallback.props.numberOfLines).toBe(1);
    expect(fallback.props.children).toBe("This item can't be shown");
  });

  it("uses the desktop's words in all three languages", () => {
    expect(ROW_FALLBACK_COPY).toEqual({ zh: "这条内容无法显示", en: "This item can't be shown", ja: "この項目は表示できません" });
  });

  it("keeps a failed row on its fallback while its item is unchanged, and retries once the item changes", () => {
    const item = agent("$$\\frac{1}{$$");
    const failed = failOn(rowResetKey(itemRow(item)));
    expect(failed.failed).toBe(true);
    // The row rebuilt around the same item (another row changed): still the fallback.
    expect(rerender(failed, rowResetKey(itemRow(item))).failed).toBe(true);
    // The item itself changed (the next streamed text): another try.
    expect(rerender(failed, rowResetKey(itemRow(agent("$$\\frac{1}{2}$$")))).failed).toBe(false);
  });

  it("retries in a recycled cell that now draws another row", () => {
    const steps: Row = { type: "steps", key: "steps-1", steps: [], open: false, gap: 2 };
    const failed = failOn(rowResetKey(steps));
    expect(rerender(failed, rowResetKey(steps)).failed).toBe(true);
    expect(rerender(failed, rowResetKey(itemRow(agent("next")))).failed).toBe(false);
  });
});
