import { act, useRef, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type { ClientStore, SessionView } from "@linkshell/client-core";
import type { PortInfo } from "@linkshell/wire";
import type { Computer, Connection } from "../src/core/connections";
import { engine } from "../src/core/engine";
import { clearHighlightCacheForTests, useHighlight } from "../src/core/markdown-shiki";
import { sessionDiffSignatureFromView } from "../src/features/inspector/ChangesPanel";
import { dirtyTabIdsInScope } from "../src/features/inspector/InspectorWorkbench";
import { samePortList } from "../src/features/inspector/PreviewPanel";
import { useRemoteComputer } from "../src/features/remote/use-remote-computer";
import { ErrorBoundary, setPrimitiveLocale } from "../src/primitives";
import { useAnchorPositionFallback } from "../src/primitives/utils";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function toolItem(id: string, newText: string) {
  return {
    kind: "tool",
    id,
    title: `Edit ${id}`,
    toolKind: "edit",
    status: "completed",
    content: [{ type: "diff", path: `src/${id}.ts`, oldText: "a\n", newText }],
    output: "",
    ts: 1,
  };
}

function viewOf(items: unknown[]): SessionView {
  return { items, index: {} } as unknown as SessionView;
}

describe("render-path selectors and caches", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    engine.state.setState({ computers: [], localComputer: undefined, connection: undefined });
    vi.restoreAllMocks();
  });

  it("keeps the session diff signature for streamed text and changes it when a diff does", () => {
    const edit = toolItem("one", "b\n");
    const agent = { kind: "agent", id: "a1", text: "hel", ts: 2 };
    const first = viewOf([edit, agent]);
    const signature = sessionDiffSignatureFromView(first);
    expect(signature).toContain("src/one.ts");
    // Same array: the cached answer.
    expect(sessionDiffSignatureFromView(first)).toBe(signature);
    // A streamed chunk replaces the agent row and the array, not the tool row.
    const streamed = viewOf([edit, { ...agent, text: "hello" }]);
    expect(sessionDiffSignatureFromView(streamed)).toBe(signature);
    // A replaced diff part changes it.
    const edited = viewOf([toolItem("one", "b\nc\n"), agent]);
    expect(sessionDiffSignatureFromView(edited)).not.toBe(signature);
    expect(sessionDiffSignatureFromView(undefined)).toBe("");
  });

  it("names the dirty tabs of one scope only", () => {
    const drafts = {
      "local::s1|file:a": {},
      "local::s1|file:b": {},
      "local::s2|file:c": {},
    };
    expect(dirtyTabIdsInScope(drafts, "local::s1")).toBe("file:a\nfile:b");
    expect(dirtyTabIdsInScope(drafts, "local::s3")).toBe("");
  });

  it("treats an unchanged port poll as the same list", () => {
    const a: PortInfo[] = [{ port: 5173, process: "node", http: true, title: "Vite" }];
    expect(samePortList(a, [{ port: 5173, process: "node", http: true, title: "Vite" }])).toBe(true);
    expect(samePortList(a, [{ port: 5173, process: "node", http: true, title: "Vite 2" }])).toBe(false);
    expect(samePortList(a, [])).toBe(false);
  });

  it("useHighlight returns nothing while disabled", () => {
    clearHighlightCacheForTests();
    let tokens: unknown = "unset";
    function Probe({ enabled }: { enabled: boolean }) {
      tokens = useHighlight("const a = 1;\n".repeat(50), "ts", enabled);
      return null;
    }
    act(() => root.render(<Probe enabled={false} />));
    expect(tokens).toBeUndefined();
  });

  it("useRemoteComputer re-renders for status, not for streamed events", () => {
    const computer = {
      key: "remote-1",
      gateway: "wss://gw",
      machine: { id: "m1", name: "Mac", platform: "darwin", online: true, via: "account" },
    } as unknown as Computer;
    const store = createStore(() => ({
      status: "online",
      machine: { platform: "darwin", agents: [] },
      views: {} as Record<string, unknown>,
    })) as unknown as ClientStore;
    const connection = { computer, store } as unknown as Connection;
    engine.state.setState({ computers: [computer], connection });

    let renders = 0;
    let linkStatus = "";
    function Probe() {
      renders += 1;
      linkStatus = useRemoteComputer("remote-1").linkStatus;
      return null;
    }
    act(() => root.render(<Probe />));
    const settled = renders;
    expect(linkStatus).toBe("online");

    act(() => {
      store.setState({ views: { s1: { items: [] } } } as never);
      store.setState({ views: { s1: { items: [{}] } } } as never);
    });
    expect(renders).toBe(settled);

    act(() => store.setState({ status: "connecting" } as never));
    expect(renders).toBeGreaterThan(settled);
    expect(linkStatus).toBe("connecting");
  });

  it("useAnchorPositionFallback keeps its style object when a scroll moves nothing", () => {
    // jsdom has no `CSS`; a browser without anchor positioning is what runs this path.
    vi.stubGlobal("CSS", { supports: () => false });
    let renders = 0;
    let style: unknown;
    function Probe() {
      renders += 1;
      const anchor = useRef<HTMLButtonElement | null>(null);
      const floating = useRef<HTMLDivElement | null>(null);
      style = useAnchorPositionFallback(
        true,
        anchor as RefObject<HTMLElement | null>,
        floating as RefObject<HTMLElement | null>,
        "bottom-start",
      );
      return (
        <>
          <button ref={anchor} type="button" />
          <div ref={floating} />
        </>
      );
    }
    act(() => root.render(<Probe />));
    const first = style;
    const settled = renders;
    expect(first).toBeDefined();
    act(() => {
      for (let i = 0; i < 5; i += 1) window.dispatchEvent(new Event("scroll"));
    });
    // React may render once more before it bails out on an equal state; a new object each
    // time would render on every scroll event.
    expect(renders).toBeLessThanOrEqual(settled + 1);
    expect(style).toBe(first);
    vi.unstubAllGlobals();
  });

  it("ErrorBoundary inline variant renders one line with a retry, card variant unchanged", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    setPrimitiveLocale("en");
    let crash = true;
    function Row() {
      if (crash) throw new Error("boom");
      return <span>row ok</span>;
    }
    act(() =>
      root.render(
        <ErrorBoundary variant="inline">
          <Row />
        </ErrorBoundary>,
      ),
    );
    const inline = container.querySelector(".ls-error-boundary--inline");
    expect(inline).not.toBeNull();
    expect(inline?.getAttribute("role")).toBe("alert");
    expect(container.querySelector(".ls-error-boundary__card")).toBeNull();
    expect(inline?.textContent).toContain("This item can't be shown");
    const retry = inline?.querySelector("button");
    expect(retry?.textContent).toContain("Try again");
    crash = false;
    act(() => retry?.click());
    expect(container.textContent).toBe("row ok");

    crash = true;
    act(() =>
      root.render(
        <ErrorBoundary key="card">
          <Row />
        </ErrorBoundary>,
      ),
    );
    expect(container.querySelector(".ls-error-boundary__card")).not.toBeNull();
    expect(container.textContent).toContain("Copy error summary");
    setPrimitiveLocale("zh");
  });
});
