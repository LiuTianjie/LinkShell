import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type {
  ClientActions,
  ClientState,
  ClientStore,
  HostLink,
  HostStreams,
  SessionView,
} from "@linkshell/client-core";
import {
  RpcError,
  type DirectoryEntry,
  type GitDiffFile,
  type McpApp,
  type PortInfo,
  type SessionSummary,
  type TerminalInfo,
} from "@linkshell/wire";
import {
  GO_TO_LINE_EVENT,
  QUOTE_SELECTION_EVENT,
  REOPEN_TAB_EVENT,
  dispatchDesktopCommand,
  getActiveDesktopPlatform,
} from "../src/bridge";
import type { Computer, Connection } from "../src/core/connections";
import { draftKeyFor } from "../src/core/composer-draft";
import { engine } from "../src/core/engine";
import { I18nProvider, setDesktopLocalePreference } from "../src/core/i18n";
import { routerStore } from "../src/core/router-store";
import { resetDesktopStorageForTests } from "../src/core/storage";
import { composerQuotes } from "../src/features/session/composer-quotes";
import {
  FileViewerTabPanel,
  InspectorWorkbench,
  openInspectorTab,
  reopenLastClosedInspectorTab,
  reorderInspectorTabs,
  resetInspectorTabsForTests,
} from "../src/features/inspector";
import {
  applyEditorIndent,
  buildFileBreadcrumbSegments,
  computeFileBreadcrumbLayout,
  formatCodeQuoteSource,
} from "../src/features/inspector/FileViewerTabPanel";
import { computeDisambiguatedFileTabLabels } from "../src/features/inspector/InspectorWorkbench";
import {
  closeInspectorTab,
  getInspectorScopeTabs,
  openFileTabInInspector,
} from "../src/features/inspector/inspector-tabs-store";
import {
  getTerminalStageController,
  resetTerminalStagesForTests,
  searchTerminalLines,
} from "../src/features/inspector/terminal-runtime";
import {
  DialogProvider,
  clearToasts,
  toastStore,
} from "../src/primitives";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

interface MockRig {
  connection: Connection;
  callSpy: ReturnType<typeof vi.fn>;
  sendSpy: ReturnType<typeof vi.fn>;
  emitNotification: (method: string, payload: unknown) => void;
}

function createRig(overrides?: {
  computerKey?: string;
  sessionId?: string;
  cwd?: string;
  fileContents?: Record<string, { kind: "text" | "binary"; text?: string; size: number }>;
  dirEntries?: Record<string, DirectoryEntry[]>;
  gitFiles?: GitDiffFile[];
  terminals?: TerminalInfo[];
  terminalReplay?: Record<string, string>;
  ports?: PortInfo[];
  mcpApps?: McpApp[];
}): MockRig {
  const computerKey = overrides?.computerKey ?? "comp-local";
  const sessionId = overrides?.sessionId ?? "sess-1";
  const cwd = overrides?.cwd ?? "/Users/dev/project";
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const liveTerminals: TerminalInfo[] = [...(overrides?.terminals ?? [])];
  let termCounter = liveTerminals.length + 1;

  const sendSpy = vi.fn(async (_sid: string, _blocks: unknown[]) => undefined);

  const callSpy = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "git.info":
        return { git: { branch: "main" } };
      case "git.diff":
        return {
          branch: "main",
          files: overrides?.gitFiles ?? [],
        };
      case "fs.list": {
        const requested = String(params.path || cwd);
        return {
          path: requested,
          parent: requested === "/" ? undefined : requested.replace(/\/[^/]+$/, "") || "/",
          home: "/Users/dev",
          entries: overrides?.dirEntries?.[requested] ?? [],
        };
      }
      case "fs.upload":
        return { path: `${String(params.dir)}/${String(params.name)}` };
      case "fs.read": {
        const path = String(params.path ?? "");
        const found = overrides?.fileContents?.[path] ?? {
          kind: "text" as const,
          text: "const one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\n",
          size: 64,
        };
        return {
          path,
          size: found.size,
          modifiedAt: 1700000000000,
          kind: found.kind,
          text: found.text,
          truncated: false,
        };
      }
      case "fs.write":
        return { ok: true, size: String(params.text ?? "").length, modifiedAt: 1700000001000 };
      case "desktop.openPath":
        return { ok: true };
      case "terminals.list":
        return { terminals: [...liveTerminals] };
      case "terminals.create": {
        const id = `term-${termCounter++}`;
        const created: TerminalInfo = {
          id,
          cwd: String(params.cwd ?? cwd),
          sessionId,
          cols: 80,
          rows: 24,
          createdAt: Date.now(),
          activeAt: Date.now(),
          title: `zsh-${id}`,
        };
        liveTerminals.push(created);
        return { terminal: created };
      }
      case "terminals.attach": {
        const id = String(params.terminalId);
        return {
          terminal:
            liveTerminals.find((t) => t.id === id) ?? {
              id,
              cwd,
              cols: 80,
              rows: 24,
              createdAt: Date.now(),
            },
          replay:
            overrides?.terminalReplay?.[id] ??
            "build started\r\nwarning: unused var\r\nBuild finished cleanly\r\n",
          reset: true,
          seq: 1,
        };
      }
      case "terminals.input":
      case "terminals.resize":
      case "terminals.detach":
      case "terminals.close":
        return {};
      case "ports.list":
        return { ports: overrides?.ports ?? [] };
      case "mcp.apps":
        return { apps: overrides?.mcpApps ?? [] };
      default:
        return {};
    }
  });

  const link: HostLink = {
    call: callSpy as unknown as HostLink["call"],
    on: (method: string, handler: (payload: unknown) => void) => {
      let set = listeners.get(method);
      if (!set) {
        set = new Set();
        listeners.set(method, set);
      }
      set.add(handler);
      return () => set?.delete(handler);
    },
    onOnline: () => () => undefined,
  } as unknown as HostLink;

  const session: SessionSummary = {
    id: sessionId,
    agent: "codex",
    title: "IDE Session",
    cwd,
    state: "idle",
    updatedAt: Date.now(),
    createdAt: Date.now(),
    unread: 0,
  };

  const machine = {
    id: computerKey,
    name: "Mac Studio",
    platform: "darwin",
    arch: "arm64",
    version: "0.4.156",
    protocol: 5,
    home: "/Users/dev",
    features: ["gitDiff", "fileManage", "projectFiles", "sessionTerminals"],
    agents: [
      {
        id: "codex",
        label: "Codex",
        installed: true,
        capabilities: { mcpApps: true },
      },
    ],
  };

  const storeActions = {
    send: sendSpy,
    loadTasks: vi.fn(async () => []),
    stopTask: vi.fn(async () => undefined),
    loadTaskOutput: vi.fn(async () => ({ text: "", start: 0, size: 0 })),
    loadSubagents: vi.fn(async () => []),
    openSubagent: vi.fn(async () => true),
    closeSubagent: vi.fn(() => undefined),
    loadSides: vi.fn(async () => []),
    askSide: vi.fn(async () => undefined),
    cancelSide: vi.fn(async () => undefined),
    closeSide: vi.fn(async () => undefined),
    removeWorktree: vi.fn(async () => undefined),
  };

  const clientState = {
    status: "online",
    machine,
    sessions: { [sessionId]: session },
    views: {
      [sessionId]: {
        items: [],
        state: "idle",
        pendingPermissions: [],
        configOptions: [],
      } as unknown as SessionView,
    },
    subagentViews: {},
    subagents: {},
    tasks: {},
    sides: {},
    unread: {},
    lastSeen: {},
    ...storeActions,
  } as unknown as ClientState & ClientActions;

  const store: ClientStore = createStore<ClientState & ClientActions>(() => clientState);

  const computer: Computer = {
    key: computerKey,
    source: "local",
    label: "Mac Studio",
    machine,
  } as unknown as Computer;

  const connection: Connection = {
    computer,
    link,
    streams: {} as HostStreams,
    store,
    sessions: {
      acquire: () => () => undefined,
    },
    close: vi.fn(),
  } as unknown as Connection;

  engine.state.setState({
    localComputer: computer,
    computers: [computer],
    connection,
  });

  return {
    connection,
    callSpy,
    sendSpy,
    emitNotification: (method, payload) => {
      for (const fn of listeners.get(method) ?? []) {
        fn(payload);
      }
    },
  };
}

async function flushAsync(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe("Stage 2 Inspector IDE Polish & Quote Loop", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetDesktopStorageForTests();
    resetInspectorTabsForTests();
    resetTerminalStagesForTests();
    composerQuotes.getState().resetCache();
    clearToasts();
    setDesktopLocalePreference("zh");
    routerStore.setState({
      inspectorOpen: true,
      inspectorTab: "new-tab",
      inspectorTabRequestSeq: 0,
      inspectorWidth: 460,
      bottomDockOpen: false,
      bottomDockHeight: 260,
    });
    window.__LINKSHELL_CONFIG__ = {
      previewOrigin: "http://127.0.0.1:41999",
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    window.getSelection()?.removeAllRanges();
    clearToasts();
    composerQuotes.getState().resetCache();
    resetTerminalStagesForTests();
    resetInspectorTabsForTests();
    container.remove();
    delete window.__LINKSHELL_CONFIG__;
    vi.restoreAllMocks();
  });

  it("quotes selected code lines to composer via floating button and QUOTE_SELECTION_EVENT with @path:Lstart-Lend source and toast", async () => {
    const rig = createRig({
      fileContents: {
        "/Users/dev/project/src/app.ts": {
          kind: "text",
          text: "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;\n",
          size: 49,
        },
      },
    });

    const composerArea = document.createElement("textarea");
    const composerBox = document.createElement("div");
    composerBox.className = "ls-composer-box";
    composerBox.appendChild(composerArea);
    container.appendChild(composerBox);

    const mountNode = document.createElement("div");
    container.appendChild(mountNode);
    const localRoot = createRoot(mountNode);

    await act(async () => {
      localRoot.render(
        <I18nProvider>
          <DialogProvider>
            <FileViewerTabPanel
              computerKey="comp-local"
              sessionId="sess-1"
              connection={rig.connection}
              online
              cwd="/Users/dev/project"
              filePath="/Users/dev/project/src/app.ts"
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushAsync();

    // Select lines 2 through 3 inside source view
    const line2Code = mountNode.querySelector<HTMLElement>(
      '[data-line-number="2"] .inspector-source-code',
    )!;
    const line3Code = mountNode.querySelector<HTMLElement>(
      '[data-line-number="3"] .inspector-source-code',
    )!;
    const range = document.createRange();
    range.setStart(line2Code, 0);
    range.setEnd(line3Code, line3Code.childNodes.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    await act(async () => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    await flushAsync();

    const floatBar = document.body.querySelector<HTMLElement>(
      '[data-testid="code-quote-float"]',
    )!;
    expect(floatBar).not.toBeNull();
    expect(floatBar.getAttribute("data-native-overlay")).toBe("true");
    const quoteBtn = floatBar.querySelector<HTMLButtonElement>("button")!;
    expect(quoteBtn.textContent).toContain("引用到对话");

    await act(async () => {
      quoteBtn.click();
    });
    await flushAsync();

    const key = draftKeyFor("comp-local", "sess-1");
    const quotes = composerQuotes.getState().read(key);
    expect(quotes).toHaveLength(1);
    expect(quotes[0]?.source).toBe("@src/app.ts:L2-L3");
    expect(quotes[0]?.text).toContain("const beta = 2;");
    expect(quotes[0]?.text).toContain("const gamma = 3;");
    expect(document.activeElement).toBe(composerArea);
    expect(toastStore.getState().toasts.at(-1)?.tone).toBe("ok");

    // Clicking line 1 gutter and firing QUOTE_SELECTION_EVENT while panel is focused quotes single line L1
    // (even after an animation frame elapses — focus must never be stolen back to composerArea!)
    const line1Btn = mountNode.querySelector<HTMLButtonElement>(
      '[data-line-number="1"] .inspector-source-ln',
    )!;
    await act(async () => {
      line1Btn.focus();
      line1Btn.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(document.activeElement).toBe(line1Btn);
    let canceled = false;
    await act(async () => {
      const ev = new CustomEvent(QUOTE_SELECTION_EVENT, { cancelable: true });
      canceled = !window.dispatchEvent(ev);
    });
    expect(canceled).toBe(true);
    const updatedQuotes = composerQuotes.getState().read(key);
    expect(updatedQuotes).toHaveLength(2);
    expect(updatedQuotes[1]?.source).toBe("@src/app.ts:L1");
    expect(updatedQuotes[1]?.text).toBe("const alpha = 1;");

    expect(formatCodeQuoteSource("src/a.ts", 5, 5)).toBe("@src/a.ts:L5");
    expect(formatCodeQuoteSource("src/a.ts", 5, 9)).toBe("@src/a.ts:L5-L9");

    await act(async () => {
      localRoot.unmount();
    });
  });

  it("supports terminal context menu (quote to chat, copy, paste, clear, dock toggle), ⌘F search, and background bell/error indicators", async () => {
    const clipboardWrite = vi.fn(async () => undefined);
    const clipboardRead = vi.fn(async () => "echo pasted\n");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: clipboardWrite, readText: clipboardRead },
    });

    const rig = createRig({
      terminals: [
        {
          id: "term-1",
          cwd: "/Users/dev/project",
          sessionId: "sess-1",
          cols: 80,
          rows: 24,
          createdAt: Date.now(),
          activeAt: Date.now(),
          title: "shell-1",
        },
        {
          id: "term-2",
          cwd: "/Users/dev/project",
          sessionId: "sess-1",
          cols: 80,
          rows: 24,
          createdAt: Date.now(),
          activeAt: Date.now(),
          title: "shell-2",
        },
      ],
      terminalReplay: {
        "term-1": "alpha build\r\nERROR: failed check\r\nerror: retry\r\n",
        "term-2": "idle background\r\n",
      },
    });

    openInspectorTab("comp-local", "sess-1", {
      id: "terminal:term-1",
      kind: "terminal",
      terminalId: "term-1",
      title: "shell-1",
    });
    openInspectorTab("comp-local", "sess-1", {
      id: "terminal:term-2",
      kind: "terminal",
      terminalId: "term-2",
      title: "shell-2",
    });
    // Activate term-1 so term-2 is in background
    openInspectorTab("comp-local", "sess-1", {
      id: "terminal:term-1",
      kind: "terminal",
      terminalId: "term-1",
      title: "shell-1",
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <InspectorWorkbench
              computerKey="comp-local"
              sessionId="sess-1"
              cwd="/Users/dev/project"
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushAsync();

    const controller = getTerminalStageController("comp-local");
    const screen = container.querySelector<HTMLElement>(
      '[data-terminal-id="term-1"] .xterm-headless-screen',
    )!;
    expect(screen).not.toBeNull();
    expect(screen.textContent).toContain("ERROR: failed check");

    // 1. Terminal ⌘F / Ctrl+F inline search
    const shell = container.querySelector<HTMLElement>(".inspector-terminal-shell")!;
    const isMac = getActiveDesktopPlatform() === "macos";
    await act(async () => {
      shell.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          code: "KeyF",
          metaKey: isMac,
          ctrlKey: !isMac,
          bubbles: true,
        }),
      );
    });
    await flushAsync();

    const findBar = container.querySelector<HTMLElement>('[data-testid="terminal-find-bar"]')!;
    expect(findBar).not.toBeNull();
    const findInput = findBar.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(findInput, "error");
      findInput.dispatchEvent(new Event("input", { bubbles: true }));
      findInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flushAsync();

    // Case-insensitive match finds both "ERROR" (row 1) and "error" (row 2)
    expect(findBar.querySelector('[data-testid="terminal-find-count"]')?.textContent).toBe("1 / 2");
    expect(screen.dataset.findMatch).toBe("1:0:5");

    // Enter advances to match 2/2
    await act(async () => {
      findInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    await flushAsync();
    expect(findBar.querySelector('[data-testid="terminal-find-count"]')?.textContent).toBe("2 / 2");
    expect(screen.dataset.findMatch).toBe("2:0:5");

    // Escape closes find bar
    await act(async () => {
      findInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="terminal-find-bar"]')).toBeNull();

    // 2. Terminal right-click context menu: Quote selection to Chat + Paste + Clear
    const selRange = document.createRange();
    selRange.setStart(screen.firstChild!, 0);
    selRange.setEnd(screen.firstChild!, 11);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(selRange);
    expect(controller.getSelectionText("term-1")).toBe("alpha build");

    const slot = container.querySelector<HTMLElement>(".inspector-terminal-slot")!;
    await act(async () => {
      slot.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 80 }),
      );
    });
    await flushAsync();

    const quoteMenuItem = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((btn) => btn.textContent?.includes("引用到对话"))!;
    expect(quoteMenuItem).toBeDefined();

    await act(async () => {
      quoteMenuItem.click();
    });
    await flushAsync();

    const termQuotes = composerQuotes.getState().read(draftKeyFor("comp-local", "sess-1"));
    expect(termQuotes).toHaveLength(1);
    expect(termQuotes[0]).toMatchObject({ text: "alpha build", source: "Terminal" });

    // Test pasteToActive and clearTerminal directly on controller
    await controller.pasteToActive("ls -la\n");
    expect(rig.callSpy).toHaveBeenCalledWith("terminals.input", {
      terminalId: "term-1",
      data: "ls -la\n",
    });
    controller.clearTerminal("term-1");
    expect(screen.textContent).toBe("");

    // 3. Background terminal bell and non-zero exit alerts on inactive terminal tab
    await act(async () => {
      controller.notifyTerminalBell("term-2");
    });
    await flushAsync();

    const term2Tab = container.querySelector<HTMLElement>(
      '.ls-inspector-tab[data-tab-id="terminal:term-2"]',
    )!;
    expect(term2Tab.dataset.terminalAlert).toBe("bell");
    expect(
      term2Tab.querySelector('.ls-inspector-tab__status[data-tone="waiting"]'),
    ).not.toBeNull();

    // Non-zero exit upgrades alert to danger
    await act(async () => {
      rig.emitNotification("terminal.changed", {
        terminal: {
          id: "term-2",
          cwd: "/Users/dev/project",
          sessionId: "sess-1",
          cols: 80,
          rows: 24,
          createdAt: Date.now(),
          title: "shell-2",
          exitCode: 2,
        },
      });
    });
    await flushAsync();
    expect(term2Tab.dataset.terminalAlert).toBe("error");
    expect(
      term2Tab.querySelector('.ls-inspector-tab__status[data-tone="danger"]'),
    ).not.toBeNull();

    // Activating term-2 clears the alert
    await act(async () => {
      term2Tab.querySelector<HTMLButtonElement>('[role="tab"]')!.click();
    });
    await flushAsync();
    expect(term2Tab.dataset.terminalAlert).toBeUndefined();
    expect(term2Tab.querySelector(".ls-inspector-tab__status")).toBeNull();

    // Pure searchTerminalLines verification
    expect(searchTerminalLines(["Foo bar foo", "Baz"], "FOO")).toEqual([
      { row: 0, col: 0, length: 3 },
      { row: 0, col: 8, length: 3 },
    ]);
  });

  it("supports tab right-click menu, closed-tab stack (max 15) + ⌘⇧T reopen, drag-to-reorder, and duplicate filename disambiguation", async () => {
    const clipboardWrite = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: clipboardWrite },
    });

    createRig({
      fileContents: {
        "/Users/dev/project/src/shell/index.ts": { kind: "text", text: "export const a = 1;\n", size: 20 },
        "/Users/dev/project/src/session/index.ts": { kind: "text", text: "export const b = 2;\n", size: 20 },
        "/Users/dev/project/src/utils.ts": { kind: "text", text: "export const u = 3;\n", size: 20 },
      },
    });

    // Disambiguation pure helper check
    const disambiguated = computeDisambiguatedFileTabLabels([
      { id: "file:/repo/a/src/index.ts", kind: "file", path: "/repo/a/src/index.ts" },
      { id: "file:/repo/b/src/index.ts", kind: "file", path: "/repo/b/src/index.ts" },
      { id: "file:/repo/c/index.ts", kind: "file", path: "/repo/c/index.ts" },
      { id: "file:/repo/c/unique.ts", kind: "file", path: "/repo/c/unique.ts" },
    ]);
    expect(disambiguated.get("file:/repo/a/src/index.ts")).toBe("a/src/index.ts");
    expect(disambiguated.get("file:/repo/b/src/index.ts")).toBe("b/src/index.ts");
    expect(disambiguated.get("file:/repo/c/index.ts")).toBe("c/index.ts");
    expect(disambiguated.get("file:/repo/c/unique.ts")).toBe("unique.ts");

    openFileTabInInspector("comp-local", "sess-1", "/Users/dev/project/src/shell/index.ts");
    openFileTabInInspector("comp-local", "sess-1", "/Users/dev/project/src/session/index.ts");
    openFileTabInInspector("comp-local", "sess-1", "/Users/dev/project/src/utils.ts");

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <InspectorWorkbench
              computerKey="comp-local"
              sessionId="sess-1"
              cwd="/Users/dev/project"
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushAsync();

    // Live tab titles disambiguate shell/index.ts vs session/index.ts while utils.ts stays concise
    const titles = Array.from(
      container.querySelectorAll<HTMLElement>(".ls-inspector-tab .inspector-tab-title"),
    ).map((el) => el.textContent);
    expect(titles).toEqual(["shell/index.ts", "session/index.ts", "utils.ts"]);

    // Drag-to-reorder: move utils.ts before shell/index.ts
    await act(async () => {
      reorderInspectorTabs(
        "comp-local",
        "sess-1",
        "file:/Users/dev/project/src/utils.ts",
        "file:/Users/dev/project/src/shell/index.ts",
      );
    });
    await flushAsync();
    expect(
      getInspectorScopeTabs("comp-local", "sess-1").tabs.map((t) => t.id),
    ).toEqual([
      "file:/Users/dev/project/src/utils.ts",
      "file:/Users/dev/project/src/shell/index.ts",
      "file:/Users/dev/project/src/session/index.ts",
    ]);

    // Right-click tab context menu on utils.ts -> Copy Path + Close to Right
    const utilsTab = container.querySelector<HTMLElement>(
      '.ls-inspector-tab[data-tab-id="file:/Users/dev/project/src/utils.ts"]',
    )!;
    await act(async () => {
      utilsTab.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 20 }),
      );
    });
    await flushAsync();

    const copyPathItem = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((b) => b.textContent?.includes("复制路径"))!;
    expect(copyPathItem).toBeDefined();
    await act(async () => {
      copyPathItem.click();
    });
    expect(clipboardWrite).toHaveBeenCalledWith("/Users/dev/project/src/utils.ts");
    expect(toastStore.getState().toasts.at(-1)?.tone).toBe("ok");

    // Re-open context menu and click "Close to Right"
    await act(async () => {
      utilsTab.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 20 }),
      );
    });
    await flushAsync();
    const closeRightItem = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((b) => b.textContent?.includes("关闭右侧标签页"))!;
    expect(closeRightItem).toBeDefined();
    await act(async () => {
      closeRightItem.click();
    });
    await flushAsync();

    expect(getInspectorScopeTabs("comp-local", "sess-1").tabs.map((t) => t.id)).toEqual([
      "file:/Users/dev/project/src/utils.ts",
    ]);

    // Reopen via REOPEN_TAB_EVENT -> restores session/index.ts
    let reopenedViaEvent = false;
    await act(async () => {
      const ev = new CustomEvent(REOPEN_TAB_EVENT, { cancelable: true });
      reopenedViaEvent = !window.dispatchEvent(ev);
    });
    await flushAsync();
    expect(reopenedViaEvent).toBe(true);
    expect(getInspectorScopeTabs("comp-local", "sess-1").activeId).toBe(
      "file:/Users/dev/project/src/session/index.ts",
    );

    // Reopen via desktop command "reopen-closed-tab" -> restores shell/index.ts
    await act(async () => {
      dispatchDesktopCommand({ command: "reopen-closed-tab" });
    });
    await flushAsync();
    expect(getInspectorScopeTabs("comp-local", "sess-1").activeId).toBe(
      "file:/Users/dev/project/src/shell/index.ts",
    );

    // Closed-tab stack caps at 15 entries per scope
    await act(async () => {
      for (let i = 1; i <= 20; i += 1) {
        openFileTabInInspector("comp-local", "sess-cap", `/repo/f${i}.ts`);
        closeInspectorTab("comp-local", "sess-cap", `file:/repo/f${i}.ts`);
      }
    });
    let count = 0;
    await act(async () => {
      while (reopenLastClosedInspectorTab("comp-local", "sess-cap")) {
        count += 1;
      }
    });
    expect(count).toBe(15);
  });

  it("supports FileViewer ⌘G / GO_TO_LINE_EVENT, edit-mode Tab/Shift+Tab/Esc, clickable breadcrumbs to FilesPanel, and FilesPanel drag-drop upload overlay", async () => {
    const rig = createRig({
      fileContents: {
        "/Users/dev/project/src/deep/demo.ts": {
          kind: "text",
          text: "line 1\nline 2\nline 3\nline 4\nline 5\n",
          size: 35,
        },
      },
      dirEntries: {
        "/Users/dev/project/src": [
          { name: "deep", path: "/Users/dev/project/src/deep", file: false },
        ],
      },
    });

    // Pure helper checks
    expect(
      buildFileBreadcrumbSegments("/Users/dev/project/src/deep/demo.ts", "src/deep"),
    ).toEqual([
      { label: "src", fullPath: "/Users/dev/project/src" },
      { label: "deep", fullPath: "/Users/dev/project/src/deep" },
    ]);
    expect(applyEditorIndent("const a = 1;", 0, 0, false)).toEqual({
      value: "  const a = 1;",
      selectionStart: 2,
      selectionEnd: 2,
    });
    expect(applyEditorIndent("a\nb\nc", 0, 3, false)).toEqual({
      value: "  a\n  b\nc",
      selectionStart: 2,
      selectionEnd: 7,
    });
    expect(applyEditorIndent("  a\n  b\nc", 2, 7, true)).toEqual({
      value: "a\nb\nc",
      selectionStart: 0,
      selectionEnd: 3,
    });

    openFileTabInInspector("comp-local", "sess-1", "/Users/dev/project/src/deep/demo.ts");

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <InspectorWorkbench
              computerKey="comp-local"
              sessionId="sess-1"
              cwd="/Users/dev/project"
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushAsync();

    // 1. GO_TO_LINE_EVENT opens Go to Line prompt and jumps to line 4
    await act(async () => {
      window.dispatchEvent(new CustomEvent(GO_TO_LINE_EVENT));
    });
    await flushAsync();

    const promptInput = document.body.querySelector<HTMLInputElement>("dialog input");
    expect(promptInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(promptInput, "4");
      promptInput!.dispatchEvent(new Event("input", { bubbles: true }));
      promptInput!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flushAsync();
    const promptForm = document.body.querySelector<HTMLFormElement>("dialog form")!;
    expect(promptForm).not.toBeNull();
    await act(async () => {
      promptForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flushAsync();

    expect(
      container.querySelector('[data-line-number="4"]')?.getAttribute("data-highlighted"),
    ).toBe("true");

    // 2. Edit mode: Esc exits cleanly when untouched, Tab inserts 2 spaces when editing
    const editBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "编辑",
    )!;
    await act(async () => {
      editBtn.click();
    });
    await flushAsync();

    let editor = container.querySelector<HTMLTextAreaElement>("textarea.inspector-editor-textarea")!;
    expect(editor).not.toBeNull();

    // Clean Escape exits edit mode immediately
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    await flushAsync();
    expect(container.querySelector("textarea.inspector-editor-textarea")).toBeNull();

    // Re-enter edit mode and press Tab -> indents by 2 spaces, and Escape does NOT exit while dirty
    const editBtnAgain = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.trim() === "编辑")!;
    await act(async () => {
      editBtnAgain.click();
    });
    await flushAsync();
    editor = container.querySelector<HTMLTextAreaElement>("textarea.inspector-editor-textarea")!;
    editor.setSelectionRange(0, 0);
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
      );
    });
    await flushAsync();
    expect(editor.value.startsWith("  line 1")).toBe(true);

    // Dirty Escape keeps editor open
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    await flushAsync();
    expect(container.querySelector("textarea.inspector-editor-textarea")).not.toBeNull();

    // Shift+Tab outdents back to clean, then Escape exits cleanly
    editor.setSelectionRange(2, 2);
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    await flushAsync();
    expect(editor.value.startsWith("line 1")).toBe(true);

    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    await flushAsync();
    expect(container.querySelector("textarea.inspector-editor-textarea")).toBeNull();

    // 3. Clickable breadcrumb "src" navigates FilesPanel to /Users/dev/project/src
    const srcBreadcrumb = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".ls-file-breadcrumb-seg"),
    ).find((b) => b.textContent === "src")!;
    expect(srcBreadcrumb).not.toBeNull();
    await act(async () => {
      srcBreadcrumb.click();
    });
    await flushAsync();

    expect(getInspectorScopeTabs("comp-local", "sess-1").activeId).toBe("files");
    expect(rig.callSpy).toHaveBeenCalledWith(
      "fs.list",
      expect.objectContaining({ path: "/Users/dev/project/src" }),
    );

    // 4. FilesPanel drag-and-drop overlay & upload toast
    const explorer = container.querySelector<HTMLElement>('[data-testid="files-explorer-panel"]')!;
    const dropFile = new File(["hello"], "notes.txt", { type: "text/plain" });
    Object.defineProperty(dropFile, "arrayBuffer", {
      value: async () => new TextEncoder().encode("hello").buffer,
    });

    await act(async () => {
      const enterEvent = new Event("dragenter", { bubbles: true, cancelable: true });
      Object.defineProperty(enterEvent, "dataTransfer", {
        value: { types: ["Files"], files: [dropFile] },
      });
      explorer.dispatchEvent(enterEvent);
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="files-dropzone-overlay"]')).not.toBeNull();

    await act(async () => {
      const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvent, "dataTransfer", {
        value: { types: ["Files"], files: [dropFile] },
      });
      explorer.dispatchEvent(dropEvent);
    });
    await flushAsync();

    expect(container.querySelector('[data-testid="files-dropzone-overlay"]')).toBeNull();
    expect(rig.callSpy).toHaveBeenCalledWith(
      "fs.upload",
      expect.objectContaining({ dir: "/Users/dev/project/src", name: "notes.txt", data: "aGVsbG8=" }),
      180_000,
    );
    expect(toastStore.getState().toasts.at(-1)?.message).toContain("1");
  });

  it("supports PreviewPanel responsive viewports without remounting iframe, Copy URL toast, expandable runtime error list, sticky diff headers, and localized MCP Plugins", async () => {
    const clipboardWrite = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: clipboardWrite },
    });

    const rig = createRig({
      ports: [{ port: 3000, process: "vite", http: true, title: "Web", cwd: "/Users/dev/project" }],
      gitFiles: [
        {
          path: "/Users/dev/project/src/index.ts",
          status: "modified",
          oldText: "const x = 1;\n",
          newText: "const x = 2;\n",
          additions: 1,
          deletions: 1,
        },
      ],
      mcpApps: [
        {
          server: "figma",
          resourceUri: "ui://figma/canvas",
          title: "Figma Canvas",
          tool: "inspect",
        } as unknown as McpApp,
      ],
    });

    // 1. New Tab MCP Plugins localization across zh / en / ja (zero hardcoded string)
    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <InspectorWorkbench
              computerKey="comp-local"
              sessionId="sess-1"
              cwd="/Users/dev/project"
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(
      container.querySelector('[data-testid="inspector-newtab-mcp"]')?.textContent,
    ).toContain("MCP 插件");

    await act(async () => {
      setDesktopLocalePreference("en");
    });
    await flushAsync();
    expect(
      container.querySelector('[data-testid="inspector-newtab-mcp"]')?.textContent,
    ).toContain("MCP Plugins");

    await act(async () => {
      setDesktopLocalePreference("ja");
    });
    await flushAsync();
    expect(
      container.querySelector('[data-testid="inspector-newtab-mcp"]')?.textContent,
    ).toContain("MCP プラグイン");

    await act(async () => {
      setDesktopLocalePreference("zh");
    });
    await flushAsync();

    // 2. ChangesPanel sticky diff header markup + CSS invariants
    await act(async () => {
      openInspectorTab("comp-local", "sess-1", { id: "changes", kind: "changes" });
    });
    await flushAsync();
    expect(container.querySelector("summary.inspector-diff-card__summary")).not.toBeNull();

    const cssText = readFileSync(
      resolve(__dirname, "../src/styles/inspector.css"),
      "utf8",
    );
    expect(cssText).toContain(".inspector-diff-card:not([open])");
    expect(cssText).toContain(".inspector-diff-card[open]");
    expect(cssText).toContain("content-visibility: visible;");
    expect(cssText).toContain("position: sticky;");
    expect(cssText).toContain("container-type: scroll-state;");
    expect(cssText).toContain("scroll-state(stuck: top)");
    expect(cssText).toContain("animation-timeline: scroll(self inline);");
    expect(cssText).toContain("text-box: trim-both cap alphabetic;");
    // Ensure text-box trim is ONLY on .inspector-diff-stat-pill
    expect(cssText.match(/text-box:\s*trim-both/g)).toHaveLength(1);

    // 3. PreviewPanel responsive viewports + Copy URL + expandable multi-error list
    await act(async () => {
      openInspectorTab("comp-local", "sess-1", { id: "ports", kind: "ports", port: 3000, portRequestNonce: 1 });
    });
    await flushAsync();

    const iframe = container.querySelector<HTMLIFrameElement>("iframe.inspector-preview-iframe")!;
    expect(iframe).not.toBeNull();
    const initialChannel = iframe.dataset.previewChannel!;

    // Copy URL button
    const copyUrlBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="复制地址"]',
    )!;
    await act(async () => {
      copyUrlBtn.click();
    });
    expect(clipboardWrite).toHaveBeenCalledWith("http://localhost:3000/");
    expect(toastStore.getState().toasts.at(-1)?.tone).toBe("ok");

    // Switch viewport to Mobile (390x844) -> device frame applied, iframe channel preserved!
    const mobileBtn = container.querySelector<HTMLButtonElement>(
      '[data-viewport-preset="mobile"]',
    )!;
    await act(async () => {
      mobileBtn.click();
    });
    await flushAsync();

    const frameWrap = container.querySelector<HTMLElement>(".inspector-preview-frame-wrap")!;
    expect(frameWrap.dataset.viewport).toBe("mobile");
    const deviceFrame = container.querySelector<HTMLElement>(
      '[data-testid="preview-active-frame-container"]',
    )!;
    expect(deviceFrame.className).toContain("ls-preview-device-frame");
    expect(deviceFrame.style.inlineSize).toBe("390px");
    expect(deviceFrame.style.blockSize).toBe("844px");
    expect(
      container.querySelector<HTMLIFrameElement>("iframe.inspector-preview-iframe")?.dataset.previewChannel,
    ).toBe(initialChannel);

    // Emit 2 distinct runtime errors -> expand list -> Send all to Agent
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:41999",
          source: iframe.contentWindow,
          data: {
            channel: initialChannel,
            type: "preview-runtime-error",
            source: "error",
            url: "http://127.0.0.1:3000/src/a.tsx",
            message: "ReferenceError: foo is not defined",
            stack: "at a.tsx:10:4",
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:41999",
          source: iframe.contentWindow,
          data: {
            channel: initialChannel,
            type: "preview-runtime-error",
            source: "unhandledrejection",
            url: "http://127.0.0.1:3000/src/b.tsx",
            message: "TypeError: Failed to fetch",
          },
        }),
      );
    });
    await flushAsync();

    expect(container.querySelector('[data-testid="preview-errors-list"]')).toBeNull();
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="preview-errors-toggle"]',
    )!;
    await act(async () => {
      toggleBtn.click();
    });
    await flushAsync();

    const errList = container.querySelector<HTMLElement>('[data-testid="preview-errors-list"]')!;
    expect(errList).not.toBeNull();
    expect(errList.textContent).toContain("ReferenceError: foo is not defined");
    expect(errList.textContent).toContain("TypeError: Failed to fetch");

    const sendAllBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("全部发给 Agent"),
    )!;
    expect(sendAllBtn).toBeDefined();
    await act(async () => {
      sendAllBtn.click();
    });
    await flushAsync();

    expect(rig.sendSpy).toHaveBeenCalledTimes(1);
    const promptText = String(rig.sendSpy.mock.calls[0]?.[1]?.[0]?.text);
    expect(promptText).toContain("ReferenceError: foo is not defined");
    expect(promptText).toContain("TypeError: Failed to fetch");
  });

  it("prevents file header breadcrumb overlap and collapses parent folders cleanly across widths", async () => {
    // 1. Pure layout solver: single parent dir + long filename (e.g. 20261223/player_archetype_...md)
    expect(computeFileBreadcrumbLayout([70], 330, 240, 24)).toEqual({
      firstVisibleIndex: 1,
      showEllipsis: false,
    });
    expect(computeFileBreadcrumbLayout([70], 140, 220, 24)).toEqual({
      firstVisibleIndex: 0,
      showEllipsis: false,
    });
    expect(computeFileBreadcrumbLayout([70], 140, 200, 24)).toEqual({
      firstVisibleIndex: 0,
      showEllipsis: false,
    });
    expect(computeFileBreadcrumbLayout([70], 140, 175, 24)).toEqual({
      firstVisibleIndex: 1,
      showEllipsis: true,
    });
    expect(computeFileBreadcrumbLayout([70], 140, 155, 24)).toEqual({
      firstVisibleIndex: 1,
      showEllipsis: false,
    });

    // 2. Deep path: drops leading segments first, keeps immediate parent legible, never leaves lone `/`
    const deep = [43, 86, 36, 72, 79]; // apps / desktop-ui / src / features / inspector
    expect(computeFileBreadcrumbLayout(deep, 160, 480, 24)).toEqual({
      firstVisibleIndex: 0,
      showEllipsis: false,
    });
    expect(computeFileBreadcrumbLayout(deep, 160, 400, 24)).toEqual({
      firstVisibleIndex: 2,
      showEllipsis: true,
    });
    expect(computeFileBreadcrumbLayout(deep, 160, 270, 24)).toEqual({
      firstVisibleIndex: 4,
      showEllipsis: true,
    });
    expect(computeFileBreadcrumbLayout(deep, 160, 235, 24)).toEqual({
      firstVisibleIndex: 4,
      showEllipsis: true,
    });
    expect(computeFileBreadcrumbLayout(deep, 160, 210, 24)).toEqual({
      firstVisibleIndex: 5,
      showEllipsis: true,
    });
    expect(computeFileBreadcrumbLayout(deep, 160, 175, 24)).toEqual({
      firstVisibleIndex: 5,
      showEllipsis: false,
    });
    expect(computeFileBreadcrumbLayout(deep, 160, 0, 24)).toEqual({
      firstVisibleIndex: 5,
      showEllipsis: false,
    });
    expect(computeFileBreadcrumbLayout([], 160, 100, 24)).toEqual({
      firstVisibleIndex: 0,
      showEllipsis: false,
    });

    // 3. CSS invariants: folder items clip overflow and both segments & basename ellipsize cleanly
    const inspectorCss = readFileSync(
      resolve(__dirname, "..", "src", "styles", "inspector.css"),
      "utf8",
    );
    expect(inspectorCss).toMatch(
      /\.ls-file-breadcrumb-item\s*\{[^}]*min-inline-size:\s*0;[^}]*overflow:\s*clip;/,
    );
    expect(inspectorCss).toMatch(
      /\.ls-file-breadcrumb-seg\s*\{[^}]*min-inline-size:\s*0;[^}]*overflow:\s*clip;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/,
    );
    expect(inspectorCss).toMatch(
      /\.ls-file-tab-header__base\s*\{[^}]*max-inline-size:\s*100%;[^}]*min-inline-size:\s*0;[^}]*overflow:\s*clip;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/,
    );

    // 4. DOM collapsing: deep path shows clickable `…/` that navigates to deepest collapsed folder
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origClientWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientWidth",
    );
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      font: "",
      measureText: (text: string) => ({ width: text.length * 7.2 }),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return (this as HTMLElement).classList.contains("ls-file-tab-header__left")
          ? 240
          : 0;
      },
    });

    try {
      const rig = createRig({
        fileContents: {
          "/Users/dev/project/apps/desktop-ui/src/features/inspector/index.ts": {
            kind: "text",
            text: "export const ok = true;\n",
            size: 24,
          },
          "/Users/dev/project/20261223/player_archetype_eu_overlap_and_war_report.md": {
            kind: "text",
            text: "# Report\n",
            size: 18_739,
          },
        },
        dirEntries: {
          "/Users/dev/project/apps/desktop-ui/src/features": [
            {
              name: "inspector",
              path: "/Users/dev/project/apps/desktop-ui/src/features/inspector",
              file: false,
            },
          ],
        },
      });
      openFileTabInInspector(
        "comp-local",
        "sess-1",
        "/Users/dev/project/20261223/player_archetype_eu_overlap_and_war_report.md",
      );

      await act(async () => {
        root.render(
          <I18nProvider>
            <DialogProvider>
              <InspectorWorkbench
                computerKey="comp-local"
                sessionId="sess-1"
                cwd="/Users/dev/project"
              />
            </DialogProvider>
          </I18nProvider>,
        );
      });
      await flushAsync();
      await flushAsync();

      // Long filename fills the 240px left header: parent dir `20261223` hides cleanly so filename gets full width
      expect(
        container.querySelectorAll<HTMLButtonElement>(".ls-file-breadcrumb-seg"),
      ).toHaveLength(0);
      expect(
        container.querySelector(".ls-file-tab-header__base")?.textContent,
      ).toBe("player_archetype_eu_overlap_and_war_report.md");

      // Deep path with short filename collapses leading dirs into clickable `…/` + immediate parent `inspector`
      await act(async () => {
        openFileTabInInspector(
          "comp-local",
          "sess-1",
          "/Users/dev/project/apps/desktop-ui/src/features/inspector/index.ts",
        );
      });
      await flushAsync();
      await flushAsync();

      const indexPanel = container.querySelector<HTMLElement>(
        '[data-testid="file-tab-panel:/Users/dev/project/apps/desktop-ui/src/features/inspector/index.ts"]',
      )!;
      expect(indexPanel).not.toBeNull();
      const segButtons = Array.from(
        indexPanel.querySelectorAll<HTMLButtonElement>(".ls-file-breadcrumb-seg"),
      );
      expect(segButtons.map((b) => b.textContent)).toEqual(["…", "inspector"]);
      expect(
        indexPanel.querySelector(".ls-file-tab-header__base")?.textContent,
      ).toBe("index.ts");

      // Clicking `…` opens the deepest collapsed ancestor (`features`) in FilesPanel
      await act(async () => {
        segButtons[0]!.click();
      });
      await flushAsync();
      expect(getInspectorScopeTabs("comp-local", "sess-1").activeId).toBe("files");
      expect(rig.callSpy).toHaveBeenCalledWith(
        "fs.list",
        expect.objectContaining({
          path: "/Users/dev/project/apps/desktop-ui/src/features",
        }),
      );
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
      if (origClientWidth) {
        Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth);
      } else {
        delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      }
    }
  });

  it("opens directory links directly in FilesPanel instead of showing a not-a-file error", async () => {
    const cuotixiaDir = "/Volumes/m4-external/Projects/product-dev/cuotixia-fe";
    const tifenxiaDir = "/Volumes/m4-external/Projects/product-dev/tifenxia-fe";
    const specialPath = "/dev/fake-fifo";
    const dirMap: Record<string, DirectoryEntry[]> = {
      [cuotixiaDir]: [
        { name: "src", path: `${cuotixiaDir}/src`, file: false },
        { name: "package.json", path: `${cuotixiaDir}/package.json`, file: true, size: 512 },
      ],
      [tifenxiaDir]: [
        { name: "README.md", path: `${tifenxiaDir}/README.md`, file: true, size: 1024 },
      ],
    };

    const rig = createRig({
      cwd: "/Users/dev/project",
      dirEntries: dirMap,
    });
    const baseCall = rig.callSpy.getMockImplementation()!;
    rig.callSpy.mockImplementation(
      async (method: string, params: Record<string, unknown> = {}) => {
        if (method === "fs.read") {
          const requested = String(params.path ?? "");
          if (requested in dirMap || requested === specialPath) {
            throw RpcError.app("invalid_params", `这不是文件：${requested}`);
          }
        }
        if (method === "fs.list") {
          const requested = String(params.path ?? "");
          if (requested === specialPath) {
            throw RpcError.app("not_found", `找不到文件夹：${requested}`);
          }
        }
        return baseCall(method, params);
      },
    );

    // 1. Opening a folder link when no Files tab exists replaces the temporary file tab in-place
    openFileTabInInspector("comp-local", "sess-1", cuotixiaDir);
    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <InspectorWorkbench
              computerKey="comp-local"
              sessionId="sess-1"
              cwd="/Users/dev/project"
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushAsync();
    await flushAsync();

    const scopeAfterFirst = getInspectorScopeTabs("comp-local", "sess-1");
    expect(scopeAfterFirst.activeId).toBe("files");
    expect(scopeAfterFirst.tabs.map((t) => t.id)).toEqual(["files"]);
    expect(reopenLastClosedInspectorTab("comp-local", "sess-1")).toBe(false);
    expect(container.querySelector(".ls-files-header__title")?.textContent).toBe("cuotixia-fe");
    expect(container.textContent).toContain("package.json");
    expect(container.textContent).toContain("src");
    expect(container.textContent).not.toContain("这不是文件");
    // Preloaded listing avoids scanning the directory twice
    const cuotixiaListCalls = rig.callSpy.mock.calls.filter(
      ([m, p]) => m === "fs.list" && (p as { path?: string })?.path === cuotixiaDir,
    );
    expect(cuotixiaListCalls).toHaveLength(1);

    // 2. Opening a second folder link while Files tab already exists reuses Files tab cleanly
    await act(async () => {
      openFileTabInInspector("comp-local", "sess-1", tifenxiaDir);
    });
    await flushAsync();
    await flushAsync();

    const scopeAfterSecond = getInspectorScopeTabs("comp-local", "sess-1");
    expect(scopeAfterSecond.activeId).toBe("files");
    expect(scopeAfterSecond.tabs.map((t) => t.id)).toEqual(["files"]);
    expect(container.querySelector(".ls-files-header__title")?.textContent).toBe("tifenxia-fe");
    expect(container.textContent).toContain("README.md");
    const tifenxiaListCalls = rig.callSpy.mock.calls.filter(
      ([m, p]) => m === "fs.list" && (p as { path?: string })?.path === tifenxiaDir,
    );
    expect(tifenxiaListCalls).toHaveLength(1);

    // 3. Non-file, non-directory path still surfaces the original error without redirecting
    await act(async () => {
      openFileTabInInspector("comp-local", "sess-1", specialPath);
    });
    await flushAsync();
    await flushAsync();

    const scopeAfterSpecial = getInspectorScopeTabs("comp-local", "sess-1");
    expect(scopeAfterSpecial.activeId).toBe(`file:${specialPath}`);
    expect(container.textContent).toContain(`这不是文件：${specialPath}`);

    // 4. Switching away before a folder link finishes resolving cleans up without stealing focus
    let releaseRead!: () => void;
    const delayedDir = "/Volumes/m4-external/Projects/product-dev/delayed-dir";
    dirMap[delayedDir] = [
      { name: "index.ts", path: `${delayedDir}/index.ts`, file: true, size: 42 },
    ];
    rig.callSpy.mockImplementation(
      async (method: string, params: Record<string, unknown> = {}) => {
        if (method === "fs.read" && params.path === delayedDir) {
          await new Promise<void>((resolvePromise) => {
            releaseRead = resolvePromise;
          });
          throw RpcError.app("invalid_params", `这不是文件：${delayedDir}`);
        }
        return baseCall(method, params);
      },
    );

    await act(async () => {
      openFileTabInInspector("comp-local", "sess-1", delayedDir);
    });
    await act(async () => {
      openInspectorTab("comp-local", "sess-1", { id: "changes", kind: "changes" });
    });
    await act(async () => {
      releaseRead();
    });
    await flushAsync();
    await flushAsync();

    const scopeAfterBackground = getInspectorScopeTabs("comp-local", "sess-1");
    expect(scopeAfterBackground.activeId).toBe("changes");
    expect(scopeAfterBackground.tabs.some((t) => t.id === `file:${delayedDir}`)).toBe(false);
    // Existing Files tab was not hijacked while user was looking at Changes
    expect(container.querySelector(".ls-files-header__title")?.textContent).toBe("tifenxia-fe");
  });
});
