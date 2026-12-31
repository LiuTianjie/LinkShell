import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type { ClientStore } from "@linkshell/client-core";
import type { SessionSummary } from "@linkshell/wire";
import {
  DESKTOP_COMMAND_EVENT,
  DESKTOP_FOCUS_EVENT,
  DESKTOP_LOCAL,
} from "../src/bridge/desktop-bridge";
import {
  CLOSE_TAB_EVENT,
  DESKTOP_SHORTCUTS,
  FOCUS_COMPOSER_EVENT,
  GO_TO_LINE_EVENT,
  QUOTE_SELECTION_EVENT,
  REOPEN_TAB_EVENT,
  dispatchDesktopCommand,
  formatShortcut,
} from "../src/bridge/shortcuts";
import {
  attachRouterListeners,
  composerDrafts,
  createRouterStore,
  draftKeyFor,
  engine,
  fusionStore,
  getBaseWindowTitle,
  I18nProvider,
  managementStore,
  openProjectContextMenu,
  openSessionContextMenu,
  resetBaseWindowTitleForTests,
  resetDesktopStorageForTests,
  routerStore,
  setDesktopLocalePreference,
  setProjectScope,
  setSidebarSortMode,
  togglePinnedSession,
  type Computer,
  type Connection,
} from "../src/core";
import { App } from "../src/App";
import { inspectorTabsStore, resetInspectorTabsForTests } from "../src/features/inspector";
import { NewSessionWorkspace, openFileInInspector } from "../src/features/session";
import { composerQuotes } from "../src/features/session/composer-quotes";
import {
  DesktopAppShell,
  shortcutSheetSections,
  switchToComputer,
} from "../src/features/shell";
import { recordCommandUsage } from "../src/features/shell/CommandCenter";
import { toastStore } from "../src/primitives";

const bridgeMock = vi.hoisted(() => ({
  nativeMenuChoice: null as string | null,
  posted: [] as Record<string, unknown>[],
}));

// Native menus and window messages go to Electron's main process; the tests stand in for it.
vi.mock("../src/bridge/desktop-bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/bridge/desktop-bridge")>();
  return {
    ...actual,
    showNativeContextMenu: vi.fn(
      async (...args: Parameters<typeof actual.showNativeContextMenu>) =>
        bridgeMock.nativeMenuChoice ?? actual.showNativeContextMenu(...args),
    ),
    postDesktopMessage: vi.fn((message: Record<string, unknown>) => {
      bridgeMock.posted.push(message);
      return actual.postDesktopMessage(message);
    }),
  };
});
import { clearToasts, DialogProvider, toastStore } from "../src/primitives";

const testDir = dirname(fileURLToPath(import.meta.url));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeMockConnection(
  computer: Computer,
  options?: {
    status?: "online" | "connecting" | "locked" | "offline";
    sessions?: SessionSummary[];
    sessionsLoaded?: boolean;
    archivedNextBefore?: number;
    archivedNextBeforeId?: string;
    loadArchivedImpl?: () => Promise<void>;
    unlockImpl?: (pw: string) => Promise<void>;
  },
): Connection {
  const sessionMap: Record<string, SessionSummary> = {};
  for (const s of options?.sessions ?? []) {
    sessionMap[s.id] = s;
  }

  const clientStore = createStore(() => ({
    status: options?.status ?? "online",
    sessions: sessionMap,
    sessionsLoaded: options?.sessionsLoaded ?? true,
    archivedNextBefore: options?.archivedNextBefore,
    archivedNextBeforeId: options?.archivedNextBeforeId,
    notices: {},
    interactions: {},
    projects: [],
    views: {},
    open: {},
    ready: {},
    loadingEarlier: {},
    subagents: {},
    workflows: {},
    tasks: {},
    subagentViews: {},
    outbox: {},
    queueing: {},
    promptProgress: {},
    sides: {},
    loadArchived: options?.loadArchivedImpl ?? vi.fn().mockResolvedValue(undefined),
    unlock: options?.unlockImpl ?? vi.fn().mockResolvedValue(undefined),
    archive: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    forkSession: vi.fn(),
    deleteSession: vi.fn().mockResolvedValue(undefined),
    listWorktrees: vi.fn().mockResolvedValue([]),
    gitInfo: vi.fn().mockResolvedValue(undefined),
  })) as unknown as ClientStore;

  return {
    computer,
    link: {
      call: vi.fn().mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === "fs.read") {
          return Promise.resolve({
            path: typeof params?.path === "string" ? params.path : "/mock.ts",
            size: 10,
            kind: "text",
            text: "export {};",
            truncated: false,
          });
        }
        if (method === "fs.list") {
          return Promise.resolve({ path: "/", entries: [] });
        }
        if (method === "ports.list") {
          return Promise.resolve({ ports: [] });
        }
        if (method === "terminals.list") {
          return Promise.resolve({ terminals: [] });
        }
        return Promise.resolve({
          sampledAt: Date.now(),
          sampleIntervalMs: 5_000,
          cpu: { usage: 18, cores: 10, model: "Apple M3 Pro" },
          memory: { usedBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
        });
      }),
      on: vi.fn(() => () => {}),
      notify: vi.fn(),
      reconnectNow: vi.fn(),
    } as unknown as Connection["link"],
    streams: { open: vi.fn() } as unknown as Connection["streams"],
    store: clientStore,
    sessions: {
      acquire: () => () => {},
      evict: () => {},
      close: () => {},
    } as unknown as Connection["sessions"],
  };
}

const localMac: Computer = {
  key: DESKTOP_LOCAL,
  gateway: "local",
  machine: {
    id: "machine-local-mac-001",
    name: "Local Studio",
    online: true,
    platform: "darwin",
    signKey: "local-sign-key",
    boxKey: "local-box-key",
    via: "paired",
  },
};

const remoteMac: Computer = {
  key: "relay:remote-mac-pro",
  gateway: "wss://gateway.itool.tech",
  machine: {
    id: "machine-remote-mac-999",
    name: "Office MacBook Pro",
    online: true,
    platform: "darwin",
    signKey: "remote-sign-key",
    boxKey: "remote-box-key",
    via: "paired",
  },
};

describe("Slice 2B-1 DesktopAppShell, Chrome Geometry, Sidebar E2E Hooks & Command Center", () => {
  let host: HTMLDivElement;
  let root: Root;

  const mount = (node: ReactNode) => {
    act(() => {
      root.render(
        <I18nProvider>
          <DialogProvider>{node}</DialogProvider>
        </I18nProvider>,
      );
    });
  };

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    setDesktopLocalePreference("zh");
    setProjectScope("computer");
    routerStore.setState({
      activeRoute: { kind: "home" },
      canGoBack: false,
      canGoForward: false,
      systemModal: { open: false, page: "overview" },
      sidebarHidden: false,
      sidebarWidth: 248,
      inspectorOpen: false,
      inspectorWidth: 380,
      inspectorTab: "changes",
      bottomDockOpen: false,
      bottomDockHeight: 240,
      commandCenterOpen: false,
      connectModalOpen: false,
      shortcutSheetOpen: false,
    });
    fusionStore.setState({ byComputer: {} });
    managementStore.setState({
      snapshot: { status: "running" },
      problem: undefined,
      busy: false,
      starting: false,
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  it("wraps shell.css inside @layer components with zero !important rules", () => {
    const cssPath = resolve(testDir, "..", "src", "styles", "shell.css");
    const css = readFileSync(cssPath, "utf8");
    expect(css.trimStart().startsWith("@layer components")).toBe(true);
    expect(css).not.toContain("!important");
  });

  it("applies platform, sidebar-collapsed, and session-scoped inspector-open data attributes on .desktop-root", () => {
    const conn = makeMockConnection(localMac);
    engine.state.setState({
      computers: [localMac],
      localComputer: localMac,
      connection: conn,
      locked: false,
    });

    mount(
      <DesktopAppShell
        platformOverride="windows"
        renderInspector={() => <div data-testid="inspector-slot">Inspector</div>}
      />,
    );

    const desktopRoot = host.querySelector(".desktop-root") as HTMLElement;
    expect(desktopRoot).not.toBeNull();
    expect(desktopRoot.dataset.platform).toBe("windows");
    expect(desktopRoot.dataset.sidebarCollapsed).toBeUndefined();
    expect(desktopRoot.dataset.inspectorOpen).toBeUndefined();

    // On non-session routes ("home"), inspector stays auto-hidden even when toggled open (#73 C.2)
    act(() => {
      routerStore.getState().toggleSidebar();
      routerStore.getState().setInspectorTab("changes");
      routerStore.getState().toggleInspector(true);
    });

    expect(desktopRoot.dataset.sidebarCollapsed).toBe("true");
    expect(desktopRoot.dataset.inspectorOpen).toBeUndefined();
    expect(host.querySelector('[data-testid="inspector-slot"]')).toBeNull();

    // Entering a session route immediately reveals the Right Side Panel
    act(() => {
      routerStore.getState().openSession(DESKTOP_LOCAL, "sess-1");
    });
    expect(desktopRoot.dataset.inspectorOpen).toBe("true");
    expect(host.querySelector('[data-testid="inspector-slot"]')).not.toBeNull();

    // Browser runtime on macOS must NEVER be translucent (H2), and wires data-window-focused
    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderInspector={() => <div data-testid="inspector-slot">Inspector</div>}
      />,
    );
    expect(desktopRoot.dataset.platform).toBe("macos");
    expect(desktopRoot.dataset.shell).toBe("browser");
    expect(desktopRoot.dataset.translucent).toBeUndefined();
    expect(desktopRoot.dataset.windowFocused).toBe("true");

    // Electron runtime on macOS enables translucency and tracks DESKTOP_FOCUS_EVENT + blur/focus
    const prevDesktop = window.linkshellDesktop;
    window.linkshellDesktop = {
      shell: "electron",
      platform: "darwin",
      postMessage: vi.fn(),
    };
    try {
      mount(
        <DesktopAppShell
          platformOverride="macos"
          renderInspector={() => <div data-testid="inspector-slot">Inspector</div>}
        />,
      );
      expect(desktopRoot.dataset.shell).toBe("electron");
      expect(desktopRoot.dataset.translucent).toBe("true");
      expect(desktopRoot.dataset.windowFocused).toBe("true");

      act(() => {
        window.dispatchEvent(
          new CustomEvent(DESKTOP_FOCUS_EVENT, { detail: { focused: false } }),
        );
      });
      expect(desktopRoot.dataset.windowFocused).toBe("false");
      // Keep vibrancy surface active so macOS visualEffectState: followWindow transitions smoothly.
      expect(desktopRoot.dataset.translucent).toBe("true");

      act(() => {
        window.dispatchEvent(
          new CustomEvent(DESKTOP_FOCUS_EVENT, { detail: { focused: true } }),
        );
      });
      expect(desktopRoot.dataset.windowFocused).toBe("true");
    } finally {
      window.linkshellDesktop = prevDesktop;
    }
  });

  it("preserves model-ui-e2e.mjs DOM hooks (.desktop-new-session, .desktop-places .desktop-place, .tree-session[data-session-id]) and recency sort order with zero 0-session ghost projects", () => {
    const olderCreatedHigherUpdated: SessionSummary = {
      id: "sess-older",
      agent: "codex",
      nativeId: "native-older",
      cwd: "/Users/dev/repo-alpha",
      title: "Older Session With Recent Reply",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 0,
      archived: false,
      createdAt: 1_000,
      updatedAt: 99_000,
    };
    const newerCreated: SessionSummary = {
      id: "sess-newer",
      agent: "claude",
      nativeId: "native-newer",
      cwd: "/Users/dev/repo-alpha",
      title: "Newer Created Session",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 0,
      archived: false,
      createdAt: 5_000,
      updatedAt: 5_000,
    };
    const archivedSession: SessionSummary = {
      id: "sess-archived-only",
      agent: "codex",
      nativeId: "native-arch",
      cwd: "/Users/dev/ws-archived",
      title: "Archived Session",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 0,
      archived: true,
      createdAt: 10_000,
      updatedAt: 10_000,
    };

    const conn = makeMockConnection(localMac, {
      projects: [
        {
          cwd: "/Users/dev/repo-alpha",
          name: "repo-alpha",
          createdAt: 1_000,
          lastActiveAt: 99_000,
          sessionCount: 2,
        },
        {
          cwd: "/Users/dev/ws-archived",
          name: "ws-archived",
          createdAt: 10_000,
          lastActiveAt: 10_000,
          sessionCount: 1,
        },
        {
          cwd: "/Users/dev/unloaded-zero-live",
          name: "unloaded-zero-live",
          createdAt: 20_000,
          lastActiveAt: 20_000,
          sessionCount: 3,
        },
      ],
      sessions: [olderCreatedHigherUpdated, newerCreated, archivedSession],
    });
    engine.state.setState({
      computers: [localMac],
      localComputer: localMac,
      connection: conn,
      locked: false,
    });

    const newSessionMounts = vi.fn();

    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderNewSessionWorkspace={({ computerKey }) => {
          newSessionMounts(computerKey);
          return <div data-testid="new-session-canvas">New Session Canvas</div>;
        }}
        renderSessionWorkspace={({ sessionId }) => (
          <div data-testid="active-session-canvas">Session: {sessionId}</div>
        )}
      />,
    );

    // 1. On initial home route, NewSessionWorkspace is NOT prematurely mounted before clicking .desktop-new-session
    expect(newSessionMounts).not.toHaveBeenCalled();

    // 2. Verify recency descending order in .tree-session rows AND zero 0-session / all-archived project headers in Sidebar!
    const projectHeaders = Array.from(
      host.querySelectorAll<HTMLElement>(".tree-project .tree-project__name"),
    ).map((el) => el.textContent?.trim());
    expect(projectHeaders).toEqual(["repo-alpha"]);

    const sessionButtons = Array.from(
      host.querySelectorAll<HTMLElement>(".tree-session[data-session-id]"),
    );
    expect(sessionButtons.map((el) => el.dataset.sessionId)).toEqual([
      "sess-older",
      "sess-newer",
    ]);

    // 3. Click .desktop-new-session -> mounts NewSessionWorkspace
    const newBtn = host.querySelector(".desktop-new-session") as HTMLButtonElement;
    expect(newBtn).not.toBeNull();
    act(() => {
      newBtn.click();
    });
    expect(newSessionMounts).toHaveBeenCalledWith(DESKTOP_LOCAL);
    expect(host.querySelector('[data-testid="new-session-canvas"]')).not.toBeNull();

    // 4. Click .tree-session[data-session-id="sess-older"] -> opens session
    const olderRow = host.querySelector(
      '.tree-session[data-session-id="sess-older"]',
    ) as HTMLButtonElement;
    act(() => {
      olderRow.click();
    });
    expect(
      host.querySelector('[data-testid="active-session-canvas"]')?.textContent,
    ).toContain("sess-older");

    // 5. Click .desktop-places .desktop-place[0] -> leaves session and sets aria-current="page"
    const firstPlace = host.querySelectorAll<HTMLButtonElement>(
      ".desktop-places .desktop-place",
    )[0]!;
    act(() => {
      firstPlace.click();
    });
    expect(firstPlace.getAttribute("aria-current")).toBe("page");
    expect(host.querySelector('[data-testid="active-session-canvas"]')).toBeNull();
  });

  it("keeps the workspace session mounted when opening Local Host Management (systemModal)", () => {
    const session: SessionSummary = {
      id: "sess-live-1",
      agent: "codex",
      nativeId: "native-live-1",
      cwd: "/Users/dev/linkshell",
      title: "Live Streaming Session",
      state: "running",
      pendingPermissions: 0,
      lastSeq: 0,
      archived: false,
      createdAt: 10_000,
      updatedAt: 10_000,
    };
    const conn = makeMockConnection(localMac, { sessions: [session] });
    engine.state.setState({
      computers: [localMac],
      localComputer: localMac,
      connection: conn,
      locked: false,
    });
    routerStore.getState().openSession(DESKTOP_LOCAL, "sess-live-1");

    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderSessionWorkspace={({ sessionId }) => (
          <div data-testid="mounted-session">{sessionId}</div>
        )}
      />,
    );

    expect(host.querySelector('[data-testid="mounted-session"]')?.textContent).toBe(
      "sess-live-1",
    );

    const capsuleBtn = host.querySelector(
      ".local-host-capsule__status",
    ) as HTMLButtonElement;
    act(() => {
      capsuleBtn.click();
    });

    expect(routerStore.getState().systemModal).toEqual({
      open: true,
      page: "overview",
    });
    expect(host.querySelector('[data-testid="mounted-session"]')?.textContent).toBe(
      "sess-live-1",
    );
  });

  it("surfaces global Fusion Mode commands in CommandCenter when a remote Mac is online and guards CJK IME Enter", () => {
    const conn = makeMockConnection(localMac);
    engine.state.setState({
      computers: [localMac, remoteMac],
      localComputer: localMac,
      connection: conn,
      locked: false,
    });

    const prevDesktop = window.linkshellDesktop;
    window.linkshellDesktop = {
      shell: "electron",
      platform: "darwin",
      postMessage: vi.fn(),
    };

    try {
      routerStore.getState().setCommandCenterOpen(true);
      mount(<DesktopAppShell platformOverride="macos" />);

      const input = document.querySelector(".command-center__input") as HTMLInputElement;
      expect(input).not.toBeNull();

      act(() => {
        setNativeInputValue(input, "融合");
      });

      const optionsText = Array.from(
        document.querySelectorAll(".command-center__item-title"),
      ).map((el) => el.textContent);
      expect(
        optionsText.some((txt) => txt?.includes("开启融合模式 — Office MacBook Pro")),
      ).toBe(true);

      // CJK IME composition Enter (keyCode 229) must NOT execute or close CommandCenter
      act(() => {
        const imeEvent = new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(imeEvent, "keyCode", { value: 229 });
        input.dispatchEvent(imeEvent);
      });
      expect(routerStore.getState().commandCenterOpen).toBe(true);
    } finally {
      window.linkshellDesktop = prevDesktop;
    }
  });

  it("renders AccessUnlockView when the active computer connection is locked and unlocks on password submit", async () => {
    const unlockMock = vi.fn().mockResolvedValue(undefined);
    const lockedConn = makeMockConnection(remoteMac, {
      status: "locked",
      unlockImpl: unlockMock,
    });

    engine.state.setState({
      computers: [localMac, remoteMac],
      localComputer: localMac,
      connection: lockedConn,
      locked: true,
    });

    mount(<DesktopAppShell platformOverride="macos" />);

    const pwInput = host.querySelector(
      'input[type="password"]',
    ) as HTMLInputElement;
    expect(pwInput).not.toBeNull();

    act(() => {
      setNativeInputValue(pwInput, "secret-pass");
    });

    const buttons = Array.from(host.querySelectorAll("button"));
    const unlockBtn = buttons.find((b) => b.textContent?.includes("解锁电脑"));
    expect(unlockBtn).toBeDefined();

    await act(async () => {
      unlockBtn!.click();
    });

    expect(unlockMock).toHaveBeenCalledWith("secret-pass");
  });

  it("mounts full <App /> assembly, handles #view=manage E2E contract, and bridges openFileInInspector", async () => {
    vi.spyOn(engine, "start").mockResolvedValue(undefined);
    const conn = makeMockConnection(localMac);
    engine.state.setState({
      computers: [localMac],
      localComputer: localMac,
      connection: conn,
      locked: false,
    });

    act(() => {
      root.render(<App />);
    });

    expect(host.querySelector(".desktop-root")).not.toBeNull();
    expect(host.querySelector(".desktop-new-session")).not.toBeNull();

    // 1. Verify #view=manage hash navigation opens SystemHostModal with E2E .management-nav-item tabs
    act(() => {
      window.location.hash = "#view=manage";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(routerStore.getState().systemModal.open).toBe(true);
    const manageNavLabels = Array.from(
      document.querySelectorAll(".management-nav-item"),
    ).map((el) => el.textContent?.trim());
    expect(manageNavLabels).toContain("总览");
    expect(manageNavLabels).toContain("更新");
    expect(manageNavLabels).toContain("通用");

    act(() => {
      routerStore.getState().closeSystemModal();
    });

    // 2. Verify openFileInInspector opens the right-hand Inspector on the files tab even when initially closed
    expect(routerStore.getState().inspectorOpen).toBe(false);
    await act(async () => {
      openFileInInspector(DESKTOP_LOCAL, undefined, "/Users/dev/linkshell/src/App.tsx", 42);
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(routerStore.getState().inspectorOpen).toBe(true);
    expect(routerStore.getState().inspectorTab).toBe("files");
  });

  it("right-aligns sidebar toggle [◧] in .desktop-sidebar-header when expanded and in .workspace-topbar__right when collapsed, suppresses hover-peek on collapse, switches WorkspaceSurfaceTabs, and isolates panel crashes via ErrorBoundary", () => {
    const conn = makeMockConnection(localMac);
    engine.state.setState({
      computers: [localMac, remoteMac],
      localComputer: localMac,
      connection: conn,
      locked: false,
    });

    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderStandaloneTool={({ mode }) => {
          if (mode === "ports") {
            throw new Error("simulated ports crash");
          }
          return <div data-testid="standalone-tool">{mode}</div>;
        }}
      />,
    );

    // 1. Deleted .desktop-sidebar-toggle-pin near traffic lights; right-aligned toggle sits inside .desktop-sidebar-header
    expect(document.documentElement.dataset.platform).toBe("macos");
    expect(host.querySelector(".desktop-sidebar-toggle-pin")).toBeNull();
    const sidebarToggleBtn = host.querySelector(
      ".desktop-sidebar-header button.desktop-sidebar-header__toggle",
    ) as HTMLButtonElement;
    expect(sidebarToggleBtn).not.toBeNull();
    const historyBar = host.querySelector(".workspace-topbar__history");
    expect(historyBar).not.toBeNull();
    expect(historyBar?.querySelector<HTMLButtonElement>('button[aria-label="后退"]')?.disabled).toBe(
      true,
    );
    expect(historyBar?.querySelector<HTMLButtonElement>('button[aria-label="前进"]')?.disabled).toBe(
      true,
    );
    expect(
      host.querySelector(".workspace-topbar__left button.workspace-topbar__sidebar-toggle"),
    ).toBeNull();

    // 2. Clicking right-aligned header toggle collapses sidebar, suppresses immediate hover-peek drawer, and surfaces [◧] in .workspace-topbar__left alongside Back/Forward history controls
    act(() => {
      sidebarToggleBtn.click();
    });
    expect(routerStore.getState().sidebarHidden).toBe(true);
    expect(host.querySelector(".workspace-topbar__history")).not.toBeNull();
    const collapsedTopbarToggle = host.querySelector(
      ".workspace-topbar__left button.workspace-topbar__sidebar-toggle",
    ) as HTMLButtonElement;
    expect(collapsedTopbarToggle).not.toBeNull();
    expect(
      host.querySelector(".workspace-topbar__right button.workspace-topbar__sidebar-toggle"),
    ).toBeNull();

    const edgeSensor = host.querySelector(".desktop-sidebar-edge-sensor") as HTMLElement;
    expect(edgeSensor).not.toBeNull();
    act(() => {
      edgeSensor.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
    });
    expect(host.querySelector(".desktop-sidebar-peek")).toBeNull();

    // 3. WorkspaceSurfaceTabs is hidden on home/session/new-session, and renders cleanly on standalone tool routes
    expect(host.querySelector(".desktop-surface-tabs")).toBeNull();
    act(() => {
      routerStore.getState().navigate({ kind: "terminals", computerKey: DESKTOP_LOCAL });
    });
    expect(host.querySelector('[data-testid="standalone-tool"]')?.textContent).toBe(
      "terminals",
    );
    expect(host.querySelector('.desktop-surface-tab[data-surface="terminals"]')).not.toBeNull();

    // 4. ErrorBoundary isolates a throwing panel without unmounting the shell or left-aligned topbar sidebar toggle
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const portsTab = host.querySelector(
      '.desktop-surface-tab[data-surface="ports"]',
    ) as HTMLButtonElement;
    act(() => {
      portsTab.click();
    });
    expect(host.querySelector(".ls-error-boundary")).not.toBeNull();
    expect(
      host.querySelector(".workspace-topbar__left button.workspace-topbar__sidebar-toggle"),
    ).not.toBeNull();
    errSpy.mockRestore();
  });

  it("places full-width ComputerSwitcher inside .sidebar-top-stack, keeps .desktop-sidebar-header clean with LinkShell + right-aligned [◧], removes duplicate CommandCenter button from WorkspaceTopBar, and protects .workspace-title-primary width", () => {
    const localMacBook: Computer = {
      ...localMac,
      machine: { ...localMac.machine, name: "Local MacBook" },
    };
    const conn = makeMockConnection(localMacBook);
    engine.state.setState({
      computers: [localMacBook, remoteMac],
      localComputer: localMacBook,
      connection: conn,
      locked: false,
    });

    mount(<DesktopAppShell platformOverride="macos" />);

    // 1. Clean drag header holds LinkShell brand mark + wordmark on left + right-aligned [◧]; ComputerSwitcher lives inside .sidebar-top-stack
    const sidebarHeader = host.querySelector(".desktop-sidebar-header");
    expect(
      sidebarHeader?.querySelector('[data-icon="linkshell-mark"]'),
    ).not.toBeNull();
    expect(
      sidebarHeader?.querySelector(".desktop-sidebar-wordmark")?.textContent,
    ).toBe("LinkShell");
    expect(
      sidebarHeader?.querySelector("button.desktop-sidebar-header__toggle"),
    ).not.toBeNull();
    expect(sidebarHeader?.querySelector(".computer-switcher-trigger")).toBeNull();

    const switcherInStack = host.querySelector(
      ".sidebar-top-stack .computer-switcher-trigger__name",
    );
    expect(switcherInStack?.textContent).toBe("Local MacBook");

    // 2. WorkspaceTopBar has no duplicate Command Center button; Sidebar still provides .sidebar-search-row
    expect(
      host.querySelector('.desktop-main-header [aria-label="搜索与命令"]'),
    ).toBeNull();
    expect(host.querySelector(".sidebar-search-row")).not.toBeNull();

    // 3. CSS invariants: .workspace-title-primary hugs short titles while secondary breadcrumb chips shrink first, & collapsed macOS --titlebar-left-inset: 84px
    const cssPath = resolve(testDir, "..", "src", "styles", "shell.css");
    const css = readFileSync(cssPath, "utf8");
    expect(css).toMatch(/\.workspace-title-primary\s*\{[^}]*flex:\s*0 1 auto/);
    expect(css).toMatch(/\.workspace-project-slug\s*\{[^}]*flex:\s*0 5 auto/);

    const chromeCssPath = resolve(testDir, "..", "src", "styles", "chrome.css");
    const chromeCss = readFileSync(chromeCssPath, "utf8");
    expect(chromeCss).not.toContain(".desktop-sidebar-toggle-pin");
    expect(chromeCss).toContain("--titlebar-left-inset: 84px;");
    expect(chromeCss).not.toContain("grid-template-columns 180ms");
    expect(chromeCss).toContain("transition-property: opacity, transform, visibility;");
  });

  it("enforces Phase 5 popover hit-target safety and radical UI de-cluttering across Sidebar, LocalHostCapsule, WorkspaceSurfaceTabs, and WorkspaceTopBar", () => {
    const waitingSess: SessionSummary = {
      id: "sess-wait-1",
      agent: "claude",
      nativeId: "native-wait-1",
      cwd: "/Users/dev/claude-remote",
      title: "Waiting Approval Session",
      state: "waiting",
      pendingPermissions: 1,
      lastSeq: 1,
      archived: false,
      createdAt: 20_000,
      updatedAt: 20_000,
    };
    const runningSess: SessionSummary = {
      id: "sess-run-1",
      agent: "codex",
      nativeId: "native-run-1",
      cwd: "/Users/dev/claude-remote",
      title: "Running Refactor Session",
      state: "running",
      pendingPermissions: 0,
      lastSeq: 2,
      archived: false,
      createdAt: 30_000,
      updatedAt: 30_000,
    };
    const recentIdleSess: SessionSummary = {
      id: "sess-idle-1",
      agent: "antigravity",
      nativeId: "native-idle-1",
      cwd: "/Users/dev/claude-remote",
      title: "Fresh Idle Session",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 3,
      archived: false,
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now() - 1_000,
    };

    const localConn = makeMockConnection(localMac, {
      sessions: [waitingSess, runningSess, recentIdleSess],
    });
    engine.state.setState({
      computers: [localMac, remoteMac],
      localComputer: localMac,
      connection: localConn,
      locked: false,
    });
    routerStore.getState().openSession(DESKTOP_LOCAL, "sess-run-1");

    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderSessionWorkspace={({ sessionId }) => (
          <div data-testid="session-stage">{sessionId}</div>
        )}
      />,
    );

    // 1. Popover hit-target CSS invariant: .computer-switcher-popover never sets display: flex on [popover]
    const cssPath = resolve(testDir, "..", "src", "styles", "shell.css");
    const css = readFileSync(cssPath, "utf8");
    const popoverBlock = css.match(/\.computer-switcher-popover\s*\{[^}]*\}/)?.[0] ?? "";
    expect(popoverBlock).not.toContain("display:");
    expect(css).toContain('.computer-switcher-popover:not([data-state="open"])');
    expect(host.querySelector(".desktop-sidebar-edge-sensor")).toBeNull();

    // 2. WorkspaceSurfaceTabs is NOT rendered on session or new-session routes
    expect(host.querySelector(".desktop-surface-tabs")).toBeNull();

    // 3. Sidebar Active + By Project UX:
    //    - Zero duplicate search IconButton in .sidebar-section__header
    //    - Active section (`section[data-section="active"]`) ONLY pins waiting + running (never idle, even 1s old)
    //    - By Project (`按项目`) below keeps EVERY session & project intact (active sessions also stay in their project!)
    //    - By Project (`按项目`) session rows are single-line (no .tree-session__sub repeating project monogram)
    expect(
      host.querySelector('.sidebar-section__header [aria-label="搜索与命令"]'),
    ).toBeNull();
    const activeSection = host.querySelector('section[data-section="active"]');
    expect(activeSection).not.toBeNull();
    expect(activeSection?.textContent).toContain("活跃会话 (2)");
    expect(
      host.querySelector('[data-pinned-session-id="sess-wait-1"] .tree-session__sub'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-pinned-session-id="sess-run-1"] .tree-session__sub'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-pinned-session-id="sess-idle-1"]'),
    ).toBeNull();
    // Active sessions appear in BOTH the top Active shortcut strip AND their project below;
    // idle sessions appear only in their project below.
    expect(
      host.querySelectorAll('.desktop-sidebar [data-row-session-id="sess-wait-1"]'),
    ).toHaveLength(2);
    expect(
      host.querySelectorAll('.desktop-sidebar [data-row-session-id="sess-run-1"]'),
    ).toHaveLength(2);
    expect(
      host.querySelectorAll('.desktop-sidebar [data-row-session-id="sess-idle-1"]'),
    ).toHaveLength(1);
    const projectsSection = host.querySelector('section[aria-label="项目"]');
    expect(projectsSection?.querySelector(".sidebar-section__title")?.textContent).toContain(
      "按项目",
    );
    expect(
      projectsSection?.querySelector('[data-session-id="sess-wait-1"]'),
    ).not.toBeNull();
    expect(
      projectsSection?.querySelector('[data-session-id="sess-run-1"]'),
    ).not.toBeNull();
    const projectRow = projectsSection?.querySelector(
      '.tree-session[data-session-id="sess-idle-1"]',
    ) as HTMLElement;
    expect(projectRow).not.toBeNull();
    expect(projectRow.dataset.singleLine).toBe("true");
    expect(projectRow.querySelector(".tree-session__sub")).toBeNull();

    // 4. LocalHostCapsule renders ONE unified Settings button (.sidebar-footer-settings-btn) with zero split hover boxes (#73 C.3)
    expect(host.querySelector(".local-host-capsule__dock")).toBeNull();
    expect(
      host.querySelectorAll(".desktop-sidebar-footer button").length,
    ).toBe(1);
    const unifiedFooterBtn = host.querySelector(
      ".desktop-sidebar-footer button.sidebar-footer-settings-btn.local-host-capsule__status",
    );
    expect(unifiedFooterBtn).not.toBeNull();
    expect(unifiedFooterBtn?.textContent).toContain("设置");

    // 5. WorkspaceTopBar omits .workspace-computer-chip on session routes and scopes Terminal & Inspector toggles strictly to session (#73 C.2)
    expect(host.querySelector(".desktop-main-header .workspace-computer-chip")).toBeNull();
    const dockBtn = host.querySelector(
      '.desktop-main-header button[aria-label="打开或收起底部终端"]',
    );
    expect(dockBtn).not.toBeNull();
    expect(dockBtn?.classList.contains("topbar-keycap")).toBe(false);

    // 6. Remote computer state: flat .desktop-places .desktop-place rows (zero boxed .sidebar-remote-strip), and non-session topbar hides [>_] / [◨]
    const remoteConn = makeMockConnection(remoteMac, { sessions: [] });
    act(() => {
      fusionStore.setState({
        byComputer: {
          [remoteMac.key]: {
            phase: "connected",
            connected: true,
            windowCounts: { preview: 2 },
            error: undefined,
          },
        } as unknown as ReturnType<typeof fusionStore.getState>["byComputer"],
      });
      engine.state.setState({
        computers: [localMac, remoteMac],
        localComputer: localMac,
        connection: remoteConn,
        locked: false,
      });
      routerStore.getState().navigate({ kind: "home" });
    });

    expect(host.querySelector(".desktop-main-header .workspace-computer-chip")).not.toBeNull();
    expect(host.querySelector(".sidebar-remote-strip")).toBeNull();
    expect(
      host.querySelector('.desktop-main-header button[aria-label="打开或收起底部终端"]'),
    ).toBeNull();
    const placeLabels = Array.from(
      host.querySelectorAll(".desktop-places .desktop-place__label"),
    ).map((el) => el.textContent);
    expect(placeLabels).toContain("远程屏幕");
  });

  it("renders clean single-row .ls-entity-list in ComputersFleetView, ProjectsOverview, and ArchiveView with human-readable macOS labels, ~/ paths, .ls-collapse-grid accordions, and zero trailing ellipses", async () => {
    const activeProjectSess: SessionSummary = {
      id: "sess-proj-1",
      agent: "claude",
      nativeId: "native-proj-1",
      cwd: "/Users/turning4th/teachvideo",
      title: "Generate slide deck transitions",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 1,
      archived: false,
      createdAt: 40_000,
      updatedAt: 45_000,
    };
    const archivedSess: SessionSummary = {
      id: "sess-arch-1",
      agent: "codex",
      nativeId: "native-arch-1",
      cwd: "/Users/turning4th/claude-remote",
      title: "Archived refactor session",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 1,
      archived: true,
      createdAt: 10_000,
      updatedAt: 12_000,
    };

    const localConn = makeMockConnection(localMac, {
      sessions: [activeProjectSess, archivedSess],
    });
    const remoteConn = makeMockConnection(remoteMac, { sessions: [] });

    vi.spyOn(engine, "retainComputer").mockImplementation((comp) => ({
      connection: comp.key === DESKTOP_LOCAL ? localConn : remoteConn,
      release: () => {},
    }));

    engine.state.setState({
      computers: [localMac, remoteMac],
      localComputer: localMac,
      connection: localConn,
      locked: false,
    });

    // 1. ComputersFleetView: single-column .ls-entity-list, "macOS" (never raw "darwin"), zero sparkbars
    routerStore.getState().navigate({ kind: "computers" });
    mount(<DesktopAppShell platformOverride="macos" />);

    await act(async () => {
      await Promise.resolve();
    });

    const fleetList = host.querySelector(".shell-page .ls-entity-list");
    expect(fleetList).not.toBeNull();
    expect(host.querySelector(".fleet-sparkbars")).toBeNull();
    expect(fleetList?.textContent).toContain("macOS");
    expect(fleetList?.textContent).not.toContain("darwin");
    expect(fleetList?.textContent).toContain("1 个会话");

    // 2. ProjectsOverview: single-column .ls-entity-list, ~/ path shortening, zero ProjectMonogram in list, .ls-collapse-grid accordion
    act(() => {
      routerStore.getState().navigate({ kind: "projects" });
    });

    const projectList = host.querySelector(".shell-page .ls-entity-list") as HTMLElement;
    expect(projectList).not.toBeNull();
    expect(host.querySelector(".projects-grid")).toBeNull();
    expect(projectList.querySelector(".project-monogram")).toBeNull();
    expect(projectList.querySelector(".ls-entity-row__path")?.textContent).toBe("~/teachvideo");
    expect(projectList.textContent).toContain("1 个会话");

    const projectSearch = host.querySelector(
      ".shell-page input.ls-input",
    ) as HTMLInputElement;
    expect(projectSearch?.placeholder).toBe("搜索项目或路径");
    expect(projectSearch?.placeholder).not.toContain("…");

    const collapseGrid = projectList.querySelector(".ls-collapse-grid") as HTMLElement;
    expect(collapseGrid?.dataset.open).toBe("false");
    expect(
      collapseGrid?.querySelector(".ls-collapse-grid__inner")?.hasAttribute("inert"),
    ).toBe(true);

    const projectMainBtn = projectList.querySelector(
      ".ls-entity-row__main",
    ) as HTMLButtonElement;
    act(() => {
      projectMainBtn.click();
    });
    expect(collapseGrid?.dataset.open).toBe("true");
    expect(
      collapseGrid?.querySelector(".ls-collapse-grid__inner")?.hasAttribute("inert"),
    ).toBe(false);
    expect(projectList.querySelector(".ls-entity-subrow")?.textContent).toContain(
      "Generate slide deck transitions",
    );

    // 3. ArchiveView: single-column .ls-entity-list, ~/ path, zero trailing ellipsis in search placeholder
    await act(async () => {
      routerStore.getState().navigate({ kind: "archive" });
      await Promise.resolve();
    });

    const archiveList = host.querySelector(".shell-page .ls-entity-list") as HTMLElement;
    expect(archiveList).not.toBeNull();
    expect(archiveList.querySelector(".ls-entity-row__path")?.textContent).toBe(
      "~/claude-remote",
    );
    const archiveSearch = host.querySelector(
      ".shell-page input.ls-input",
    ) as HTMLInputElement;
    expect(archiveSearch?.placeholder).toBe("搜索已归档的会话");
    expect(archiveSearch?.placeholder).not.toContain("…");
  });

  it("keeps a computer row's connection when the computer object is replaced, so the last holder never reconnects in a loop", async () => {
    const localConn = makeMockConnection(localMac, { sessions: [] });
    const remoteConn = makeMockConnection(remoteMac, { sessions: [] });
    const released: string[] = [];
    const retain = vi.spyOn(engine, "retainComputer").mockImplementation((comp) => ({
      connection: comp.key === DESKTOP_LOCAL ? localConn : remoteConn,
      release: () => released.push(comp.key),
    }));

    // The remote computer is the selected one: the local row is the only holder of the local connection.
    engine.state.setState({
      computers: [localMac, remoteMac],
      localComputer: localMac,
      connection: remoteConn,
      locked: false,
    });
    routerStore.getState().navigate({ kind: "computers" });
    mount(<DesktopAppShell platformOverride="macos" />);
    await act(async () => {
      await Promise.resolve();
    });
    const heldBefore = retain.mock.calls.filter(([comp]) => comp.key === DESKTOP_LOCAL).length;
    expect(heldBefore).toBeGreaterThan(0);

    // What a presence refresh or a reconnect's machine.info does: the same computer, a new object.
    for (let round = 0; round < 3; round++) {
      const refreshed: Computer = { ...localMac, machine: { ...localMac.machine } };
      await act(async () => {
        engine.state.setState({ computers: [refreshed, remoteMac], localComputer: refreshed });
        await Promise.resolve();
      });
    }

    expect(retain.mock.calls.filter(([comp]) => comp.key === DESKTOP_LOCAL).length).toBe(heldBefore);
    expect(released).not.toContain(DESKTOP_LOCAL);
  });

  it("groups sessions and projects by 电脑 → 项目 → 会话 when switched to 所有电脑 and updates live as remote connections finish syncing", async () => {
    const chengduMini: Computer = {
      key: "relay:chengdu-mini",
      gateway: "wss://gateway.itool.tech",
      machine: {
        id: "machine-chengdu-mini",
        name: "成都-mini",
        online: true,
        platform: "darwin",
        signKey: "chengdu-sign-key",
        boxKey: "chengdu-box-key",
        via: "account",
      },
    };
    const winWorkstation: Computer = {
      key: "relay:win-workstation",
      gateway: "wss://gateway.itool.tech",
      machine: {
        id: "machine-win-workstation",
        name: "Win Workstation",
        online: true,
        platform: "win32",
        signKey: "win-sign-key",
        boxKey: "win-box-key",
        via: "paired",
      },
    };

    const localSession: SessionSummary = {
      id: "local-s1",
      agent: "claude",
      nativeId: "native-local-s1",
      cwd: "/Users/turning4th/claude-remote",
      title: "Local desktop UI polish",
      state: "running",
      pendingPermissions: 0,
      lastSeq: 1,
      archived: false,
      createdAt: 50_000,
      updatedAt: 52_000,
    };
    const localIdleSession: SessionSummary = {
      id: "local-s2",
      agent: "claude",
      nativeId: "native-local-s2",
      cwd: "/Users/turning4th/claude-remote",
      title: "Local desktop architecture notes",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 1,
      archived: false,
      createdAt: 48_000,
      updatedAt: 49_000,
    };
    const winWaitingSession: SessionSummary = {
      id: "win-s1",
      agent: "codex",
      nativeId: "native-win-s1",
      cwd: "C:\\Users\\dev\\teachvideo\\runs\\20261112-01\\01",
      title: "Approve Windows DXGI encoder config",
      state: "waiting",
      pendingPermissions: 1,
      lastSeq: 2,
      archived: false,
      createdAt: 60_000,
      updatedAt: 61_000,
    };
    const winShardSession: SessionSummary = {
      id: "win-s2",
      agent: "codex",
      nativeId: "native-win-s2",
      cwd: "C:\\Users\\dev\\teachvideo\\runs\\20261112-01\\02",
      title: "Render shard 02 slides",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 3,
      archived: false,
      createdAt: 55_000,
      updatedAt: 56_000,
    };

    const localConn = makeMockConnection(localMac, { sessions: [localSession, localIdleSession] });
    // 成都-mini starts still syncing (`sessionsLoaded: false`, `sessions: []`)
    const chengduConn = makeMockConnection(chengduMini, {
      status: "connecting",
      sessions: [],
      sessionsLoaded: false,
    });
    const winConn = makeMockConnection(winWorkstation, {
      sessions: [winWaitingSession, winShardSession],
    });

    const connByKey: Record<string, Connection> = {
      [localMac.key]: localConn,
      [chengduMini.key]: chengduConn,
      [winWorkstation.key]: winConn,
    };

    vi.spyOn(engine, "retainComputer").mockImplementation((comp) => ({
      connection: connByKey[comp.key] ?? localConn,
      release: () => {},
    }));
    const selectSpy = vi.spyOn(engine, "select").mockImplementation((comp) => {
      engine.state.setState({ connection: connByKey[comp.key] ?? localConn });
    });

    engine.state.setState({
      computers: [chengduMini, localMac, winWorkstation],
      localComputer: localMac,
      connection: localConn,
      locked: false,
    });

    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderSessionWorkspace={({ computerKey, sessionId }) => (
          <div data-testid="opened-session">{`${computerKey}:${sessionId}`}</div>
        )}
      />,
    );

    // 1. Default scope ("computer"): flat single-computer project tree (1 project on 本机), no .tree-computer, zero .project-monogram, and .sidebar-sessions-scope-bar precedes section[data-section="active"]!
    expect(host.querySelector(".tree-computer")).toBeNull();
    expect(host.querySelectorAll(".desktop-sidebar .project-monogram").length).toBe(0);
    expect(host.querySelector(".desktop-sidebar .tree-project__icon")).not.toBeNull();

    const scopeBar = host.querySelector(".desktop-sidebar .sidebar-sessions-scope-bar") as HTMLElement;
    const activeSectionBefore = host.querySelector(
      '.desktop-sidebar section[data-section="active"]',
    ) as HTMLElement;
    expect(scopeBar).not.toBeNull();
    expect(activeSectionBefore).not.toBeNull();
    expect(
      Boolean(
        scopeBar.compareDocumentPosition(activeSectionBefore) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(
      activeSectionBefore.querySelector('[data-pinned-session-id="local-s1"]')?.textContent,
    ).not.toContain("Local Studio");
    expect(
      activeSectionBefore.querySelector('[data-pinned-session-id="win-s1"]'),
    ).toBeNull();

    const placesCountsBefore = Array.from(
      host.querySelectorAll(".desktop-places .desktop-place__count"),
    ).map((el) => el.textContent);
    expect(placesCountsBefore[0]).toBe("1");

    // 2. Click "所有电脑" in Sidebar -> renders 3-level 电脑 → 项目 → 会话 hierarchy AND updates Active section with computer badges
    const allScopeBtn = Array.from(
      host.querySelectorAll(".desktop-sidebar .sidebar-scope-switch__btn"),
    ).find((btn) => btn.textContent?.includes("所有电脑")) as HTMLButtonElement;
    const computerScopeBtn = Array.from(
      host.querySelectorAll(".desktop-sidebar .sidebar-scope-switch__btn"),
    ).find((btn) => btn.textContent?.includes("当前电脑")) as HTMLButtonElement;
    expect(allScopeBtn).not.toBeNull();
    expect(computerScopeBtn).not.toBeNull();

    await act(async () => {
      allScopeBtn.click();
      await Promise.resolve();
    });

    expect(host.querySelectorAll(".desktop-sidebar .project-monogram").length).toBe(0);
    const localPinAll = host.querySelector(
      '[data-pinned-session-id="local-s1"]',
    ) as HTMLElement;
    expect(localPinAll?.textContent).toContain("claude-remote · Local Studio");

    // Toggle back to "当前电脑" -> Active section strictly filters out remote win-s1, then back to "所有电脑"
    await act(async () => {
      computerScopeBtn.click();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-pinned-session-id="win-s1"]')).toBeNull();
    expect(
      host.querySelector('[data-pinned-session-id="local-s1"]')?.textContent,
    ).not.toContain("· Local Studio");

    await act(async () => {
      allScopeBtn.click();
      await Promise.resolve();
    });

    const computerBlocks = Array.from(
      host.querySelectorAll(".desktop-sidebar .tree-computer"),
    ) as HTMLElement[];
    expect(computerBlocks.map((el) => el.dataset.computerKey)).toEqual([
      DESKTOP_LOCAL,
      winWorkstation.key,
      chengduMini.key,
    ]);

    // Win Workstation consolidates shard paths into 1 "teachvideo" project without redundant "· Win Workstation" suffix
    // and keeps BOTH waiting win-s1 and idle win-s2 inside its project tree (Active above never strips project entries)
    const winBlock = host.querySelector(
      `.tree-computer[data-computer-key="${winWorkstation.key}"]`,
    ) as HTMLElement;
    const winProjectNames = Array.from(
      winBlock.querySelectorAll(".tree-project__name"),
    ).map((el) => el.textContent);
    expect(winProjectNames).toEqual(["teachvideo"]);
    expect(
      winBlock.querySelectorAll(".tree-session[data-session-id]").length,
    ).toBe(2);
    expect(
      winBlock.querySelector('.tree-session[data-session-id="win-s2"]'),
    ).not.toBeNull();
    expect(
      winBlock.querySelector('.tree-session[data-session-id="win-s1"]'),
    ).not.toBeNull();

    // 成都-mini shows syncing state while sessionsLoaded is false
    const chengduBlock = host.querySelector(
      `.tree-computer[data-computer-key="${chengduMini.key}"]`,
    ) as HTMLElement;
    expect(chengduBlock.querySelector(".tree-computer__sync")?.textContent).toBe(
      "同步中",
    );

    // Cross-computer Waiting section ("待你处理") includes Win Workstation's waiting session with computer badge
    const waitingPin = host.querySelector(
      '[data-pinned-session-id="win-s1"]',
    ) as HTMLElement;
    expect(waitingPin).not.toBeNull();
    expect(waitingPin.textContent).toContain("Win Workstation");

    // Collapsing a Level-1 computer group sets data-open="false" and inert on .ls-collapse-grid__inner
    const winToggle = winBlock.querySelector(
      ".tree-computer__toggle",
    ) as HTMLButtonElement;
    act(() => {
      winToggle.click();
    });
    expect(winBlock.dataset.open).toBe("false");
    expect(
      winBlock
        .querySelector(".ls-collapse-grid > .ls-collapse-grid__inner")
        ?.hasAttribute("inert"),
    ).toBe(true);
    act(() => {
      winToggle.click();
    });
    expect(winBlock.dataset.open).toBe("true");

    // 3. Live async store update on 成都-mini updates Sidebar & 项目 place count immediately without manual refresh!
    //    Running chengdu-s1 lands in Active (zero duplicates), while idle chengdu-s2 populates 成都-mini's project tree.
    const chengduSession: SessionSummary = {
      id: "chengdu-s1",
      agent: "claude",
      nativeId: "native-chengdu-s1",
      cwd: "/Users/mini/mini-agent",
      title: "Sync gateway metrics",
      state: "running",
      pendingPermissions: 0,
      lastSeq: 4,
      archived: false,
      createdAt: 70_000,
      updatedAt: 71_000,
    };
    const chengduIdleSession: SessionSummary = {
      id: "chengdu-s2",
      agent: "claude",
      nativeId: "native-chengdu-s2",
      cwd: "/Users/mini/mini-agent",
      title: "Inspect relay latency logs",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 2,
      archived: false,
      createdAt: 40_000,
      updatedAt: 45_000,
    };

    act(() => {
      chengduConn.store.setState({
        status: "online",
        sessionsLoaded: true,
        sessions: {
          [chengduSession.id]: chengduSession,
          [chengduIdleSession.id]: chengduIdleSession,
        },
      });
    });

    const updatedChengduBlock = host.querySelector(
      `.tree-computer[data-computer-key="${chengduMini.key}"]`,
    ) as HTMLElement;
    expect(updatedChengduBlock.querySelector(".tree-computer__sync")).toBeNull();
    expect(
      updatedChengduBlock.querySelector(".tree-computer__count")?.textContent,
    ).toBe("2");
    expect(
      updatedChengduBlock.querySelector(".tree-project__name")?.textContent,
    ).toBe("mini-agent");
    expect(
      updatedChengduBlock.querySelector(
        '.tree-session[data-session-id="chengdu-s2"]',
      ),
    ).not.toBeNull();
    expect(
      updatedChengduBlock.querySelector(
        '.tree-session[data-session-id="chengdu-s1"]',
      ),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-pinned-session-id="chengdu-s1"]'),
    ).not.toBeNull();

    // 项目 place count badge in .desktop-places now reflects all 3 consolidated projects across the 3 computers
    const placesCountsAfter = Array.from(
      host.querySelectorAll(".desktop-places .desktop-place__count"),
    ).map((el) => el.textContent);
    expect(placesCountsAfter[0]).toBe("3");

    // 4. Navigate to 项目 page (ProjectsOverview) -> renders .ls-computer-section per computer -> .ls-entity-list -> expandable sessions
    act(() => {
      routerStore.getState().navigate({ kind: "projects" });
    });

    const sections = Array.from(
      host.querySelectorAll(".shell-page .ls-computer-section"),
    ) as HTMLElement[];
    expect(sections.map((el) => el.dataset.computerKey)).toEqual([
      DESKTOP_LOCAL,
      winWorkstation.key,
      chengduMini.key,
    ]);

    const chengduSection = host.querySelector(
      `.ls-computer-section[data-computer-key="${chengduMini.key}"]`,
    ) as HTMLElement;
    expect(chengduSection.textContent).toContain("成都-mini");
    expect(chengduSection.textContent).toContain("网关");
    expect(chengduSection.textContent).toContain("1 个项目");

    // Expand 成都-mini's project row and click its session subrow -> selects 成都-mini and opens session
    const chengduProjectMain = chengduSection.querySelector(
      ".ls-entity-row__main",
    ) as HTMLButtonElement;
    act(() => {
      chengduProjectMain.click();
    });
    const chengduSubrow = chengduSection.querySelector(
      ".ls-entity-subrow",
    ) as HTMLButtonElement;
    expect(chengduSubrow?.textContent).toContain("Sync gateway metrics");

    act(() => {
      chengduSubrow.click();
    });
    expect(selectSpy).toHaveBeenCalledWith(
      expect.objectContaining({ key: chengduMini.key }),
    );
    expect(host.querySelector('[data-testid="opened-session"]')?.textContent).toBe(
      `${chengduMini.key}:chengdu-s1`,
    );
  });

  it("synchronizes computer-bound routes on switchToComputer, scopes Right Side Panel & Bottom Dock to session, and renders standalone single-bar Remote Screen (#73 C.1–C.3)", () => {
    const remoteSession: SessionSummary = {
      id: "remote-sess-1",
      agent: "claude",
      nativeId: "native-remote-1",
      cwd: "/Users/remote/linkshell-pack",
      title: "Build notarized universal DMG artifact for standalone macOS release",
      state: "running",
      pendingPermissions: 0,
      lastSeq: 1,
      archived: false,
      createdAt: 80_000,
      updatedAt: 82_000,
    };

    const localConn = makeMockConnection(localMac, { sessions: [] });
    const remoteConn = makeMockConnection(remoteMac, { sessions: [remoteSession] });

    const selectSpy = vi.spyOn(engine, "select").mockImplementation((comp) => {
      engine.state.setState({
        connection: comp.key === DESKTOP_LOCAL ? localConn : remoteConn,
      });
    });

    engine.state.setState({
      computers: [localMac, remoteMac],
      localComputer: localMac,
      connection: remoteConn,
      locked: false,
    });

    // 1. Remote new-session with remote cwd -> switching back to 本机 resets computerKey AND clears stale cwd
    routerStore.getState().openNewSession(remoteMac.key, "/Users/remote/linkshell-pack");
    expect(routerStore.getState().activeRoute).toEqual({
      kind: "new-session",
      computerKey: remoteMac.key,
      cwd: "/Users/remote/linkshell-pack",
    });

    act(() => {
      switchToComputer(localMac);
    });
    expect(selectSpy).toHaveBeenCalledWith(localMac);
    expect(routerStore.getState().activeRoute).toEqual({
      kind: "new-session",
      computerKey: DESKTOP_LOCAL,
      cwd: undefined,
    });

    // 2. Remote session with Inspector & Bottom Dock open -> full readable session title, zero crushed .workspace-computer-chip
    act(() => {
      switchToComputer(remoteMac);
      routerStore.getState().openSession(remoteMac.key, "remote-sess-1");
      routerStore.getState().toggleInspector(true);
      routerStore.getState().toggleBottomDock(true);
    });

    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderSessionWorkspace={({ sessionId }) => (
          <div data-testid="session-view">{sessionId}</div>
        )}
        renderRemoteScreenWorkspace={({ computerKey }) => (
          <div className="ls-remote-workspace" data-testid="remote-screen-view">
            <div className="ls-remote-subbar chrome-bar">{computerKey}</div>
          </div>
        )}
        renderInspector={() => <div data-testid="right-inspector">Inspector</div>}
        renderBottomTerminal={() => <div data-testid="bottom-dock">Dock</div>}
      />,
    );

    expect(host.querySelector('[data-testid="right-inspector"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="bottom-dock"]')).not.toBeNull();
    expect(host.querySelector(".desktop-main-header .workspace-computer-chip")).toBeNull();
    expect(
      host.querySelector(".workspace-title-primary--session")?.textContent,
    ).toBe("Build notarized universal DMG artifact for standalone macOS release");

    // 3. Navigating to standalone Remote Screen omits WorkspaceTopBar, WorkspaceSurfaceTabs, Inspector, and Bottom Dock
    act(() => {
      routerStore.getState().openScreen(remoteMac.key);
    });

    expect(host.querySelector('[data-testid="remote-screen-view"]')).not.toBeNull();
    expect(host.querySelector(".desktop-main-header")).toBeNull();
    expect(host.querySelector(".desktop-surface-tabs")).toBeNull();
    expect(host.querySelector('[data-testid="right-inspector"]')).toBeNull();
    expect(host.querySelector('[data-testid="bottom-dock"]')).toBeNull();

    // 4. Switching back to 本机 from remote screen route navigates cleanly to home on 本机 (never stuck on remote screen)
    act(() => {
      switchToComputer(localMac);
    });
    expect(routerStore.getState().activeRoute).toEqual({ kind: "home" });
    expect(engine.state.getState().connection?.computer.key).toBe(DESKTOP_LOCAL);
  });

  it("preserves retained metadata connections across computers array reference churn (#74) and loads/paginates real archived sessions in ArchiveView (#73 C.4)", async () => {
    const archivedPage1: SessionSummary = {
      id: "arch-local-1",
      agent: "claude",
      nativeId: "native-arch-1",
      cwd: "/Users/turning4th/claude-remote",
      title: "Archived page 1 session",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 1,
      archived: true,
      createdAt: 10_000,
      updatedAt: 15_000,
    };
    const archivedPage2: SessionSummary = {
      id: "arch-local-2",
      agent: "codex",
      nativeId: "native-arch-2",
      cwd: "/Users/turning4th/claude-remote",
      title: "Archived older page 2 session",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 1,
      archived: true,
      createdAt: 5_000,
      updatedAt: 6_000,
    };
    const remoteArchived: SessionSummary = {
      id: "arch-remote-1",
      agent: "codex",
      nativeId: "native-arch-r1",
      cwd: "/Users/remote/builder",
      title: "Remote archived build session",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 1,
      archived: true,
      createdAt: 20_000,
      updatedAt: 22_000,
    };

    let localLoadCalls = 0;
    const localConn = makeMockConnection(localMac, {
      sessions: [],
      loadArchivedImpl: async () => {
        localLoadCalls += 1;
        if (localLoadCalls === 1) {
          localConn.store.setState({
            sessions: { [archivedPage1.id]: archivedPage1 },
            archivedNextBefore: 15_000,
            archivedNextBeforeId: archivedPage1.id,
          });
        } else {
          localConn.store.setState({
            sessions: {
              [archivedPage1.id]: archivedPage1,
              [archivedPage2.id]: archivedPage2,
            },
            archivedNextBefore: undefined,
            archivedNextBeforeId: undefined,
          });
        }
      },
    });

    const remoteLoadSpy = vi.fn().mockImplementation(async () => {
      remoteConn.store.setState({
        sessions: { [remoteArchived.id]: remoteArchived },
      });
    });
    const remoteConn = makeMockConnection(remoteMac, {
      sessions: [],
      loadArchivedImpl: remoteLoadSpy,
    });

    const releaseCounts: Record<string, number> = {
      [localMac.key]: 0,
      [remoteMac.key]: 0,
    };
    const retainCounts: Record<string, number> = {
      [localMac.key]: 0,
      [remoteMac.key]: 0,
    };

    vi.spyOn(engine, "retainComputer").mockImplementation((comp) => {
      retainCounts[comp.key] = (retainCounts[comp.key] ?? 0) + 1;
      return {
        connection: comp.key === DESKTOP_LOCAL ? localConn : remoteConn,
        release: () => {
          releaseCounts[comp.key] = (releaseCounts[comp.key] ?? 0) + 1;
        },
      };
    });

    setProjectScope("all");
    routerStore.getState().navigate({ kind: "archive" });
    engine.state.setState({
      computers: [localMac, remoteMac],
      localComputer: localMac,
      connection: localConn,
      locked: false,
    });

    mount(<DesktopAppShell platformOverride="macos" />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Both computers' archived sessions loaded via loadArchived() and grouped under .ls-computer-section
    expect(localLoadCalls).toBe(1);
    expect(remoteLoadSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".shell-page")?.textContent).toContain(
      "Archived page 1 session",
    );
    expect(host.querySelector(".shell-page")?.textContent).toContain(
      "Remote archived build session",
    );

    const baselineLocalRetains = retainCounts[localMac.key]!;
    const baselineRemoteRetains = retainCounts[remoteMac.key]!;
    expect(baselineLocalRetains).toBeGreaterThanOrEqual(1);
    expect(baselineRemoteRetains).toBeGreaterThanOrEqual(1);

    // 2. Simulate live gateway presence / refreshLocal replacing `computers` array with fresh object clones (#74):
    //    retained connections MUST NOT drop refcount or call release()!
    act(() => {
      engine.state.setState({
        computers: [
          { ...localMac, machine: { ...localMac.machine, name: "Local Studio Renamed" } },
          { ...remoteMac, machine: { ...remoteMac.machine } },
        ],
      });
    });
    expect(releaseCounts[localMac.key]).toBe(0);
    expect(releaseCounts[remoteMac.key]).toBe(0);
    expect(retainCounts[localMac.key]).toBe(baselineLocalRetains);
    expect(retainCounts[remoteMac.key]).toBe(baselineRemoteRetains);

    // 3. Clicking "加载更多" fetches page 2 when archivedNextBefore is present
    const loadMoreBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>(".archive-load-more-row button"),
    ).find((b) => b.textContent?.includes("加载更多"));
    expect(loadMoreBtn).toBeDefined();

    await act(async () => {
      loadMoreBtn!.click();
      await Promise.resolve();
    });

    expect(localLoadCalls).toBe(2);
    expect(host.querySelector(".shell-page")?.textContent).toContain(
      "Archived older page 2 session",
    );
    expect(host.querySelector(".archive-load-more-row")).toBeNull();
  });

  it("enforces permanent zero-3px-stripe ban across all stylesheets, stable Right Side Panel tab geometry, centered remote stage, and Windows caption parity (#73 C.5 & #75)", () => {
    const styleFiles = [
      "tokens.css",
      "chrome.css",
      "primitives.css",
      "shell.css",
      "session.css",
      "inspector.css",
      "remote.css",
      "system.css",
    ];

    for (const file of styleFiles) {
      const content = readFileSync(
        resolve(testDir, "..", "src", "styles", file),
        "utf8",
      );
      expect(content, `${file} must contain zero 3px solid stripes`).not.toContain(
        "3px solid",
      );
    }

    const chromeCss = readFileSync(
      resolve(testDir, "..", "src", "styles", "chrome.css"),
      "utf8",
    );
    expect(chromeCss).not.toContain("!important");
    expect(chromeCss).toContain("--ls-win-caption-w: 138px");
    expect(chromeCss).toContain('[data-screen-fullscreen="true"]');

    const remoteCss = readFileSync(
      resolve(testDir, "..", "src", "styles", "remote.css"),
      "utf8",
    );
    expect(remoteCss).toMatch(
      /\.ls-screen-stage-viewport\s*\{[^}]*position:\s*absolute;\s*inset:\s*0;/s,
    );
    expect(remoteCss).toContain(".ls-screen-fullscreen-handle");

    const inspectorCss = readFileSync(
      resolve(testDir, "..", "src", "styles", "inspector.css"),
      "utf8",
    );
    expect(inspectorCss).toContain(".ls-inspector-header");
    expect(inspectorCss).toContain("interpolate-size: allow-keywords");
    expect(inspectorCss).toContain(":not(.ls-inspector-tabstrip)");
    expect(inspectorCss).toMatch(
      /\.ls-inspector-tab__label\s+\.inspector-tab-title\s*\{[^}]*display:\s*block;/s,
    );
    expect(inspectorCss).toMatch(
      /\.ls-inspector-tabstrip\s+\.ls-inspector-tab\.ls-tab\[aria-selected="true"\]::after[^}]*content:\s*none;/s,
    );
    expect(inspectorCss).toContain(".ls-newtab__tools-grid");
    expect(inspectorCss).toContain(".ls-newtab__tool-card");
    expect(inspectorCss).toContain(".ls-subagent-panel");
    expect(inspectorCss).toContain(".ls-sidechat-panel");
  });

  it("renders bare {macName} without '融合模式 · ' prefix in Home Hub on macOS, shows the same .home-fusion-row items on Windows clients, and renders Ctrl+/Alt+ shortcuts without macOS glyphs", () => {
    const prevDesktop = window.linkshellDesktop;
    const air3 = {
      ...remoteMac,
      key: "wss://gateway.itool.tech#air3",
      machine: { ...remoteMac.machine, id: "m-air3", name: "air3", platform: "darwin", online: true },
    };
    const packager = {
      ...remoteMac,
      key: "wss://gateway.itool.tech#packager",
      machine: { ...remoteMac.machine, id: "m-pack", name: "打包机", platform: "darwin", online: true },
    };
    const chengduMini = {
      ...remoteMac,
      key: "wss://gateway.itool.tech#chengdu",
      machine: { ...remoteMac.machine, id: "m-cd", name: "成都-mini", platform: "darwin", online: true },
    };
    const localConn = makeMockConnection(localMac);

    engine.state.setState({
      computers: [localMac, air3, packager, chengduMini],
      localComputer: localMac,
      connection: localConn,
      locked: false,
    });
    routerStore.setState({ activeRoute: { kind: "home" } });

    try {
      // 1. macOS Electron client -> renders bare `{macName}` (`air3`, `打包机`, `成都-mini`), zero `"融合模式 · "` prefix
      window.linkshellDesktop = {
        shell: "electron",
        platform: "darwin",
        postMessage: vi.fn(),
      };
      mount(<DesktopAppShell platformOverride="macos" />);

      const macTitles = Array.from(
        host.querySelectorAll(".home-fusion-row__title"),
      ).map((el) => el.textContent?.trim());
      expect(macTitles).toEqual(["air3", "打包机", "成都-mini"]);
      for (const title of macTitles) {
        expect(title).not.toContain("融合模式");
      }

      // 2. Windows Electron client -> renders 0 `.home-fusion-row` elements & Ctrl+/Alt+ shortcuts (0 ⌘/⌥ glyphs)
      window.linkshellDesktop = {
        shell: "electron",
        platform: "win32",
        postMessage: vi.fn(),
      };
      act(() => {
        routerStore.getState().setShortcutSheetOpen(true);
        root.render(
          <I18nProvider>
            <DialogProvider>
              <DesktopAppShell platformOverride="windows" />
            </DialogProvider>
          </I18nProvider>,
        );
      });

      expect(document.documentElement.dataset.platform).toBe("windows");
      // Windows fuses Mac apps too (docs/v2/fusion.md §8.1).
      expect(host.querySelectorAll(".home-fusion-row")).toHaveLength(3);

      const allKbdText = Array.from(document.querySelectorAll(".ls-kbd"))
        .map((el) => el.textContent ?? "")
        .join(" ");
      expect(allKbdText).toContain("Ctrl");
      expect(allKbdText).not.toContain("⌘");
      expect(allKbdText).not.toContain("⌥");
    } finally {
      act(() => {
        routerStore.getState().setShortcutSheetOpen(false);
      });
      window.linkshellDesktop = prevDesktop;
    }
  });

  const sessionFixture = (id: string, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
    id,
    agent: "codex",
    nativeId: `native-${id}`,
    cwd: "/Users/dev/repo-alpha",
    title: `Session ${id}`,
    state: "idle",
    pendingPermissions: 0,
    lastSeq: 0,
    archived: false,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  });

  const fakeDialogs = () => ({
    confirm: vi.fn().mockResolvedValue(true),
    prompt: vi.fn().mockResolvedValue(null),
    choose: vi.fn().mockResolvedValue(null),
  });

  const pressKey = (init: KeyboardEventInit, target: EventTarget = window) => {
    act(() => {
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    });
  };

  it("opens the session named by an open-session desktop command and keeps cwd on new-session", () => {
    const router = createRouterStore({ location: { getHash: () => "", setHash: () => {} } });
    const selectComputer = vi.fn();
    const detach = attachRouterListeners(router, selectComputer);
    try {
      window.dispatchEvent(
        new CustomEvent(DESKTOP_COMMAND_EVENT, {
          detail: { command: "open-session", computerKey: remoteMac.key, sessionId: "sess-n" },
        }),
      );
      expect(selectComputer).toHaveBeenCalledWith(remoteMac.key);
      expect(router.getState().activeRoute).toEqual({
        kind: "session",
        computerKey: remoteMac.key,
        sessionId: "sess-n",
      });
      window.dispatchEvent(
        new CustomEvent(DESKTOP_COMMAND_EVENT, {
          detail: { command: "new-session", computerKey: DESKTOP_LOCAL, cwd: "/Users/dev/repo" },
        }),
      );
      expect(router.getState().activeRoute).toEqual({
        kind: "new-session",
        computerKey: DESKTOP_LOCAL,
        cwd: "/Users/dev/repo",
      });
    } finally {
      detach();
    }
  });

  it("deletes from the session menu without leaving the open session, and replaces the route only when it is the active one", async () => {
    const prevDesktop = window.linkshellDesktop;
    window.linkshellDesktop = { shell: "electron", platform: "darwin", postMessage: vi.fn() };
    const open = sessionFixture("sess-open");
    const other = sessionFixture("sess-other");
    const conn = makeMockConnection(localMac, { sessions: [open, other] });
    try {
      routerStore.getState().navigate({ kind: "projects" });
      routerStore.getState().openSession(DESKTOP_LOCAL, "sess-other");
      routerStore.getState().openSession(DESKTOP_LOCAL, "sess-open");
      bridgeMock.nativeMenuChoice = "delete";

      await openSessionContextMenu(other, {
        connection: conn,
        dialogs: fakeDialogs(),
        navigateSession: vi.fn(),
        locale: "zh",
      });
      expect(conn.store.getState().deleteSession).toHaveBeenCalledWith("sess-other", undefined);
      expect(routerStore.getState().activeRoute).toEqual({
        kind: "session",
        computerKey: DESKTOP_LOCAL,
        sessionId: "sess-open",
      });
      expect(
        routerStore
          .getState()
          .history.some((route) => route.kind === "session" && route.sessionId === "sess-other"),
      ).toBe(false);

      await openSessionContextMenu(open, {
        connection: conn,
        dialogs: fakeDialogs(),
        navigateSession: vi.fn(),
        locale: "zh",
      });
      expect(routerStore.getState().activeRoute).toEqual({ kind: "home" });
      act(() => {
        routerStore.getState().back();
      });
      expect(routerStore.getState().activeRoute).toEqual({ kind: "projects" });
    } finally {
      bridgeMock.nativeMenuChoice = null;
      window.linkshellDesktop = prevDesktop;
    }
  });

  it("starts a generated project's new session without a fake cwd and hides reveal / copy path", async () => {
    const prevDesktop = window.linkshellDesktop;
    window.linkshellDesktop = { shell: "electron", platform: "darwin", postMessage: vi.fn() };
    const conn = makeMockConnection(localMac);
    const openNewSession = vi.fn();
    try {
      bridgeMock.nativeMenuChoice = "new";
      await openProjectContextMenu(
        {
          key: "codex-chats:2026-11",
          cwd: "/Users/dev/.codex/chats",
          name: "Codex Chats",
          generated: true,
          sessions: [],
        },
        { connection: conn, dialogs: fakeDialogs(), openNewSession, locale: "zh" },
      );
      expect(openNewSession).toHaveBeenCalledWith("");

      await openProjectContextMenu(
        { key: "/Users/dev/repo-alpha", cwd: "/Users/dev/repo-alpha", name: "repo-alpha", sessions: [] },
        { connection: conn, dialogs: fakeDialogs(), openNewSession, locale: "zh" },
      );
      expect(openNewSession).toHaveBeenLastCalledWith("/Users/dev/repo-alpha");
    } finally {
      bridgeMock.nativeMenuChoice = null;
      window.linkshellDesktop = prevDesktop;
    }
  });

  it("builds the shortcuts sheet from the binding table and lists only keys something handles", () => {
    const mac = shortcutSheetSections("macos");
    const macKeys = mac.flatMap((section) => section.rows.map((row) => row.keys));
    for (const binding of Object.values(DESKTOP_SHORTCUTS)) {
      expect(macKeys).toContain(formatShortcut(binding, "macos"));
    }
    expect(macKeys).toContain("⌃⇧⌘F");
    expect(macKeys).not.toContain("⌃⌘F");
    expect(macKeys).not.toContain("⇧⌘F");
    expect(macKeys).not.toContain("Esc");
    expect(macKeys).toContain("⌘1…9");

    const win = shortcutSheetSections("windows").flatMap((section) =>
      section.rows.map((row) => row.keys),
    );
    expect(win).toContain("F11");
    expect(win).toContain("Ctrl+Shift+]");
    expect(win.join(" ")).not.toContain("⌘");
  });

  it("routes ⌘W and the menu's close-tab through overlays, feature claims, the bottom dock, then the window", () => {
    const conn = makeMockConnection(localMac, { sessions: [sessionFixture("sess-w")] });
    engine.state.setState({ computers: [localMac], localComputer: localMac, connection: conn, locked: false });
    routerStore.getState().openSession(DESKTOP_LOCAL, "sess-w");
    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderSessionWorkspace={() => <div>session</div>}
        renderBottomTerminal={() => <div data-testid="dock">dock</div>}
      />,
    );
    const cmdW = { key: "w", code: "KeyW", metaKey: true };

    act(() => {
      routerStore.getState().setCommandCenterOpen(true);
      routerStore.getState().toggleBottomDock(true);
    });
    pressKey(cmdW);
    expect(routerStore.getState().commandCenterOpen).toBe(false);
    expect(routerStore.getState().bottomDockOpen).toBe(true);

    const claim = vi.fn((event: Event) => event.preventDefault());
    window.addEventListener(CLOSE_TAB_EVENT, claim);
    pressKey(cmdW);
    window.removeEventListener(CLOSE_TAB_EVENT, claim);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(routerStore.getState().bottomDockOpen).toBe(true);

    act(() => {
      dispatchDesktopCommand({ command: "close-tab" });
    });
    expect(routerStore.getState().bottomDockOpen).toBe(false);

    bridgeMock.posted.length = 0;
    pressKey(cmdW);
    expect(bridgeMock.posted).toContainEqual({ action: "closeWindow" });
  });

  it("walks the sidebar's visible order with ⌘1…9 and ⇧⌘[ / ⇧⌘], and leaves ⌘[ to text fields", () => {
    const first = sessionFixture("sess-first", { updatedAt: 9_000 });
    const second = sessionFixture("sess-second", { updatedAt: 8_000 });
    const conn = makeMockConnection(localMac, { sessions: [first, second] });
    engine.state.setState({ computers: [localMac], localComputer: localMac, connection: conn, locked: false });
    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderSessionWorkspace={({ sessionId }) => <textarea data-testid="composer" defaultValue={sessionId} />}
      />,
    );

    pressKey({ key: "1", code: "Digit1", metaKey: true });
    expect(routerStore.getState().activeRoute).toMatchObject({ sessionId: "sess-first" });
    pressKey({ key: "]", code: "BracketRight", metaKey: true, shiftKey: true });
    expect(routerStore.getState().activeRoute).toMatchObject({ sessionId: "sess-second" });
    pressKey({ key: "[", code: "BracketLeft", metaKey: true, shiftKey: true });
    expect(routerStore.getState().activeRoute).toMatchObject({ sessionId: "sess-first" });

    const composer = host.querySelector('[data-testid="composer"]') as HTMLTextAreaElement;
    pressKey({ key: "[", code: "BracketLeft", metaKey: true }, composer);
    expect(routerStore.getState().activeRoute).toMatchObject({ sessionId: "sess-first" });
    pressKey({ key: "[", code: "BracketLeft", metaKey: true });
    expect(routerStore.getState().activeRoute).toMatchObject({ sessionId: "sess-second" });
  });

  it("leaves the shell's Ctrl keys to a focused terminal on Windows, keeping only the terminal toggle", () => {
    const conn = makeMockConnection(localMac, { sessions: [sessionFixture("sess-term")] });
    engine.state.setState({ computers: [localMac], localComputer: localMac, connection: conn, locked: false });
    routerStore.getState().openSession(DESKTOP_LOCAL, "sess-term");
    mount(
      <DesktopAppShell
        platformOverride="windows"
        renderSessionWorkspace={() => (
          <div className="xterm">
            <textarea data-testid="shell-input" />
          </div>
        )}
      />,
    );
    const shellInput = host.querySelector('[data-testid="shell-input"]') as HTMLTextAreaElement;

    // ^K kills to end of line and ^W deletes a word in readline: neither is the app's there.
    pressKey({ key: "k", code: "KeyK", ctrlKey: true }, shellInput);
    expect(routerStore.getState().commandCenterOpen).toBe(false);
    bridgeMock.posted.length = 0;
    pressKey({ key: "w", code: "KeyW", ctrlKey: true }, shellInput);
    expect(bridgeMock.posted).not.toContainEqual({ action: "closeWindow" });

    // The way out of the terminal still works, and the same keys work everywhere else.
    pressKey({ key: "j", code: "KeyJ", ctrlKey: true }, shellInput);
    expect(routerStore.getState().bottomDockOpen).toBe(true);
    pressKey({ key: "k", code: "KeyK", ctrlKey: true });
    expect(routerStore.getState().commandCenterOpen).toBe(true);
  });

  it("falls back home when a restored route names a session that no longer exists, and shows failed actions", () => {
    const conn = makeMockConnection(localMac, { sessions: [sessionFixture("sess-alive")] });
    engine.state.setState({ computers: [localMac], localComputer: localMac, connection: conn, locked: false });
    routerStore.setState({
      activeRoute: { kind: "session", computerKey: DESKTOP_LOCAL, sessionId: "sess-deleted" },
      history: [{ kind: "session", computerKey: DESKTOP_LOCAL, sessionId: "sess-deleted" }],
      historyIndex: 0,
      restoredRoute: true,
    });
    mount(<DesktopAppShell platformOverride="macos" renderSessionWorkspace={() => <div>session</div>} />);
    expect(routerStore.getState().activeRoute).toEqual({ kind: "home" });

    act(() => {
      engine.report("访问密码不正确");
    });
    expect(
      toastStore.getState().toasts.some((toast) => toast.message.includes("访问密码不正确")),
    ).toBe(true);
    act(() => {
      toastStore.getState().dismiss("shell-engine-error");
    });
    expect(engine.state.getState().error).toBeUndefined();
  });

  it("collapses and expands Windows projects reliably across active sessions, path-case updates, peek drawer, keyboard arrows, and ProjectsOverview", () => {
    resetDesktopStorageForTests({});
    const winPc: Computer = {
      key: DESKTOP_LOCAL,
      gateway: "local",
      machine: {
        id: "machine-win-local",
        name: "PC - 3450u",
        online: true,
        platform: "win32",
        signKey: "win-sign",
        boxKey: "win-box",
        via: "paired",
      },
    };
    const s1 = sessionFixture("win-s1", {
      cwd: "c:\\users\\dev\\glance",
      title: "小屏最新代码刷写",
      updatedAt: 9_000,
    });
    const s2 = sessionFixture("win-s2", {
      cwd: "C:/Users/Dev/glance/firmware",
      title: "窗口无法拖动",
      updatedAt: 8_000,
    });
    const conn = makeMockConnection(winPc, { sessions: [s1, s2] });
    engine.state.setState({
      computers: [winPc],
      localComputer: winPc,
      connection: conn,
      locked: false,
    });
    routerStore.getState().openSession(DESKTOP_LOCAL, "win-s1");

    mount(
      <DesktopAppShell
        platformOverride="windows"
        renderSessionWorkspace={({ sessionId }) => <div data-testid="win-session">{sessionId}</div>}
      />,
    );

    const projectBlock = () => host.querySelector(".desktop-sidebar .tree-project") as HTMLElement;
    const projectToggle = () =>
      host.querySelector(".desktop-sidebar .tree-project__toggle") as HTMLButtonElement;

    expect(projectBlock().dataset.open).toBe("true");
    expect(projectToggle().getAttribute("aria-expanded")).toBe("true");

    // 1. Collapsing the project containing the currently open session stays collapsed instead of snapping back open.
    act(() => {
      projectToggle().click();
    });
    expect(projectBlock().dataset.open).toBe("false");
    expect(projectToggle().getAttribute("aria-expanded")).toBe("false");
    expect(
      projectBlock().querySelector(".ls-collapse-grid__inner")?.hasAttribute("inert"),
    ).toBe(true);

    // 2. Arriving projects.list with different Windows drive case & trailing backslash keeps the collapsed state.
    act(() => {
      conn.store.setState({
        projects: [
          {
            cwd: "C:\\Users\\Dev\\glance\\",
            name: "glance",
            createdAt: 1_000,
            lastActiveAt: 9_000,
            sessionCount: 2,
          },
        ],
      });
    });
    expect(projectBlock().dataset.open).toBe("false");

    // 3. Keyboard ArrowRight expands and ArrowLeft collapses on .tree-project__toggle.
    projectToggle().focus();
    act(() => {
      projectToggle().dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
    });
    expect(projectBlock().dataset.open).toBe("true");

    act(() => {
      projectToggle().dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
      );
    });
    expect(projectBlock().dataset.open).toBe("false");

    // 4. Navigating to a different session inside the collapsed project automatically expands it.
    act(() => {
      routerStore.getState().openSession(DESKTOP_LOCAL, "win-s2");
    });
    expect(projectBlock().dataset.open).toBe("true");

    // 5. ProjectsOverview keeps expanded state across Windows path spelling updates and toggles when clicking row metadata.
    act(() => {
      routerStore.getState().navigate({ kind: "projects" });
    });
    const entityGroup = () => host.querySelector(".shell-page .ls-entity-group") as HTMLElement;
    const entityMeta = () => host.querySelector(".shell-page .ls-entity-row__meta") as HTMLElement;
    expect(entityGroup().dataset.open).toBe("false");

    act(() => {
      entityMeta().click();
    });
    expect(entityGroup().dataset.open).toBe("true");
    // Exact root session ("c:\users\dev\glance" vs "C:\Users\Dev\glance") shows no bogus subdir chip, while firmware does.
    const subdirs = Array.from(
      host.querySelectorAll(".shell-page .ls-entity-subrow__subdir"),
    ).map((el) => el.textContent);
    expect(subdirs).toEqual(["firmware"]);

    act(() => {
      conn.store.setState({
        projects: [
          {
            cwd: "c:/users/dev/glance",
            name: "glance",
            createdAt: 1_000,
            lastActiveAt: 9_500,
            sessionCount: 2,
          },
        ],
      });
    });
    expect(entityGroup().dataset.open).toBe("true");
  });

  it("shows connecting capsule on cold start, local recovery CTAs even when activeComputer is undefined, and isolates workspace shortcuts behind open modal dialogs", () => {
    engine.state.setState({
      computers: [],
      localComputer: undefined,
      connection: undefined,
      locked: false,
    });
    routerStore.getState().navigate({ kind: "home" });
    managementStore.setState({
      starting: true,
      busy: true,
      snapshot: undefined,
      problem: undefined,
    });

    mount(<DesktopAppShell platformOverride="macos" />);

    // 1. Cold-start capsule shows "正在连接" with a neutral spinner (NEVER orange waiting or running dot).
    const capsule = host.querySelector(".local-host-capsule__status") as HTMLElement;
    expect(capsule.textContent).toContain("正在连接");
    expect(capsule.textContent).not.toContain("无法连接");
    expect(capsule.querySelector('[data-icon="spinner"]')).not.toBeNull();
    expect(capsule.querySelector('.ls-status-dot[data-tone="waiting"]')).toBeNull();
    expect(capsule.querySelector('.ls-status-dot[data-tone="running"]')).toBeNull();

    // 2. When local Host is stopped with no activeComputer yet, Home hub renders immediate Start Service CTA.
    act(() => {
      managementStore.setState({
        starting: false,
        busy: false,
        snapshot: { status: "stopped" },
        problem: undefined,
      });
    });
    expect(host.querySelector(".desktop-main")?.textContent).toContain("本机服务已停止");
    expect(host.querySelector(".desktop-main")?.textContent).toContain("启动服务");
    expect(host.querySelector(".desktop-sidebar .sidebar-empty-hint")?.textContent).toContain("本机服务已停止");

    // 3. When local Host is unreachable, Home hub renders Restart Service CTA instead of spinning forever.
    act(() => {
      managementStore.setState({
        starting: false,
        busy: false,
        snapshot: { status: "unreachable" },
        problem: undefined,
      });
    });
    expect(host.querySelector(".desktop-main")?.textContent).toContain("本机服务无响应");
    expect(host.querySelector(".desktop-main")?.textContent).toContain("重启服务");

    // 4. Open <dialog open> blocks workspace shortcuts like Mod+B and bare `?`.
    const openDialog = document.createElement("dialog");
    openDialog.setAttribute("open", "");
    document.body.appendChild(openDialog);
    try {
      const hiddenBefore = routerStore.getState().sidebarHidden;
      const sheetBefore = routerStore.getState().shortcutSheetOpen;
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB", metaKey: true, bubbles: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }));
      });
      expect(routerStore.getState().sidebarHidden).toBe(hiddenBefore);
      expect(routerStore.getState().shortcutSheetOpen).toBe(sheetBefore);
    } finally {
      openDialog.remove();
    }
  });

  it("renders focused Claude-style NewSessionWorkspace without a 21-card wall, unified connecting spinners, cross-computer waiting summary, and single-cursor ⌘K project quick actions", async () => {
    // 1. NewSessionWorkspace with 3 usable + 14 unavailable agents: shows 3 horizontal pills, hides 14 disabled cards behind disclosure menu
    const makeAgent = (id: string, label: string, installed: boolean) => ({
      id,
      label,
      tier: "acp" as const,
      installed,
      capabilities: { models: true, modes: true },
    });
    const mixedAgents = [
      makeAgent("claude", "Claude Code", true),
      makeAgent("codex", "Codex", true),
      makeAgent("antigravity", "Antigravity", true),
      ...Array.from({ length: 14 }, (_, idx) =>
        makeAgent(`acp-uninstalled-${idx}`, `Agent ${idx + 1}`, false),
      ),
    ];
    const startConn = makeMockConnection(localMac, {
      status: "online",
      sessions: [],
    });
    startConn.store.setState({
      machine: {
        machineId: "machine-start-1",
        hostname: "Studio",
        platform: "darwin",
        hostVersion: "2.5.0",
        protocol: 5,
        home: "/Users/dev",
        agents: mixedAgents,
      },
      projects: [
        {
          cwd: "/Users/dev/claude-remote",
          name: "claude-remote",
          lastActiveAt: Date.now(),
          sessionCount: 2,
        },
      ],
    } as never);
    (startConn.store.getState() as unknown as Record<string, unknown>).agentModels = vi
      .fn()
      .mockResolvedValue({ current: "gpt-5.4", models: [{ value: "gpt-5.4", name: "GPT-5.4" }], config: [] });

    engine.state.setState({
      computers: [localMac],
      localComputer: localMac,
      connection: startConn,
      locked: false,
    });

    await act(async () => {
      mount(
        <NewSessionWorkspace
          computerKey={DESKTOP_LOCAL}
          initialCwd="/Users/dev/claude-remote"
        />,
      );
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(host.querySelector(".ls-new-session.ls-start")).not.toBeNull();
    expect(host.querySelector(".ls-agent-grid")).toBeNull();
    expect(host.querySelectorAll(".ls-start-agent-pill")).toHaveLength(3);
    expect(host.querySelectorAll('button[role="radio"]:disabled')).toHaveLength(0);
    const moreBtn = host.querySelector(".ls-start-more-agents") as HTMLButtonElement;
    expect(moreBtn?.textContent).toContain("14");
    const startBtn = host.querySelector<HTMLButtonElement>('button[aria-label="开始会话"]')!;
    expect(startBtn).not.toBeNull();
    expect(startBtn.disabled).toBe(false);

    // 2. When >5 usable agents exist, collapses cleanly into a single dropdown trigger
    const manyUsableAgents = [
      ...Array.from({ length: 7 }, (_, idx) => makeAgent(`agent-${idx}`, `Usable ${idx + 1}`, true)),
      ...Array.from({ length: 14 }, (_, idx) => makeAgent(`off-${idx}`, `Off ${idx + 1}`, false)),
    ];
    act(() => {
      startConn.store.setState({
        machine: {
          ...startConn.store.getState().machine!,
          agents: manyUsableAgents,
        },
      } as never);
    });
    expect(host.querySelectorAll(".ls-start-agent-pill")).toHaveLength(0);
    expect(host.querySelector(".ls-start-agent-trigger")).not.toBeNull();

    // 3. Connecting remote computer shows spinner in WorkspaceTopBar + ComputerSwitcher (never waiting orange dot),
    //    and CommandCenter exposes "在项目中新建会话" + unified single active row on mousemove.
    const connectingRemoteConn = makeMockConnection(remoteMac, {
      status: "connecting",
      sessions: [
        sessionFixture("wait-remote-1", {
          cwd: "/Users/remote/app-one",
          title: "Approve remote migration",
          state: "waiting",
          pendingPermissions: 1,
        }),
      ],
    });
    const localWaitingConn = makeMockConnection(localMac, {
      status: "online",
      sessions: [
        sessionFixture("wait-local-1", {
          cwd: "/Users/dev/claude-remote",
          title: "Approve local deploy",
          state: "waiting",
          pendingPermissions: 1,
        }),
      ],
    });
    vi.spyOn(engine, "retainComputer").mockImplementation((comp) => ({
      connection: comp.key === DESKTOP_LOCAL ? localWaitingConn : connectingRemoteConn,
      release: () => {},
    }));
    engine.state.setState({
      computers: [localMac, remoteMac],
      localComputer: localMac,
      connection: connectingRemoteConn,
      locked: false,
    });
    setProjectScope("all");
    routerStore.setState({ activeRoute: { kind: "home" }, commandCenterOpen: true });

    await act(async () => {
      mount(<DesktopAppShell platformOverride="macos" />);
      await Promise.resolve();
    });

    // Connecting indicators use spinner, never waiting orange dot
    const switcher = host.querySelector(".computer-switcher-trigger") as HTMLElement;
    expect(switcher.dataset.connState).toBe("connecting");
    expect(switcher.querySelector('[data-icon="spinner"]')).not.toBeNull();
    expect(switcher.querySelector('.ls-status-dot[data-tone="waiting"]')).toBeNull();

    const topbarChip = host.querySelector(".workspace-computer-chip") as HTMLElement;
    expect(topbarChip.dataset.connState).toBe("connecting");
    expect(topbarChip.querySelector('[data-icon="spinner"]')).not.toBeNull();

    // Cross-computer waiting summary in Sidebar when >= 2 computers have waiting sessions
    const waitingSummary = host.querySelector(".sidebar-waiting-summary");
    expect(waitingSummary?.textContent).toContain("2 台电脑有 2 个会话等你处理");

    // CommandCenter: "在项目中新建会话" group + unified mousemove active cursor
    const groupLabels = Array.from(
      document.querySelectorAll(".command-center__group-label"),
    ).map((el) => el.textContent?.trim());
    expect(groupLabels).toContain("在项目中新建会话");

    const cmdItems = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".command-center__item"),
    );
    expect(cmdItems.length).toBeGreaterThan(2);
    act(() => {
      cmdItems[2]!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    });
    expect(
      document.querySelectorAll('.command-center__item[data-active="true"]'),
    ).toHaveLength(1);
    expect(cmdItems[2]!.dataset.active).toBe("true");

    // shell.css stays clean of legacy rim-lights and control/card box-shadows
    const shellCss = readFileSync(
      resolve(testDir, "..", "src", "styles", "shell.css"),
      "utf8",
    );
    expect(shellCss).not.toContain("--ls-rim-light");
    expect(shellCss).not.toContain("--ls-shadow-control");
    expect(shellCss).not.toContain("--ls-shadow-card");
  });

  it("enforces shell/chrome CSS polish (zero weight jump, anchor pill, shell-notice offset, scroll-state, hover:none) and wires new desktop commands & shortcuts", () => {
    const shellCss = readFileSync(resolve(testDir, "..", "src", "styles", "shell.css"), "utf8");
    const chromeCss = readFileSync(resolve(testDir, "..", "src", "styles", "chrome.css"), "utf8");

    expect(shellCss).toMatch(/\.sidebar-scope-switch__btn\[aria-pressed="true"\][^}]*font-weight:\s*500;/s);
    expect(shellCss).toMatch(/\.desktop-surface-tab\[data-active="true"\][^}]*font-weight:\s*500;/s);
    expect(shellCss).toContain("anchor-scope: --ls-scope-active");
    expect(shellCss).toContain("inset-block-start: calc(var(--chrome-h) + 10px);");
    expect(shellCss).toContain("scroll-state(scrollable: block-start)");
    expect(shellCss).toContain("@media (hover: none)");
    expect(chromeCss).toContain("@starting-style");

    const s1 = sessionFixture("sess-cmd-1", { title: "Cmd One" });
    const s2 = sessionFixture("sess-cmd-2", { title: "Cmd Two" });
    const conn = makeMockConnection(localMac, { sessions: [s1, s2] });
    engine.state.setState({
      computers: [localMac],
      localComputer: localMac,
      connection: conn,
      locked: false,
    });
    routerStore.setState({
      activeRoute: { kind: "home" },
      history: [{ kind: "home" }],
      historyIndex: 0,
      canGoBack: false,
      canGoForward: false,
    });

    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderSessionWorkspace={({ sessionId }) => <div data-testid="sess-body">{sessionId}</div>}
        renderInspector={() => <div data-testid="insp-body">Inspector</div>}
      />,
    );

    // 1. Desktop commands: open-session, go-back, go-forward, reopen-closed-tab, command-center, toggle-inspector, toggle-bottom-terminal, shortcuts-help
    act(() => {
      dispatchDesktopCommand({ command: "open-session", computerKey: DESKTOP_LOCAL, sessionId: "sess-cmd-1" });
    });
    expect(routerStore.getState().activeRoute).toEqual({
      kind: "session",
      computerKey: DESKTOP_LOCAL,
      sessionId: "sess-cmd-1",
    });

    act(() => {
      dispatchDesktopCommand({ command: "go-back" });
    });
    expect(routerStore.getState().activeRoute).toEqual({ kind: "home" });

    act(() => {
      dispatchDesktopCommand({ command: "go-forward" });
    });
    expect(routerStore.getState().activeRoute).toEqual({
      kind: "session",
      computerKey: DESKTOP_LOCAL,
      sessionId: "sess-cmd-1",
    });

    const reopenSpy = vi.fn((event: Event) => event.preventDefault());
    const goToLineSpy = vi.fn();
    const quoteSpy = vi.fn();
    const focusSpy = vi.fn();
    window.addEventListener(REOPEN_TAB_EVENT, reopenSpy);
    window.addEventListener(GO_TO_LINE_EVENT, goToLineSpy);
    window.addEventListener(QUOTE_SELECTION_EVENT, quoteSpy);
    window.addEventListener(FOCUS_COMPOSER_EVENT, focusSpy);

    try {
      act(() => {
        dispatchDesktopCommand({ command: "reopen-closed-tab" });
      });
      expect(reopenSpy).toHaveBeenCalledTimes(1);

      pressKey({ key: "t", code: "KeyT", metaKey: true, shiftKey: true });
      expect(reopenSpy).toHaveBeenCalledTimes(2);

      pressKey({ key: "g", code: "KeyG", metaKey: true });
      expect(goToLineSpy).toHaveBeenCalledTimes(1);

      // ⌘L tries quoteSelection first; unclaimed falls through to focusComposer
      pressKey({ key: "l", code: "KeyL", metaKey: true });
      expect(quoteSpy).toHaveBeenCalledTimes(1);
      expect(focusSpy).toHaveBeenCalledTimes(1);

      // When quoteSelection claims the event, focusComposer is not double-fired
      const claimQuote = (event: Event) => event.preventDefault();
      window.addEventListener(QUOTE_SELECTION_EVENT, claimQuote);
      pressKey({ key: "l", code: "KeyL", metaKey: true });
      window.removeEventListener(QUOTE_SELECTION_EVENT, claimQuote);
      expect(quoteSpy).toHaveBeenCalledTimes(2);
      expect(focusSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(REOPEN_TAB_EVENT, reopenSpy);
      window.removeEventListener(GO_TO_LINE_EVENT, goToLineSpy);
      window.removeEventListener(QUOTE_SELECTION_EVENT, quoteSpy);
      window.removeEventListener(FOCUS_COMPOSER_EVENT, focusSpy);
    }

    // 2. Closing Inspector within the same session keeps it warm (inert + content-visibility: hidden),
    //    and leaving the session route tears it down immediately.
    act(() => {
      dispatchDesktopCommand({ command: "toggle-inspector" });
    });
    expect(routerStore.getState().inspectorOpen).toBe(true);
    expect(host.querySelector('[data-testid="insp-body"]')).not.toBeNull();

    act(() => {
      dispatchDesktopCommand({ command: "toggle-inspector" });
    });
    expect(routerStore.getState().inspectorOpen).toBe(false);
    expect(host.querySelector(".desktop-inspector")?.hasAttribute("inert")).toBe(true);
    expect(host.querySelector('[data-testid="insp-body"]')).not.toBeNull();

    act(() => {
      routerStore.getState().navigate({ kind: "home" });
    });
    expect(host.querySelector('[data-testid="insp-body"]')).toBeNull();
  });

  it("upgrades CommandCenter with <mark class='ls-cmd-match'> highlighting, frecency ranking, and > / @ / # mode prefixes", async () => {
    localStorage.clear();
    resetInspectorTabsForTests();
    const alpha = sessionFixture("sess-alpha", {
      cwd: "/Users/dev/my-app",
      title: "Fix telemetry stream",
      updatedAt: 50_000,
    });
    const beta = sessionFixture("sess-beta", {
      cwd: "/Users/dev/my-app",
      title: "Refactor router history",
      updatedAt: 40_000,
    });
    const conn = makeMockConnection(localMac, { sessions: [alpha, beta] });
    (conn.link.call as ReturnType<typeof vi.fn>).mockImplementation(
      (method: string, params?: Record<string, unknown>) => {
        if (method === "fs.projectFiles") {
          expect(params?.cwd).toBe("/Users/dev/my-app");
          return Promise.resolve({
            files: [
              { path: "/Users/dev/my-app/src/App.tsx", relativePath: "src/App.tsx", isDir: false },
              { path: "/Users/dev/my-app/src/utils.ts", relativePath: "src/utils.ts", isDir: false },
            ],
            truncated: false,
          });
        }
        return Promise.resolve({});
      },
    );

    engine.state.setState({
      computers: [localMac],
      localComputer: localMac,
      connection: conn,
      locked: false,
    });
    routerStore.getState().openSession(DESKTOP_LOCAL, "sess-alpha");
    // Boost `sess-beta` via frecency so it rises above `sess-alpha` when listing sessions
    recordCommandUsage(`session-${DESKTOP_LOCAL}-sess-beta`);
    recordCommandUsage(`session-${DESKTOP_LOCAL}-sess-beta`);
    routerStore.getState().setCommandCenterOpen(true);

    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderSessionWorkspace={({ sessionId }) => <div>{sessionId}</div>}
      />,
    );

    const input = document.querySelector<HTMLInputElement>(".command-center__input")!;
    expect(input).not.toBeNull();

    // 1. `#` filters sessions only, respects frecency order, and highlights matches with <mark class="ls-cmd-match">
    act(() => {
      setNativeInputValue(input, "#");
    });
    const sessionTitles = Array.from(
      document.querySelectorAll(".command-center__item-title"),
    ).map((el) => el.textContent);
    expect(sessionTitles).toEqual(["Refactor router history", "Fix telemetry stream"]);

    act(() => {
      setNativeInputValue(input, "#router");
    });
    const marks = Array.from(document.querySelectorAll("mark.ls-cmd-match")).map(
      (el) => el.textContent,
    );
    expect(marks.some((m) => m?.toLowerCase() === "router")).toBe(true);

    // 2. `>` filters commands only (no sessions)
    act(() => {
      setNativeInputValue(input, ">");
    });
    const cmdTitles = Array.from(
      document.querySelectorAll(".command-center__item-title"),
    ).map((el) => el.textContent);
    expect(cmdTitles).not.toContain("Fix telemetry stream");
    expect(cmdTitles.some((title) => title?.includes("新建会话"))).toBe(true);

    // 3. `@` queries `fs.projectFiles` and opens selected file in Inspector
    await act(async () => {
      setNativeInputValue(input, "@App");
      await new Promise((r) => setTimeout(r, 90));
    });
    const fileButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".command-center__item"),
    );
    expect(fileButtons.some((btn) => btn.textContent?.includes("App.tsx"))).toBe(true);
    act(() => {
      fileButtons[0]!.click();
    });
    expect(routerStore.getState().inspectorOpen).toBe(true);
    const scopeTabs = inspectorTabsStore.getState().byScope[`${DESKTOP_LOCAL}::sess-alpha`];
    expect(scopeTabs?.tabs.some((tab) => tab.path === "/Users/dev/my-app/src/App.tsx")).toBe(true);

    localStorage.clear();
  });

  it("supports topbar history buttons, project menu with toast, inline session rename with IME guard, sidebar pin/draft/undo-archive toast, and Skeleton loaders", async () => {
    resetDesktopStorageForTests({});
    setDesktopLocalePreference("zh");
    clearToasts();
    composerDrafts.getState().resetCache();
    composerQuotes.getState().resetCache();

    const s1 = sessionFixture("sess-a", {
      cwd: "/Users/dev/linkshell",
      title: "First Session",
      updatedAt: 20_000,
    });
    const s2 = sessionFixture("sess-b", {
      cwd: "/Users/dev/linkshell",
      title: "Second Session",
      updatedAt: 50_000,
    });
    const conn = makeMockConnection(localMac, { sessions: [s1, s2] });
    const renameSpy = conn.store.getState().rename as ReturnType<typeof vi.fn>;
    const archiveSpy = conn.store.getState().archive as ReturnType<typeof vi.fn>;
    engine.state.setState({
      computers: [localMac],
      localComputer: localMac,
      connection: conn,
      locked: false,
    });

    // Seed an unsent draft on `sess-a` and pin `sess-a` so it sorts above newer `sess-b`
    composerDrafts.getState().update(draftKeyFor(DESKTOP_LOCAL, "sess-a"), "WIP prompt");
    togglePinnedSession(DESKTOP_LOCAL, "sess-a");

    routerStore.setState({
      activeRoute: { kind: "home" },
      history: [{ kind: "home" }],
      historyIndex: 0,
      canGoBack: false,
      canGoForward: false,
    });
    routerStore.getState().openSession(DESKTOP_LOCAL, "sess-a");

    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderSessionWorkspace={({ sessionId }) => <div>{sessionId}</div>}
      />,
    );

    // 1. Topbar Back/Forward history navigation works cleanly
    const getBackBtn = () =>
      host.querySelector<HTMLButtonElement>(
        '.workspace-topbar__history button[aria-label="后退"]',
      )!;
    const getFwdBtn = () =>
      host.querySelector<HTMLButtonElement>(
        '.workspace-topbar__history button[aria-label="前进"]',
      )!;
    expect(getBackBtn().disabled).toBe(false);
    expect(getFwdBtn().disabled).toBe(true);

    act(() => {
      getBackBtn().click();
    });
    expect(routerStore.getState().activeRoute).toEqual({ kind: "home" });
    expect(getFwdBtn().disabled).toBe(false);

    act(() => {
      getFwdBtn().click();
    });
    expect(routerStore.getState().activeRoute).toEqual({
      kind: "session",
      computerKey: DESKTOP_LOCAL,
      sessionId: "sess-a",
    });

    // 2. Sidebar dedicated Pinned section at top + pin icon in project tree + unsaved draft indicator
    const pinnedSection = host.querySelector<HTMLElement>(
      '.desktop-sidebar section[data-section="pinned"]',
    )!;
    expect(pinnedSection).not.toBeNull();
    expect(pinnedSection.textContent).toContain("已置顶 (1)");
    const pinnedRows = Array.from(pinnedSection.querySelectorAll<HTMLElement>(".tree-session"));
    expect(pinnedRows.map((row) => row.dataset.sessionId)).toEqual(["sess-a"]);
    expect(pinnedRows[0]!.dataset.pinned).toBe("true");
    expect(pinnedRows[0]!.querySelector('[data-draft-indicator="true"]')).not.toBeNull();

    // Project list below stays ordered by recency and marks the pinned row with `.tree-session__pin`
    const projectRows = Array.from(
      host.querySelectorAll<HTMLElement>('.desktop-sidebar section[data-sort-mode="project"] .tree-session'),
    );
    expect(projectRows.map((row) => row.dataset.sessionId)).toEqual(["sess-b", "sess-a"]);
    expect(projectRows[1]!.dataset.pinned).toBe("true");
    expect(projectRows[1]!.querySelector(".tree-session__pin")).not.toBeNull();
    expect(projectRows[1]!.querySelector('[data-draft-indicator="true"]')).not.toBeNull();
    expect(projectRows[0]!.querySelector('[data-draft-indicator="true"]')).toBeNull();

    // 3. Inline session rename via double-click in WorkspaceTopBar with IME guard
    const topbarTitle = host.querySelector<HTMLElement>(".workspace-title-primary--session")!;
    act(() => {
      topbarTitle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    const topbarInput = host.querySelector<HTMLInputElement>(".workspace-title-rename-input")!;
    expect(topbarInput).not.toBeNull();
    act(() => {
      setNativeInputValue(topbarInput, "Renamed Topbar Session");
      const imeEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      Object.defineProperty(imeEnter, "keyCode", { value: 229 });
      topbarInput.dispatchEvent(imeEnter);
    });
    // IME Enter must NOT commit
    expect(renameSpy).not.toHaveBeenCalled();

    await act(async () => {
      topbarInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(renameSpy).toHaveBeenCalledWith("sess-a", "Renamed Topbar Session");

    // 4. Archive session via browser ContextMenu fires 5s Undo Toast and Undo calls archive(id, false)
    const rowA = host.querySelector<HTMLButtonElement>('.tree-session[data-session-id="sess-a"]')!;
    act(() => {
      rowA.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const archiveMenuItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.trim() === "归档",
    );
    expect(archiveMenuItem).toBeDefined();
    await act(async () => {
      archiveMenuItem!.click();
      await Promise.resolve();
    });
    expect(archiveSpy).toHaveBeenCalledWith("sess-a", true);
    const undoToast = toastStore.getState().toasts.find((item) => item.id === `archive:${DESKTOP_LOCAL}:sess-a`);
    expect(undoToast).toBeDefined();
    expect(undoToast?.durationMs).toBe(5_000);
    expect(undoToast?.action?.label).toBe("撤销");

    await act(async () => {
      undoToast?.action?.onAction();
      await Promise.resolve();
    });
    expect(archiveSpy).toHaveBeenCalledWith("sess-a", false);

    // 5. Skeleton loading in Sidebar when loading
    act(() => {
      conn.store.setState({ sessions: {}, sessionsLoaded: false, status: "connecting" });
    });
    expect(host.querySelector(".sidebar-skeleton-list .ls-skeleton")).not.toBeNull();

    clearToasts();
    composerDrafts.getState().resetCache();
    resetDesktopStorageForTests({});
  });

  it("renders Fleet home-directory Disk readout (graceful 未提供 on legacy hosts) and expandable 2-line SVG sparkline history", async () => {
    const legacyHost: Computer = {
      ...remoteMac,
      key: "relay:legacy-mac",
      machine: { ...remoteMac.machine, id: "m-legacy", name: "Legacy Host" },
    };
    const now = Date.now();
    const localConn = makeMockConnection(localMac);
    (localConn.link.call as ReturnType<typeof vi.fn>).mockImplementation((method: string) => {
      if (method === "machine.metrics") {
        return Promise.resolve({
          sampledAt: now,
          sampleIntervalMs: 5_000,
          cpu: { usage: 34, cores: 10, model: "Apple M3 Pro" },
          memory: { usedBytes: 10 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
          disk: {
            path: "/Users/dev",
            sampledAt: now,
            totalBytes: 500 * 1024 ** 3,
            usedBytes: 250 * 1024 ** 3,
            availableBytes: 250 * 1024 ** 3,
          },
          history: [
            {
              sampledAt: now - 10_000,
              sampleIntervalMs: 5_000,
              cpu: { usage: 20, cores: 10, model: "Apple M3 Pro" },
              memory: { usedBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
            },
            {
              sampledAt: now - 5_000,
              sampleIntervalMs: 5_000,
              cpu: { usage: 28, cores: 10, model: "Apple M3 Pro" },
              memory: { usedBytes: 9 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
            },
          ],
        });
      }
      return Promise.resolve({});
    });

    const legacyConn = makeMockConnection(legacyHost);
    (legacyConn.link.call as ReturnType<typeof vi.fn>).mockImplementation((method: string) => {
      if (method === "machine.metrics") {
        return Promise.resolve({
          sampledAt: now,
          sampleIntervalMs: 5_000,
          cpu: { usage: 12, cores: 4, model: "Intel" },
          memory: { usedBytes: 4 * 1024 ** 3, totalBytes: 8 * 1024 ** 3 },
          // Deliberately omit `disk` to simulate an older host
        });
      }
      return Promise.resolve({});
    });

    vi.spyOn(engine, "retainComputer").mockImplementation((comp) => ({
      connection: comp.key === DESKTOP_LOCAL ? localConn : legacyConn,
      release: () => {},
    }));

    engine.state.setState({
      computers: [localMac, legacyHost],
      localComputer: localMac,
      connection: localConn,
      locked: false,
    });
    routerStore.getState().navigate({ kind: "computers" });
    mount(<DesktopAppShell platformOverride="macos" />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const localGroup = host.querySelector<HTMLElement>(
      `.ls-entity-group[data-computer-key="${DESKTOP_LOCAL}"]`,
    )!;
    const legacyGroup = host.querySelector<HTMLElement>(
      `.ls-entity-group[data-computer-key="${legacyHost.key}"]`,
    )!;

    // 1. Disk readout shows 50% on local host and localized "未提供" (never "0%") on legacy host
    expect(localGroup.textContent).toContain("磁盘 50%");
    expect(legacyGroup.textContent).toContain("磁盘 未提供");
    expect(legacyGroup.textContent).not.toContain("磁盘 0%");

    // 2. Clicking resource details toggle expands 2-line SVG sparkline chart + memory & disk breakdown
    const toggleBtn = localGroup.querySelector<HTMLButtonElement>(
      'button[aria-label="资源详情"]',
    )!;
    expect(toggleBtn).not.toBeNull();
    act(() => {
      toggleBtn.click();
    });

    const svg = localGroup.querySelector<SVGSVGElement>(".fleet-resource-chart__svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("viewBox")).toBe("0 0 480 56");
    expect(svg?.getAttribute("preserveAspectRatio")).toBe("xMinYMid meet");
    expect(svg?.querySelector('path[data-series="cpu"]')?.getAttribute("stroke")).toBe(
      "var(--ls-accent)",
    );
    expect(svg?.querySelector('path[data-series="memory"]')?.getAttribute("stroke")).toBe(
      "var(--ls-fg-3)",
    );
    expect(localGroup.querySelector(".fleet-resource-breakdown")?.textContent).toContain(
      "250 GB",
    );

    // 3. SplitResizer collapse-armed dimming lives in @layer utilities so it beats @layer components
    const primitivesCss = readFileSync(
      resolve(__dirname, "../src/styles/primitives.css"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    const utilitiesIdx = primitivesCss.indexOf("@layer utilities");
    const collapseDimIdx = primitivesCss.indexOf(
      ':not(.ls-split-resizer)[data-collapse-armed="true"] {\n    opacity: 0.52;',
    );
    expect(utilitiesIdx).toBeGreaterThan(-1);
    expect(collapseDimIdx).toBeGreaterThan(utilitiesIdx);
  });

  it("mounts <ToastHost /> and syncs dynamic window title & representedPath in <App />", async () => {
    resetBaseWindowTitleForTests();
    clearToasts();
    const prevDesktop = window.linkshellDesktop;
    const desktopPosted: Record<string, unknown>[] = [];
    window.linkshellDesktop = {
      shell: "electron",
      platform: "darwin",
      postMessage: (msg: Record<string, unknown>) => {
        desktopPosted.push(msg);
      },
    };
    vi.spyOn(engine, "start").mockResolvedValue(undefined);
    const s = sessionFixture("sess-title", {
      cwd: "/Users/dev/linkshell",
      title: "Polish desktop chrome",
    });
    const conn = makeMockConnection(localMac, { sessions: [s] });
    engine.state.setState({
      computers: [localMac],
      localComputer: localMac,
      connection: conn,
      locked: false,
    });
    routerStore.getState().openSession(DESKTOP_LOCAL, "sess-title");

    try {
      act(() => {
        root.render(<App />);
      });

      expect(host.querySelector(".ls-toast-host")).not.toBeNull();
      expect(getBaseWindowTitle()).toBe("Polish desktop chrome — linkshell · LinkShell");
      expect(desktopPosted).toContainEqual({
        action: "setWindowMeta",
        title: "Polish desktop chrome — linkshell · LinkShell",
        representedPath: "/Users/dev/linkshell",
      });

      act(() => {
        routerStore.getState().navigate({ kind: "computers" });
      });
      expect(getBaseWindowTitle()).toBe("电脑与连接 · LinkShell");
      expect(desktopPosted).toContainEqual({
        action: "setWindowMeta",
        title: "电脑与连接 · LinkShell",
        representedPath: null,
      });
    } finally {
      window.linkshellDesktop = prevDesktop;
    }
  });

  it("renders Codex-style hover Pin & Archive buttons and pins sessions into a dedicated top Pinned section across project and recent modes without triggering navigation", async () => {
    resetDesktopStorageForTests({});
    setDesktopLocalePreference("zh");
    setSidebarSortMode("project");
    clearToasts();

    const sOld = sessionFixture("sess-old", {
      cwd: "/Users/dev/older-proj",
      title: "Older Session",
      updatedAt: 20_000,
    });
    const sNew = sessionFixture("sess-new", {
      cwd: "/Users/dev/newer-proj",
      title: "Newer Session",
      updatedAt: 50_000,
    });
    const sRunning = sessionFixture("sess-run", {
      cwd: "/Users/dev/newer-proj",
      title: "Running Session",
      state: "running",
      updatedAt: 60_000,
    });
    const conn = makeMockConnection(localMac, { sessions: [sOld, sNew, sRunning] });
    const archiveSpy = conn.store.getState().archive as ReturnType<typeof vi.fn>;
    engine.state.setState({
      computers: [localMac],
      localComputer: localMac,
      connection: conn,
      locked: false,
    });
    routerStore.setState({
      activeRoute: { kind: "home" },
      history: [{ kind: "home" }],
      historyIndex: 0,
      canGoBack: false,
      canGoForward: false,
    });

    mount(
      <DesktopAppShell
        platformOverride="macos"
        renderSessionWorkspace={({ sessionId }) => <div>{sessionId}</div>}
      />,
    );

    const projectRowFor = (id: string) =>
      host
        .querySelector<HTMLButtonElement>(
          `.desktop-sidebar section[data-sort-mode] .tree-session[data-session-id="${id}"]`,
        )
        ?.closest<HTMLElement>(".tree-session-row") ?? null;

    // 1. Both buttons live as siblings of `.tree-session` (never nested `<button>` inside `<button>`)
    const oldRow = projectRowFor("sess-old")!;
    expect(oldRow).not.toBeNull();
    expect(oldRow.dataset.hasActions).toBe("true");
    expect(oldRow.dataset.singleLine).toBe("true");
    const oldMainBtn = oldRow.querySelector<HTMLButtonElement>(".tree-session")!;
    expect(oldMainBtn.querySelector(".tree-session__actions")).toBeNull();
    const oldPinBtn = oldRow.querySelector<HTMLButtonElement>('.tree-session__action[data-action="pin"]')!;
    const oldArchiveBtn = oldRow.querySelector<HTMLButtonElement>(
      '.tree-session__action[data-action="archive"]',
    )!;
    expect(oldPinBtn.getAttribute("aria-label")).toBe("置顶会话");
    expect(oldPinBtn.getAttribute("aria-pressed")).toBe("false");
    expect(oldArchiveBtn.getAttribute("aria-label")).toBe("归档");
    expect(oldArchiveBtn.disabled).toBe(false);
    expect(host.querySelector('.desktop-sidebar section[data-section="pinned"]')).toBeNull();

    // 2. Clicking Pin creates the dedicated top Pinned section ABOVE Active & Projects WITHOUT navigating
    //    and WITHOUT scrambling the project folder order below
    act(() => {
      oldPinBtn.click();
    });
    expect(routerStore.getState().activeRoute).toEqual({ kind: "home" });
    const sidebarSections = Array.from(
      host.querySelectorAll<HTMLElement>(".desktop-sidebar .sidebar-section"),
    );
    expect(sidebarSections[0]!.dataset.section).toBe("pinned");
    expect(sidebarSections[1]!.dataset.section).toBe("active");
    expect(sidebarSections[0]!.textContent).toContain("已置顶 (1)");
    expect(sidebarSections[0]!.textContent).toContain("older-proj");

    const pinnedListRows = Array.from(
      sidebarSections[0]!.querySelectorAll<HTMLElement>(".tree-session"),
    );
    expect(pinnedListRows.map((row) => row.dataset.sessionId)).toEqual(["sess-old"]);
    // Project folders below stay in chronological order (newer-proj stays above older-proj)
    const projectNames = Array.from(
      host.querySelectorAll<HTMLElement>(".desktop-sidebar .tree-project__name"),
    ).map((el) => el.textContent);
    expect(projectNames).toEqual(["newer-proj", "older-proj"]);

    const pinnedRowInTop = sidebarSections[0]!.querySelector<HTMLElement>(".tree-session-row")!;
    const pinnedBtnNow = pinnedRowInTop.querySelector<HTMLButtonElement>(
      '.tree-session__action[data-action="pin"]',
    )!;
    expect(pinnedBtnNow.dataset.pinned).toBe("true");
    expect(pinnedBtnNow.getAttribute("aria-pressed")).toBe("true");
    expect(pinnedBtnNow.getAttribute("aria-label")).toBe("取消置顶");

    // 3. Pinning a 2nd session places it #1 in Pinned (pin order), and Recent mode lifts pinned sessions out of Recent with zero duplication
    act(() => {
      projectRowFor("sess-new")!
        .querySelector<HTMLButtonElement>('.tree-session__action[data-action="pin"]')!
        .click();
    });
    const pinnedIdsTwo = Array.from(
      host.querySelectorAll<HTMLElement>(
        '.desktop-sidebar section[data-section="pinned"] .tree-session',
      ),
    ).map((row) => row.dataset.sessionId);
    expect(pinnedIdsTwo).toEqual(["sess-new", "sess-old"]);

    act(() => {
      setSidebarSortMode("recent");
    });
    const recentIds = Array.from(
      host.querySelectorAll<HTMLElement>(".desktop-sidebar .sidebar-recent-list .tree-session"),
    ).map((row) => row.dataset.sessionId);
    expect(recentIds).toEqual(["sess-run"]);

    // 4. Unpinning both sessions hides the Pinned section and restores them to Recent
    act(() => {
      host
        .querySelector<HTMLButtonElement>(
          '.desktop-sidebar section[data-section="pinned"] [data-action="pin"]',
        )!
        .click();
    });
    act(() => {
      host
        .querySelector<HTMLButtonElement>(
          '.desktop-sidebar section[data-section="pinned"] [data-action="pin"]',
        )!
        .click();
    });
    expect(host.querySelector('.desktop-sidebar section[data-section="pinned"]')).toBeNull();
    const recentRestoredIds = Array.from(
      host.querySelectorAll<HTMLElement>(".desktop-sidebar .sidebar-recent-list .tree-session"),
    ).map((row) => row.dataset.sessionId);
    expect(recentRestoredIds).toEqual(["sess-run", "sess-new", "sess-old"]);

    act(() => {
      setSidebarSortMode("project");
    });

    // 5. Clicking Archive invokes archive(id, true) with Undo toast WITHOUT navigating
    const newArchiveBtn = projectRowFor("sess-new")!.querySelector<HTMLButtonElement>(
      '.tree-session__action[data-action="archive"]',
    )!;
    await act(async () => {
      newArchiveBtn.click();
      await Promise.resolve();
    });
    expect(routerStore.getState().activeRoute).toEqual({ kind: "home" });
    expect(archiveSpy).toHaveBeenCalledWith("sess-new", true);
    const undoToast = toastStore
      .getState()
      .toasts.find((item) => item.id === `archive:${DESKTOP_LOCAL}:sess-new`);
    expect(undoToast).toBeDefined();
    expect(undoToast?.action?.label).toBe("撤销");
    await act(async () => {
      undoToast?.action?.onAction();
      await Promise.resolve();
    });
    expect(archiveSpy).toHaveBeenCalledWith("sess-new", false);

    // 6. Inline rename hides row hover actions
    const titleEl = projectRowFor("sess-old")!.querySelector<HTMLElement>(".tree-session__title")!;
    act(() => {
      titleEl.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    const editingRow = host
      .querySelector<HTMLElement>('.tree-session--editing[data-session-id="sess-old"]')
      ?.closest<HTMLElement>(".tree-session-row");
    expect(editingRow?.dataset.hasActions).toBeUndefined();
    expect(editingRow?.querySelector(".tree-session__actions")).toBeNull();
    const renameInput = editingRow!.querySelector<HTMLInputElement>(".tree-session__rename-input")!;
    act(() => {
      renameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // 7. Offline connection keeps Pin enabled and disables Archive
    act(() => {
      conn.store.setState({ status: "stopped" });
    });
    expect(
      projectRowFor("sess-old")!.querySelector<HTMLButtonElement>('.tree-session__action[data-action="pin"]')!
        .disabled,
    ).toBe(false);
    expect(
      projectRowFor("sess-old")!.querySelector<HTMLButtonElement>(
        '.tree-session__action[data-action="archive"]',
      )!.disabled,
    ).toBe(true);

    // 8. CSS swap contract: hovering hides timestamp/pin badge and reserves space for inline actions
    const shellCss = readFileSync(resolve(testDir, "..", "src", "styles", "shell.css"), "utf8");
    expect(shellCss).toContain('.tree-session-row[data-has-actions="true"]:hover .tree-session__meta');
    expect(shellCss).toContain('.tree-session-row[data-has-actions="true"]:hover > .tree-session__actions');
    expect(shellCss).toContain('.tree-session-row[data-has-actions="true"]:hover .tree-session__top');

    clearToasts();
    resetDesktopStorageForTests({});
  });
});
