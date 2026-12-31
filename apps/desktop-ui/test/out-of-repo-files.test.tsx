import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type { TimelineItem } from "@linkshell/client-core";
import { RpcError } from "@linkshell/wire";
import { DialogProvider } from "../src/primitives";
import { DESKTOP_LOCAL, type Connection } from "../src/core";
import { MarkdownView, clearParsedMarkdownForTests } from "../src/features/session/MarkdownView";
import {
  buildOutOfRepoFallbackCandidates,
  extractSessionFileHints,
  resolveEffectiveFilePath,
} from "../src/features/inspector/session-file-resolver";
import { FileViewerTabPanel } from "../src/features/inspector/FileViewerTabPanel";
import {
  getInspectorScopeTabs,
  inspectorTabsStore,
  openFileTabInInspector,
} from "../src/features/inspector/inspector-tabs-store";

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("out-of-repo file references & resolution", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearParsedMarkdownForTests();
    inspectorTabsStore.setState({ byScope: {}, drafts: {}, closedByScope: {} });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  it("never nests a clickable <code> inside an <a> file link, and resolves bare file:line & ../sibling links", () => {
    const cwd = "/Volumes/m4-external/Projects/product-dev/tifenxia-fe";
    const md = [
      "查看 [`teaching_speech.py`](file:///Volumes/m4-external/Projects/product-dev/serverx/student_assistant/services/teaching_speech.py#L411) 和 [SDK](../expo-react-native-mc/docs/sdk-line-contract-boundary.md#L10)。",
      "",
      "也参考 `bench.py:42-58`。",
    ].join("\n");

    act(() => {
      root.render(
        <MarkdownView
          text={md}
          computerKey={DESKTOP_LOCAL}
          sessionId="sess-1"
          cwd={cwd}
        />,
      );
    });

    // 1. Backtick-wrapped filename inside an <a> link must NOT render a nested interactive <code role="button">
    const link = host.querySelector<HTMLAnchorElement>("a.ls-md-file-link")!;
    expect(link).not.toBeNull();
    const innerCode = link.querySelector("code")!;
    expect(innerCode).not.toBeNull();
    expect(innerCode.getAttribute("role")).toBeNull();
    expect(innerCode.getAttribute("tabindex")).toBeNull();

    // Clicking the inner <code> opens ONLY the full out-of-repo target (never cwd/teaching_speech.py)
    act(() => {
      innerCode.click();
    });
    const tabsAfterLink = getInspectorScopeTabs(DESKTOP_LOCAL, "sess-1").tabs.filter(
      (t) => t.kind === "file",
    );
    expect(tabsAfterLink).toHaveLength(1);
    expect(tabsAfterLink[0]?.path).toBe(
      "/Volumes/m4-external/Projects/product-dev/serverx/student_assistant/services/teaching_speech.py",
    );
    expect(tabsAfterLink[0]?.lineSpec).toBe(
      "/Volumes/m4-external/Projects/product-dev/serverx/student_assistant/services/teaching_speech.py#L411",
    );

    // 2. Relative `../` link resolves cleanly to the normalized sibling-repo path
    const sdkLink = Array.from(host.querySelectorAll<HTMLAnchorElement>("a.ls-md-file-link"))[1]!;
    act(() => {
      sdkLink.click();
    });
    const tabsAfterSdk = getInspectorScopeTabs(DESKTOP_LOCAL, "sess-1").tabs.filter(
      (t) => t.kind === "file",
    );
    expect(tabsAfterSdk.map((t) => t.path)).toContain(
      "/Volumes/m4-external/Projects/product-dev/expo-react-native-mc/docs/sdk-line-contract-boundary.md",
    );

    // 3. Bare `bench.py:42-58` inline code is clickable with line range intact
    const benchCode = host.querySelector<HTMLElement>('code[role="button"]')!;
    expect(benchCode).not.toBeNull();
    expect(benchCode.textContent).toBe("bench.py:42-58");
    act(() => {
      benchCode.click();
    });
    const benchTab = getInspectorScopeTabs(DESKTOP_LOCAL, "sess-1").tabs.find(
      (t) => t.path?.endsWith("/bench.py"),
    );
    expect(benchTab?.lineSpec).toBe(`${cwd}/bench.py#L42-L58`);
  });

  it("extracts session file hints and builds ordered out-of-repo fallback candidates", () => {
    const cwd = "/Volumes/m4-external/Projects/product-dev/tifenxia-fe";
    const items: TimelineItem[] = [
      {
        id: "a1",
        kind: "agent",
        text: [
          "已对照 [teaching_speech.py](file:///Volumes/m4-external/Projects/product-dev/serverx/student_assistant/services/teaching_speech.py) 与 [cuotixia-fe](file:///Volumes/m4-external/Projects/product-dev/cuotixia-fe)。",
          "报告输出在 `/Users/nickname4th/.gemini/antigravity/brain/abc/teaching-cost-diagram.html`。",
        ].join("\n"),
        streaming: false,
      },
    ];

    expect(resolveEffectiveFilePath("../cuotixia-fe/src/App.tsx", cwd)).toBe(
      "/Volumes/m4-external/Projects/product-dev/cuotixia-fe/src/App.tsx",
    );

    const hints = extractSessionFileHints(items, cwd);
    expect(hints.files).toContain(
      "/Volumes/m4-external/Projects/product-dev/serverx/student_assistant/services/teaching_speech.py",
    );
    expect(hints.externalDirs).toContain("/Volumes/m4-external/Projects/product-dev/serverx");
    expect(hints.externalDirs).toContain("/Volumes/m4-external/Projects/product-dev/cuotixia-fe");
    expect(hints.externalDirs).toContain("/Users/nickname4th/.gemini/antigravity/brain/abc");

    // 1. Bare filename mentioned earlier in session resolves to exact session path first
    expect(
      buildOutOfRepoFallbackCandidates(`${cwd}/teaching_speech.py`, cwd, items)[0],
    ).toBe(
      "/Volumes/m4-external/Projects/product-dev/serverx/student_assistant/services/teaching_speech.py",
    );

    // 2. Sibling-repo relative path resolves via parent directory
    expect(
      buildOutOfRepoFallbackCandidates(
        `${cwd}/expo-react-native-mc/docs/sdk-line-contract-boundary.md`,
        cwd,
        items,
      ),
    ).toContain(
      "/Volumes/m4-external/Projects/product-dev/expo-react-native-mc/docs/sdk-line-contract-boundary.md",
    );

    // 3. Repo-relative path from an external repo mentioned in the session resolves via externalDirs
    expect(
      buildOutOfRepoFallbackCandidates(`${cwd}/src/components/device-view.tsx`, cwd, items),
    ).toContain(
      "/Volumes/m4-external/Projects/product-dev/cuotixia-fe/src/components/device-view.tsx",
    );
  });

  it("seamlessly loads an out-of-repo file in FileViewerTabPanel when clicked via bare filename or sibling repo path", async () => {
    const cwd = "/Volumes/m4-external/Projects/product-dev/tifenxia-fe";
    const realPath =
      "/Volumes/m4-external/Projects/product-dev/serverx/student_assistant/services/teaching_speech.py";
    const sessionId = "sess-out";

    const readCalls: string[] = [];
    const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "fs.read") {
        const reqPath = String(params.path);
        readCalls.push(reqPath);
        if (reqPath === realPath) {
          return {
            path: realPath,
            size: 28,
            modifiedAt: 1_700_000_000_000,
            kind: "text",
            text: "def synthesize_speech():\n  pass\n",
            truncated: false,
          };
        }
        throw RpcError.app("not_found", `找不到文件：${reqPath}`);
      }
      return {};
    });

    const store = createStore(() => ({
      status: "online",
      machine: { platform: "darwin", features: ["fileManage", "projectFiles"] },
      views: {
        [sessionId]: {
          items: [
            {
              id: "msg-1",
              kind: "agent",
              text: `参考 [teaching_speech.py](file://${realPath})`,
              streaming: false,
            },
          ],
        },
      },
    }));

    const connection = {
      computer: { key: DESKTOP_LOCAL, machine: { id: "m4", name: "M4", platform: "darwin" } },
      store,
      link: { call },
    } as unknown as Connection;

    const speculativePath = `${cwd}/teaching_speech.py`;
    openFileTabInInspector(DESKTOP_LOCAL, sessionId, `${speculativePath}#L42`);

    await act(async () => {
      root.render(
        <DialogProvider>
          <FileViewerTabPanel
            computerKey={DESKTOP_LOCAL}
            sessionId={sessionId}
            tabId={`file:${speculativePath}`}
            connection={connection}
            online
            cwd={cwd}
            filePath={speculativePath}
            lineSpec={`${speculativePath}#L42`}
          />
        </DialogProvider>,
      );
    });
    await flushAsync();
    await flushAsync();

    expect(readCalls).toEqual([speculativePath, realPath]);
    expect(host.textContent).toContain("def synthesize_speech():");
    expect(host.textContent).not.toContain("找不到文件");
    // Tab metadata is retargeted to the resolved real path (preserving #L anchor) for tooltips, Copy Path & dedup
    const tab = getInspectorScopeTabs(DESKTOP_LOCAL, sessionId).tabs.find(
      (t) => t.id === `file:${speculativePath}`,
    );
    expect(tab?.path).toBe(realPath);
    expect(tab?.lineSpec).toBe(`${realPath}#L42`);
  });
});
