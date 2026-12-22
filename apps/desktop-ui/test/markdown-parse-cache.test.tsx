import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// remark-gfm's attacher runs once per processor, i.e. once per Markdown parse.
const parses = vi.hoisted(() => ({ count: 0 }));
vi.mock("remark-gfm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("remark-gfm")>();
  return {
    default: function countingGfm(this: unknown, ...args: unknown[]) {
      parses.count += 1;
      return (actual.default as (...a: unknown[]) => unknown).apply(this, args);
    },
  };
});

import { I18nProvider } from "../src/core";
import { MarkdownView, clearParsedMarkdownForTests } from "../src/features/session/MarkdownView";

describe("MarkdownView parse cache", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearParsedMarkdownForTests();
    parses.count = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const show = (text: string, extra: { streaming?: boolean; searchQuery?: string } = {}) =>
    act(() => {
      root.render(
        <I18nProvider>
          <MarkdownView text={text} cwd="/repo" {...extra} />
        </I18nProvider>,
      );
    });

  const hide = () =>
    act(() => {
      root.render(<I18nProvider>{null}</I18nProvider>);
    });

  it("does not parse a finished block again when its row mounts again", () => {
    const text = "| a | b |\n| - | - |\n| 1 | 2 |";
    show(text);
    expect(parses.count).toBe(1);
    expect(container.querySelector("table")).not.toBeNull();

    hide();
    expect(container.querySelector("table")).toBeNull();
    show(text);
    expect(parses.count).toBe(1);
    expect(container.querySelector("td")?.textContent).toBe("1");
  });

  it("parses again when what the components depend on changes, and never caches a streaming tail", () => {
    show("needle in text");
    show("needle in text", { searchQuery: "needle" });
    expect(parses.count).toBe(2);
    expect(container.querySelector("mark.ls-search-mark")?.textContent).toBe("needle");

    hide();
    show("partial **answer", { streaming: true });
    hide();
    show("partial **answer", { streaming: true });
    expect(parses.count).toBe(4);
  });
});
