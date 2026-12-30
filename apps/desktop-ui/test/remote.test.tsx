import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createStore } from "zustand/vanilla";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientState, ClientStore, HostLink, HostStreams } from "@linkshell/client-core";
import {
  DESKTOP_FULLSCREEN_EVENT,
  DESKTOP_NATIVE_SCREEN_EVENT,
  DESKTOP_REPLY_EVENT,
  DESKTOP_WINDOW_EVENT,
} from "../src/bridge/desktop-bridge";
import { getOpenOverlayRects, hasOpenOverlay } from "../src/bridge/top-layer-registry";
import type { Computer, Connection, SessionSubscriptions } from "../src/core/connections";
import { engine } from "../src/core/engine";
import { fusionStore, type FusionComputerState } from "../src/core/fusion-store";
import { setDesktopLocalePreference } from "../src/core/i18n";
import { routerStore } from "../src/core/router-store";
import { screenPreferencesStore } from "../src/core/screen-client";
import { DESKTOP_LOCAL } from "../src/core/storage";
import * as transport from "../src/core/transport";
import {
  FusionQuickTrigger,
  FusionStatusBadge,
  FusionWorkspace,
  RemoteScreenWorkspace,
} from "../src/features/remote";
import { RemoteModeSwitch } from "../src/features/remote/FusionControls";
import { clearToasts, DialogProvider, toastStore } from "../src/primitives";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

interface PostedBridgeMessage {
  action?: string;
  id?: string;
  method?: string;
  params?: Record<string, unknown>;
  type?: string;
  rect?: { x: number; y: number; width: number; height: number };
  [key: string]: unknown;
}

function makeMockComputer(
  key: string,
  platform: "darwin" | "win32" | "linux",
  name: string,
  online = true,
): Computer {
  return {
    key,
    gateway: key === DESKTOP_LOCAL ? DESKTOP_LOCAL : "wss://gateway.itool.tech",
    machine: {
      id: `machine-${name.toLowerCase().replace(/\s+/g, "-")}`,
      name,
      platform,
      online,
      via: "account",
    },
  };
}

function makeMockConnection(
  computer: Computer,
  rpcHandler?: (method: string, params: unknown) => Promise<unknown>,
): Connection {
  const store = createStore<ClientState>(() => ({
    status: computer.machine.online ? "online" : "offline",
    machine: {
      id: computer.machine.id,
      hostname: computer.machine.name,
      platform: computer.machine.platform ?? "darwin",
      arch: "arm64",
      homedir: "/Users/dev",
      protocolVersion: 3,
    },
    agents: [],
    sessions: {},
    timelines: {},
    connect: () => {},
    disconnect: () => {},
    openSession: () => {},
    closeSession: () => {},
  })) as unknown as ClientStore;

  const link = {
    status: computer.machine.online ? "online" : "offline",
    call: vi.fn(async (method: string, params: unknown) => {
      if (rpcHandler) return rpcHandler(method, params);
      if (method === "screen.access") {
        return { supported: true, recording: true, control: true };
      }
      if (method === "screen.start") {
        // Keep unresolved unless test drives full WebSocket handshake.
        return new Promise(() => {});
      }
      return {};
    }),
    reconnectNow: vi.fn(),
  } as unknown as HostLink;

  const streams = {
    start: vi.fn(),
    stop: vi.fn(),
    connect: vi.fn(),
  } as unknown as HostStreams;

  const sessions = {
    acquire: () => () => {},
    evict: () => {},
    close: () => {},
  } as unknown as SessionSubscriptions;

  return {
    computer,
    link,
    streams,
    store,
    sessions,
  };
}

function seedFusionComputer(
  computerKey: string,
  patch: Partial<FusionComputerState>,
): void {
  fusionStore.setState((prev) => ({
    byComputer: {
      ...prev.byComputer,
      [computerKey]: {
        phase: "idle",
        hubRunning: false,
        connected: false,
        hostLabel: "",
        hostSlug: "",
        appsDir: "",
        activeBundles: [],
        windowCounts: {},
        apps: [],
        icons: {},
        busyBundles: {},
        ...(prev.byComputer[computerKey] ?? {}),
        ...patch,
      },
    },
  }));
}

describe("Slice 2B-4: Fusion Launchpad & Unified Remote Screen", () => {
  let container: HTMLDivElement;
  let root: Root;
  let postedMessages: PostedBridgeMessage[];

  function installPreloadBridge(
    platform: "darwin" | "win32",
    invokeResponder?: (
      method: string,
      params: Record<string, unknown>,
    ) => unknown,
  ) {
    postedMessages = [];
    window.linkshellDesktop = {
      shell: "electron",
      platform,
      visible: () => true,
      postMessage: (msg: Record<string, unknown>) => {
        postedMessages.push(msg as PostedBridgeMessage);
        if (msg.action === "invoke" && typeof msg.id === "string") {
          const method = String(msg.method ?? "");
          const params = (msg.params as Record<string, unknown>) ?? {};
          const result = invokeResponder
            ? invokeResponder(method, params)
            : method === "fusionState"
              ? {
                  running: false,
                  connected: false,
                  apps: [],
                  activeBundles: [],
                  windowCounts: {},
                }
              : {};
          queueMicrotask(() => {
            window.dispatchEvent(
              new CustomEvent(DESKTOP_REPLY_EVENT, {
                detail: { id: msg.id, result },
              }),
            );
          });
        }
      },
    };
  }

  beforeEach(() => {
    setDesktopLocalePreference("zh");
    fusionStore.setState({ byComputer: {} });
    routerStore.setState({
      activeRoute: { kind: "home" },
      history: [{ kind: "home" }],
      historyIndex: 0,
      canGoBack: false,
      canGoForward: false,
    });
    screenPreferencesStore.setState({
      width: "auto",
      maxFps: "120",
      codec: "auto",
      pacing: "immediate",
      control: true,
      mode: "view",
      byComputer: {},
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    delete window.linkshellDesktop;
    engine.state.setState({
      computers: [],
      localComputer: undefined,
      connection: undefined,
    });
    expect(hasOpenOverlay()).toBe(false);
    vi.restoreAllMocks();
  });

  it("enforces @layer components, zero !important, overflow: clip, :focus-within parity, and collapsed-sidebar traffic-light clearance in remote.css", () => {
    const css = readFileSync(
      resolve(__dirname, "../src/styles/remote.css"),
      "utf8",
    );
    expect(css.trimStart().startsWith("@layer components")).toBe(true);
    expect(css).not.toContain("!important");
    expect(css).not.toContain("overflow: hidden");
    expect(css).toContain(".ls-fusion-app-card:hover .ls-fusion-app-card__quick");
    expect(css).toContain(
      ".ls-fusion-app-card:focus-within .ls-fusion-app-card__quick",
    );
    expect(css).toContain("padding-inline-start: var(--titlebar-left-inset, 84px)");
    expect(css).toContain("--ls-win-caption-w");
    expect(css).toContain(".ls-screen-stage-viewport");
    // Closed `[popover]` must never receive unconditional author `display: flex` (Chromium 152 UA override bug)
    const rootPopoverRule = css.match(/\.ls-remote-popover-panel\s*\{([^}]*)\}/);
    expect(rootPopoverRule).not.toBeNull();
    expect(rootPopoverRule?.[1]).not.toContain("display:");
    expect(css).toContain(
      '.ls-remote-popover-panel:is(:popover-open, [data-state="open"])',
    );
  });

  it("renders standalone single-bar .chrome-bar header on RemoteScreenWorkspace (no RemoteModeSwitch) and zero .chrome-bar inside FusionWorkspace", async () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#header-audit",
      "darwin",
      "MacBook Pro",
    );
    const mockConn = makeMockConnection(remoteMac);
    engine.state.setState({
      computers: [remoteMac],
      connection: mockConn,
    });
    installPreloadBridge("darwin");

    await act(async () => {
      root.render(
        <DialogProvider>
          <FusionWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
    });
    expect(container.querySelector(".chrome-bar")).toBeNull();
    expect(container.querySelector(".desktop-main-header")).toBeNull();
    expect(container.querySelector(".ls-remote-subbar")).not.toBeNull();

    await act(async () => {
      routerStore.setState({ sidebarHidden: true });
      root.render(
        <DialogProvider>
          <RemoteScreenWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
    });
    expect(container.querySelectorAll(".chrome-bar")).toHaveLength(1);
    expect(container.querySelector(".desktop-main-header")).toBeNull();
    expect(container.querySelector(".ls-remote-mode-switch")).toBeNull();
    const subbar = container.querySelector(".ls-remote-subbar");
    expect(subbar?.getAttribute("data-standalone-chrome")).toBe("true");
    expect(subbar?.getAttribute("data-sidebar-hidden")).toBe("true");
    expect(subbar?.textContent).toContain("远程屏幕");
    expect(subbar?.textContent).toContain("MacBook Pro");
    expect(
      subbar?.querySelector('button[aria-label="后退"]'),
    ).not.toBeNull();
    expect(
      subbar?.querySelector('button[aria-label="前进"]'),
    ).not.toBeNull();
    expect(
      subbar?.querySelector('[data-icon="sidebar-toggle"]'),
    ).not.toBeNull();
    act(() => {
      routerStore.setState({ sidebarHidden: false });
    });
  });

  it("renders FusionStatusBadge only when starting or connected, displaying transport, RTT and window count", () => {
    const macKey = "wss://gateway.itool.tech#mac-studio";
    installPreloadBridge("darwin");

    act(() => {
      root.render(<FusionStatusBadge computerKey={macKey} />);
    });
    expect(container.textContent).toBe("");

    act(() => {
      seedFusionComputer(macKey, {
        phase: "connected",
        hubRunning: true,
        connected: true,
        mode: "direct",
        rttMs: 4.2,
        activeBundles: ["com.apple.dt.Xcode"],
        windowCounts: { "com.apple.dt.Xcode": 3 },
      });
    });

    const badge = container.querySelector<HTMLButtonElement>(
      ".ls-fusion-status-badge",
    );
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain("融合中");
    expect(badge?.textContent).toContain("直连");
    expect(badge?.textContent).toContain("4ms");
    expect(badge?.textContent).toContain("3");

    act(() => {
      badge?.click();
    });
    expect(routerStore.getState().activeRoute).toEqual({
      kind: "fusion",
      computerKey: macKey,
    });
  });

  it("handles FusionQuickTrigger capability boundaries across Local, Windows client, Linux remote, and Mac→Mac", () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#mac-pro",
      "darwin",
      "Studio Mac",
    );
    const remoteWin = makeMockComputer(
      "wss://gateway.itool.tech#win-workstation",
      "win32",
      "Windows RTX",
    );
    const localMac = makeMockComputer(DESKTOP_LOCAL, "darwin", "This Mac");

    engine.state.setState({
      computers: [localMac, remoteMac, remoteWin],
      localComputer: localMac,
    });

    // 1. Hidden on desktop:local
    installPreloadBridge("darwin");
    act(() => {
      root.render(<FusionQuickTrigger computerKey={DESKTOP_LOCAL} compact />);
    });
    expect(container.querySelector("button")).toBeNull();

    // 2. Windows client -> Windows remote, and -> Mac remote: both fuse (docs/v2/fusion.md §8)
    installPreloadBridge("win32");
    act(() => {
      root.render(<FusionQuickTrigger computerKey={remoteWin.key} compact />);
    });
    expect(container.querySelector("button")?.disabled).toBe(false);
    act(() => {
      root.render(<FusionQuickTrigger computerKey={remoteMac.key} />);
    });
    expect(container.querySelector("button")?.disabled).toBe(false);

    // 3. RemoteModeSwitch on Windows client -> Mac remote offers the Fusion tab
    act(() => {
      root.render(
        <RemoteModeSwitch computerKey={remoteMac.key} activeMode="screen" />,
      );
    });
    expect(container.querySelector<HTMLButtonElement>('button[data-mode="fusion"]')?.disabled).toBe(false);

    // 3b. Mac client -> Windows remote
    installPreloadBridge("darwin");
    act(() => {
      root.render(<FusionQuickTrigger computerKey={remoteWin.key} />);
    });
    expect(container.querySelector("button")?.disabled).toBe(false);

    // 3c. Disabled with an explanation for a Linux remote
    const remoteLinux = makeMockComputer("wss://gateway.itool.tech#linux-box", "linux", "Linux Box");
    engine.state.setState({ computers: [localMac, remoteMac, remoteWin, remoteLinux], localComputer: localMac });
    act(() => {
      root.render(<FusionQuickTrigger computerKey={remoteLinux.key} />);
    });
    expect(container.querySelector("button")?.disabled).toBe(true);
    expect(container.querySelector('[popover="hint"]')?.textContent).toContain("Windows");

    // 4. Enabled on Mac client -> Mac remote
    act(() => {
      root.render(<FusionQuickTrigger computerKey={remoteMac.key} />);
    });
    const macBtn = container.querySelector("button");
    expect(macBtn?.disabled).toBe(false);
    act(() => {
      macBtn?.click();
    });
    expect(routerStore.getState().activeRoute).toEqual({
      kind: "fusion",
      computerKey: remoteMac.key,
    });
  });

  it("renders FusionWorkspace Launchpad catalog, category tabs, search filter, active fused windows, and launch/quit actions", async () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#mac-mini",
      "darwin",
      "Mac mini M4",
    );
    const mockConn = makeMockConnection(remoteMac);
    engine.state.setState({
      computers: [remoteMac],
      connection: mockConn,
    });

    const invokedMethods: Array<{
      method: string;
      params: Record<string, unknown>;
    }> = [];

    installPreloadBridge("darwin", (method, params) => {
      invokedMethods.push({ method, params });
      if (method === "fusionState") {
        return {
          running: true,
          connected: true,
          hostLabel: "Mac mini M4",
          hostSlug: "mac-mini-m4",
          appsDir: "/Users/dev/Applications/LinkShell (Mac mini M4)",
          activeBundles: ["com.apple.dt.Xcode"],
          windowCounts: { "com.apple.dt.Xcode": 2 },
          apps: [
            {
              name: "Xcode",
              bundle: "com.apple.dt.Xcode",
              category: "开发工具",
              rawCategory: "public.app-category.developer-tools",
            },
            {
              name: "Figma",
              bundle: "com.figma.Desktop",
              category: "创意",
              rawCategory: "public.app-category.graphics-design",
            },
          ],
        };
      }
      if (method === "fusionIcons") {
        return {
          icons: {
            "com.apple.dt.Xcode": {
              src: "data:image/png;base64,iVBORw0KGgo=",
              badged: true,
            },
          },
        };
      }
      return { ok: true };
    });

    seedFusionComputer(remoteMac.key, {
      phase: "connected",
      mode: "direct",
      rttMs: 5,
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <FusionWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Active fused windows strip shows Xcode with 2 windows
    const activeSection = container.querySelector(".ls-fusion-active-section");
    expect(activeSection).not.toBeNull();
    expect(activeSection?.textContent).toContain("Xcode");
    expect(activeSection?.textContent).toContain("2 个窗口");

    // Catalog grid shows both Xcode and Figma
    expect(container.querySelectorAll(".ls-fusion-app-card").length).toBe(2);

    // Clicking Figma card launches com.figma.Desktop via bridge invoke("fusionLaunchApp")
    const figmaLaunchBtn = container.querySelector<HTMLButtonElement>(
      '[data-bundle="com.figma.Desktop"] .ls-fusion-app-card__launch',
    );
    expect(figmaLaunchBtn).not.toBeNull();
    await act(async () => {
      figmaLaunchBtn?.click();
      await Promise.resolve();
    });
    expect(
      invokedMethods.some(
        (call) =>
          call.method === "fusionLaunchApp" &&
          call.params.bundle === "com.figma.Desktop",
      ),
    ).toBe(true);

    // Clicking Quit in Active Fused Windows strip invokes "fusionQuitApp" for com.apple.dt.Xcode
    const activeButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        ".ls-fusion-active-card__actions button",
      ),
    );
    const quitBtn = activeButtons.find(
      (btn) => btn.getAttribute("aria-label") === "退出应用 Xcode",
    );
    expect(quitBtn).toBeDefined();
    await act(async () => {
      quitBtn?.click();
      await Promise.resolve();
    });
    expect(
      invokedMethods.some(
        (call) =>
          call.method === "fusionQuitApp" &&
          call.params.bundle === "com.apple.dt.Xcode",
      ),
    ).toBe(true);

    // Search filtering narrows catalog cleanly
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    expect(searchInput).not.toBeNull();
    await act(async () => {
      const nativeValueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      nativeValueSetter?.call(searchInput, "Figma");
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelectorAll(".ls-fusion-app-card").length).toBe(1);
    expect(
      container.querySelector('[data-bundle="com.figma.Desktop"]'),
    ).not.toBeNull();
  });

  it("renders self-explanatory capability EmptyState for an unsupported remote and step-by-step permission remediation on macOS", async () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#studio-perm",
      "darwin",
      "Remote Studio",
    );
    const remoteLinux = makeMockComputer("wss://gateway.itool.tech#linux-perm", "linux", "Linux Box");
    const mockConn = makeMockConnection(remoteMac);
    engine.state.setState({
      computers: [remoteMac, remoteLinux],
      connection: mockConn,
    });

    // 1. A Linux remote -> clear capability explanation + 1-click switch to Full Desktop
    installPreloadBridge("win32");
    await act(async () => {
      root.render(
        <DialogProvider>
          <FusionWorkspace computerKey={remoteLinux.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
    });
    expect(container.textContent).toContain("当前环境暂不支持融合模式");
    const switchBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".ls-empty-state__actions button"),
    )[0];
    expect(switchBtn?.textContent).toContain("切换至完整桌面");
    act(() => {
      switchBtn?.click();
    });
    expect(routerStore.getState().activeRoute).toEqual({
      kind: "screen",
      computerKey: remoteLinux.key,
    });

    // 2. macOS client with Screen Recording permission error -> step-by-step remediation banner
    installPreloadBridge("darwin");
    await act(async () => {
      seedFusionComputer(remoteMac.key, {
        phase: "error",
        error: "需要屏幕录制权限才能启动融合窗口捕获",
      });
      root.render(
        <DialogProvider>
          <FusionWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const remediation = container.querySelector(".ls-remote-remediation");
    expect(remediation).not.toBeNull();
    expect(remediation?.textContent).toContain("需要远端 Mac 授权屏幕录制");
    expect(remediation?.textContent).toContain("系统设置 → 隐私与安全性 → 屏幕录制");
  });

  // Replaces the old "auto-starts on mount" case, which asserted the behaviour B16 removes:
  // merely viewing the page hid the remote Dock and added virtual displays on the remote Mac.
  it("never starts Fusion just because the page is open; one primary start button does", async () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#headless-autostart",
      "darwin",
      "Remote M3 Max",
    );
    const mockConn = makeMockConnection(remoteMac, async (method) => {
      if (method === "fusion.start") {
        return { port: 51900, token: "tok-headless", hosts: ["192.168.1.90"], proto: 2, platform: "macos" };
      }
      return {};
    });
    engine.state.setState({
      computers: [remoteMac],
      connection: mockConn,
    });

    const invoked: string[] = [];
    installPreloadBridge("darwin", (method) => {
      invoked.push(method);
      if (method === "fusionStart") {
        return { mode: "direct", host: "192.168.1.90", port: 9300 };
      }
      if (method === "fusionState") {
        return {
          hubRunning: false,
          connected: false,
          apps: [],
          activeBundles: [],
          windowCounts: {},
        };
      }
      return {};
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <FusionWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockConn.link.call).not.toHaveBeenCalledWith("fusion.start", {});
    expect(invoked).not.toContain("fusionStart");
    const offState = container.querySelector(".ls-fusion-catalog .ls-empty-state");
    expect(offState?.textContent).toContain("融合模式未开启");
    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]');
    expect(searchInput?.placeholder).toBe("搜索应用名称");

    const startButton = Array.from(offState?.querySelectorAll<HTMLButtonElement>("button") ?? []).find((button) =>
      button.textContent?.includes("开启融合模式"),
    );
    expect(startButton).toBeDefined();
    await act(async () => {
      startButton?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockConn.link.call).toHaveBeenCalledWith("fusion.start", {});
    expect(invoked).toContain("fusionStart");
  });

  it("renders each hub alert with its own remedy, and the remote lock alert offers Full Desktop", async () => {
    const remoteMac = makeMockComputer("wss://gateway.itool.tech#alerts", "darwin", "Alert Mac");
    const mockConn = makeMockConnection(remoteMac);
    engine.state.setState({ computers: [remoteMac], connection: mockConn });
    installPreloadBridge("darwin", (method) =>
      method === "fusionState"
        ? {
            hubRunning: true,
            connected: true,
            hostSlug: "25b8b967c6e4",
            apps: [{ name: "Xcode", bundle: "com.apple.dt.Xcode" }],
            activeBundles: [],
            windowCounts: {},
            alerts: [
              { kind: "accessibility", message: "远程电脑尚未允许控制" },
              { kind: "locked", message: "远端 Mac 处于锁屏状态" },
              { kind: "launch", subject: "com.apple.dt.Xcode", message: "远端应用启动失败：not found" },
              { kind: "something-new", message: "未知问题" },
            ],
          }
        : {},
    );
    seedFusionComputer(remoteMac.key, { phase: "connected", connected: true, hubRunning: true });
    await act(async () => {
      root.render(
        <DialogProvider>
          <FusionWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".ls-fusion-alert"));
    expect(rows.map((row) => row.dataset.kind)).toEqual(["accessibility", "locked", "launch", "generic"]);
    expect(rows[0]?.textContent).toContain("辅助功能");
    expect(rows[2]?.textContent).toContain("Xcode");
    expect(rows[2]?.textContent).toContain("not found");
    const lockButton = rows[1]?.querySelector<HTMLButtonElement>("button");
    expect(lockButton?.textContent).toContain("切换至完整桌面");
    act(() => {
      lockButton?.click();
    });
    expect(routerStore.getState().activeRoute).toEqual({ kind: "screen", computerKey: remoteMac.key });
  });

  it("exposes Codec selector on macOS RemoteScreenWorkspace, keeps Native Metal stage rect live with cutout holes when Popover opens, and sends in-band pacing without restarting", async () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#studio-display",
      "darwin",
      "Mac Studio",
    );
    const mockConn = makeMockConnection(remoteMac);
    engine.state.setState({
      computers: [remoteMac],
      connection: mockConn,
    });
    routerStore.getState().openScreen(remoteMac.key);
    installPreloadBridge("darwin");

    // Mock non-zero bounding rects on the native Metal stage viewport and open Popover panels.
    const origGetBcr = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList?.contains("ls-screen-stage-viewport")) {
          return {
            x: 40,
            y: 46,
            left: 40,
            top: 46,
            right: 1240,
            bottom: 726,
            width: 1200,
            height: 680,
            toJSON: () => ({}),
          } as DOMRect;
        }
        if (
          this.classList?.contains("ls-remote-popover-panel") &&
          this.getAttribute("data-state") === "open"
        ) {
          return {
            x: 910,
            y: 48,
            left: 910,
            top: 48,
            right: 1210,
            bottom: 348,
            width: 300,
            height: 300,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return origGetBcr.call(this);
      },
    );

    await act(async () => {
      root.render(
        <DialogProvider>
          <RemoteScreenWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
    });

    const startMessagesBefore = postedMessages.filter(
      (m) => m.action === "screen" && m.type === "start",
    );
    expect(startMessagesBefore).toHaveLength(1);
    const startMsg = startMessagesBefore[0];
    expect(startMsg?.rect).toEqual({
      x: 40,
      y: 46,
      width: 1200,
      height: 680,
    });

    // Click Quality & Codec button -> opens Popover -> Metal rect stays 1200x680 with cutout holes & overlayOpen: true!
    const qualityTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="画面与编码设置"]',
    );
    expect(qualityTrigger).not.toBeNull();

    await act(async () => {
      qualityTrigger?.click();
      await Promise.resolve();
    });

    const metalViewport = container.querySelector('[data-stage-engine="metal"]');
    expect(metalViewport?.getAttribute("data-overlay-yielded")).toBe("true");
    expect(getOpenOverlayRects()).toEqual([
      expect.objectContaining({
        x: 910,
        y: 48,
        width: 300,
        height: 300,
      }),
    ]);

    const layoutMessages = postedMessages.filter(
      (m) => m.action === "screen" && m.type === "layout",
    );
    const openPopoverLayout = layoutMessages.at(-1);
    expect(openPopoverLayout?.rect).toEqual({
      x: 40,
      y: 46,
      width: 1200,
      height: 680,
    });
    expect(openPopoverLayout?.overlayOpen).toBe(true);
    expect(openPopoverLayout?.holes).toEqual([
      expect.objectContaining({
        x: 910,
        y: 48,
        width: 300,
        height: 300,
      }),
    ]);

    // Changing pacing choice sends in-band `pacing` command WITHOUT restarting `screen` session!
    const selects = Array.from(container.querySelectorAll("select"));
    const pacingSelect = selects.find((sel) =>
      Array.from(sel.options).some((opt) => opt.value === "smooth"),
    );
    expect(pacingSelect).toBeDefined();
    await act(async () => {
      if (pacingSelect) {
        pacingSelect.value = "smooth";
        pacingSelect.dispatchEvent(new Event("change", { bubbles: true }));
      }
      await Promise.resolve();
    });
    expect(
      postedMessages.some(
        (m) => m.action === "screen" && m.type === "pacing" && m.smooth === true,
      ),
    ).toBe(true);
    expect(
      postedMessages.filter((m) => m.action === "screen" && m.type === "start"),
    ).toHaveLength(1);

    // Verify Codec selector (Auto HEVC / H.264) is rendered and interactive on macOS!
    const codecSelect = selects.find((sel) =>
      Array.from(sel.options).some((opt) => opt.value === "h264"),
    );
    expect(codecSelect).toBeDefined();

    await act(async () => {
      if (codecSelect) {
        codecSelect.value = "h264";
        codecSelect.dispatchEvent(new Event("change", { bubbles: true }));
      }
      await Promise.resolve();
    });
    expect(screenPreferencesStore.getState().codec).toBe("h264");

    // Closing the Quality Popover clears overlayOpen and restores empty holes!
    await act(async () => {
      qualityTrigger?.click();
      await Promise.resolve();
    });

    expect(metalViewport?.getAttribute("data-overlay-yielded")).toBeNull();
    const afterCloseLayouts = postedMessages.filter(
      (m) => m.action === "screen" && m.type === "layout",
    );
    expect(afterCloseLayouts.at(-1)?.rect).toEqual({
      x: 40,
      y: 46,
      width: 1200,
      height: 680,
    });
    expect(afterCloseLayouts.at(-1)?.overlayOpen).toBe(false);
    expect(afterCloseLayouts.at(-1)?.holes).toEqual([]);
  });

  it("cuts out a measured customizable <select> picker extending below the quality popover and collapses Metal if unmeasurable", async () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#mac-select-cutout",
      "darwin",
      "Studio Mac",
    );
    const mockConn = makeMockConnection(remoteMac);
    engine.state.setState({
      computers: [remoteMac],
      connection: mockConn,
    });
    routerStore.getState().openScreen(remoteMac.key);
    installPreloadBridge("darwin");

    let pacingOpen = false;
    let measurablePicker = true;

    const origGetBcr = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList?.contains("ls-screen-stage-viewport")) {
          return {
            x: 40,
            y: 46,
            left: 40,
            top: 46,
            right: 1240,
            bottom: 726,
            width: 1200,
            height: 680,
            toJSON: () => ({}),
          } as DOMRect;
        }
        if (
          this.classList?.contains("ls-remote-popover-panel") &&
          this.getAttribute("data-state") === "open"
        ) {
          return {
            x: 910,
            y: 48,
            left: 910,
            top: 48,
            right: 1210,
            bottom: 420,
            width: 300,
            height: 372,
            toJSON: () => ({}),
          } as DOMRect;
        }
        if (this.tagName === "SELECT" && this.classList.contains("ls-select")) {
          return {
            x: 923,
            y: 379,
            left: 923,
            top: 379,
            right: 1197,
            bottom: 407,
            width: 274,
            height: 28,
            toJSON: () => ({}),
          } as DOMRect;
        }
        if (this.tagName === "OPTION" && pacingOpen && measurablePicker) {
          return {
            x: 928,
            y: 418,
            left: 928,
            top: 418,
            right: 1192,
            bottom: 448,
            width: 264,
            height: 30,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return origGetBcr.call(this);
      },
    );

    const origGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (el: Element, pseudo?: string | null) => {
        if (pseudo === "::picker(select)" && el.tagName === "SELECT" && pacingOpen && measurablePicker) {
          return {
            display: "block",
            boxSizing: "border-box",
            width: "274px",
            height: "74px",
            paddingTop: "4px",
            paddingBottom: "4px",
            paddingLeft: "4px",
            paddingRight: "4px",
            borderTopWidth: "1px",
            borderBottomWidth: "1px",
            borderLeftWidth: "1px",
            borderRightWidth: "1px",
            marginTop: "6px",
            marginBottom: "6px",
            borderTopLeftRadius: "10px",
          } as unknown as CSSStyleDeclaration;
        }
        return origGetComputedStyle(el, pseudo ?? undefined);
      },
    );

    await act(async () => {
      root.render(
        <DialogProvider>
          <RemoteScreenWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
    });

    const qualityTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="画面与编码设置"]',
    );
    await act(async () => {
      qualityTrigger?.click();
      await Promise.resolve();
    });

    const selects = Array.from(container.querySelectorAll("select"));
    const pacingSelect = selects.find((sel) =>
      Array.from(sel.options).some((opt) => opt.value === "smooth"),
    );
    expect(pacingSelect).toBeDefined();

    const origMatches = pacingSelect!.matches.bind(pacingSelect);
    vi.spyOn(pacingSelect!, "matches").mockImplementation((selector: string) => {
      if (selector === ":open") return pacingOpen;
      return origMatches(selector);
    });
    const origQueryAll = document.querySelectorAll.bind(document);
    vi.spyOn(document, "querySelectorAll").mockImplementation((selector: string) => {
      if (selector === "select:open") {
        return (pacingOpen ? [pacingSelect!] : []) as unknown as NodeListOf<Element>;
      }
      return origQueryAll(selector);
    });
    const origInnerWidth = window.innerWidth;
    const origInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });

    try {
      // 1) Open the bottom pacing `<select>` via pointer/click (Chromium fires NO `toggle` event):
      //    `NativeMetalStage` stays live and cuts out BOTH the popover AND the picker extending below it!
      await act(async () => {
        pacingOpen = true;
        pacingSelect!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await Promise.resolve();
      });

      const openPickerLayout = postedMessages
        .filter((m) => m.action === "screen" && m.type === "layout")
        .at(-1);
      expect(openPickerLayout?.rect).toEqual({
        x: 40,
        y: 46,
        width: 1200,
        height: 680,
      });
      expect(openPickerLayout?.overlayOpen).toBe(true);
      expect(openPickerLayout?.holes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ x: 910, y: 48, width: 300, height: 372 }),
          expect.objectContaining({
            x: 923,
            y: 413,
            width: 274,
            height: 74,
            radius: 10,
          }),
        ]),
      );

      // 2) Close `<select>` via Escape/keyup -> picker hole is removed immediately!
      await act(async () => {
        pacingOpen = false;
        document.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
        await Promise.resolve();
      });

      const closedPickerLayout = postedMessages
        .filter((m) => m.action === "screen" && m.type === "layout")
        .at(-1);
      expect(closedPickerLayout?.holes).toEqual([
        expect.objectContaining({ x: 910, y: 48, width: 300, height: 372 }),
      ]);

      // 3) If a `<select>` picker cannot be measured (non-`base-select` OS popup), collapse Metal to 0x0!
      await act(async () => {
        measurablePicker = false;
        pacingOpen = true;
        pacingSelect!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await Promise.resolve();
      });

      const unmeasuredLayout = postedMessages
        .filter((m) => m.action === "screen" && m.type === "layout")
        .at(-1);
      expect(unmeasuredLayout?.rect).toEqual({ x: 0, y: 0, width: 0, height: 0 });

      // Clean up open state
      await act(async () => {
        pacingOpen = false;
        document.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
        qualityTrigger?.click();
        await Promise.resolve();
      });
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origInnerHeight });
    }
  });

  it("toggles RemoteScreenWorkspace fullscreen cleanly via both the HUD button and Escape key on macOS Metal and WebRTC stages", async () => {
    const remoteWin = makeMockComputer(
      "wss://gateway.itool.tech#win-fullscreen",
      "win32",
      "Windows Studio",
    );
    const mockConn = makeMockConnection(remoteWin);
    engine.state.setState({
      computers: [remoteWin],
      connection: mockConn,
    });
    routerStore.getState().openScreen(remoteWin.key);

    // Part 1: macOS client (NativeMetalStage + immersive simpleFullScreen + native HUD exit + Escape)
    installPreloadBridge("darwin");
    await act(async () => {
      root.render(
        <DialogProvider>
          <RemoteScreenWorkspace computerKey={remoteWin.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
    });

    const macEnterBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="全屏观看"]',
    );
    expect(macEnterBtn).not.toBeNull();
    expect(macEnterBtn?.nextElementSibling?.textContent).toContain("⌃⇧⌘F");

    // Clicking macOS green button (OS App Fullscreen -> DESKTOP_WINDOW_EVENT) must keep the
    // LinkShell App UI visible instead of hijacking into remote-desktop-only fullscreen.
    const macSection = container.querySelector(".ls-remote-workspace");
    act(() => {
      window.dispatchEvent(
        new CustomEvent(DESKTOP_WINDOW_EVENT, {
          detail: { fullscreen: true },
        }),
      );
    });
    expect(macSection?.getAttribute("data-fullscreen-stage")).toBeNull();

    // Plain ⌃⌘F while not in remote-screen fullscreen must NOT hijack macOS App Fullscreen.
    const fsMsgsBeforeMacAppChord = postedMessages.filter(
      (m) => m.action === "screenFullScreen" && m.enabled === true,
    ).length;
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          ctrlKey: true,
          metaKey: true,
          bubbles: true,
        }),
      );
    });
    expect(
      postedMessages.filter(
        (m) => m.action === "screenFullScreen" && m.enabled === true,
      ).length,
    ).toBe(fsMsgsBeforeMacAppChord);

    act(() => {
      macEnterBtn?.click();
      window.dispatchEvent(
        new CustomEvent(DESKTOP_FULLSCREEN_EVENT, {
          detail: { fullscreen: true },
        }),
      );
    });

    const enterFsMsg = postedMessages.find(
      (m) => m.action === "screenFullScreen" && m.enabled === true,
    );
    expect(enterFsMsg?.immersive).toBe(true);

    expect(macSection?.getAttribute("data-fullscreen-stage")).toBe("true");

    // Native AppKit DesktopFullScreenOverlay clicking "退出全屏" emits exitFullScreen: true
    const nativeStart = postedMessages.find(
      (m) => m.action === "screen" && m.type === "start",
    );
    expect(nativeStart?.id).toBeTypeOf("string");
    act(() => {
      window.dispatchEvent(
        new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
          detail: {
            id: nativeStart?.id,
            type: "status",
            status: { exitFullScreen: true },
          },
        }),
      );
    });
    expect(macSection?.getAttribute("data-fullscreen-stage")).toBeNull();

    // Part 2: WebRTC stage (Windows client -> DOM fullscreen HUD dock + Popover Escape priority + HUD Exit button)
    installPreloadBridge("win32");
    await act(async () => {
      root.render(
        <DialogProvider>
          <RemoteScreenWorkspace computerKey={remoteWin.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
    });

    const enterBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="全屏观看"]',
    );
    expect(enterBtn).not.toBeNull();
    const winTipText = enterBtn?.nextElementSibling?.textContent ?? "";
    expect(winTipText).toContain("F11");
    expect(winTipText).not.toContain("Ctrl+Ctrl+F");
    act(() => {
      enterBtn?.click();
      window.dispatchEvent(
        new CustomEvent(DESKTOP_FULLSCREEN_EVENT, {
          detail: { fullscreen: true },
        }),
      );
    });

    const section = container.querySelector(".ls-remote-workspace");
    expect(section?.getAttribute("data-fullscreen-stage")).toBe("true");

    // HUD dock is auto-revealed on entry and exposes Exit Fullscreen button
    const dock = container.querySelector(".ls-screen-fullscreen-dock");
    expect(dock?.getAttribute("data-revealed")).toBe("true");

    // Open Quality Popover inside fullscreen HUD -> Escape closes Popover FIRST, keeping fullscreen active
    const qualityBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="画面与编码设置"]',
    );
    act(() => {
      qualityBtn?.click();
    });
    expect(hasOpenOverlay()).toBe(true);

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(hasOpenOverlay()).toBe(false);
    expect(section?.getAttribute("data-fullscreen-stage")).toBe("true");

    // Second Escape (with no overlay open) cleanly exits fullscreen!
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(section?.getAttribute("data-fullscreen-stage")).toBeNull();
    expect(
      postedMessages.some(
        (m) => m.action === "screenFullScreen" && m.enabled === false,
      ),
    ).toBe(true);

    // Re-enter fullscreen and exit via the HUD Exit Fullscreen button
    const enterAgainBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="全屏观看"]',
    );
    act(() => {
      enterAgainBtn?.click();
      window.dispatchEvent(
        new CustomEvent(DESKTOP_FULLSCREEN_EVENT, {
          detail: { fullscreen: true },
        }),
      );
    });
    expect(section?.getAttribute("data-fullscreen-stage")).toBe("true");

    const exitHudBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="退出全屏"]',
    );
    expect(exitHudBtn).not.toBeNull();
    act(() => {
      exitHudBtn?.click();
    });
    expect(section?.getAttribute("data-fullscreen-stage")).toBeNull();

    // Verify F11 & ⌃⌘F toggle/exit fullscreen in Electron AND overlay card renders `[退出全屏]` button!
    const fsCallsBeforeF11 = postedMessages.filter(
      (m) => m.action === "screenFullScreen" && m.enabled === true,
    ).length;
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "F11", bubbles: true }),
      );
      window.dispatchEvent(
        new CustomEvent(DESKTOP_FULLSCREEN_EVENT, {
          detail: { fullscreen: true },
        }),
      );
    });
    expect(
      postedMessages.filter(
        (m) => m.action === "screenFullScreen" && m.enabled === true,
      ).length,
    ).toBe(fsCallsBeforeF11 + 1);
    expect(section?.getAttribute("data-fullscreen-stage")).toBe("true");
    // Top-center persistent handle is present when non-native HUD owns fullscreen
    expect(container.querySelector(".ls-screen-fullscreen-handle")).not.toBeNull();
    // Connecting overlay card also exposes an explicit `[退出全屏]` button in fullscreen
    const overlayExitBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        ".ls-screen-overlay-card button",
      ),
    ).find((b) => b.textContent?.includes("退出全屏"));
    expect(overlayExitBtn).toBeDefined();

    // `⌃⌘F` exits fullscreen even in Electron!
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          ctrlKey: true,
          metaKey: true,
          bubbles: true,
        }),
      );
    });
    expect(section?.getAttribute("data-fullscreen-stage")).toBeNull();
  });

  it("sets app-drag on .ls-remote-subbar ONLY when standaloneChrome is true so embedded row-2 subbar buttons remain clickable on Windows", () => {
    const remoteWin = makeMockComputer(
      "wss://gateway.itool.tech#win-host",
      "win32",
      "Windows Studio",
    );
    const mockConn = makeMockConnection(remoteWin);
    engine.state.setState({
      computers: [remoteWin],
      connection: mockConn,
    });
    installPreloadBridge("win32");

    // 1. Embedded inside DesktopAppShell (`standaloneChrome={false}`) -> NO `app-drag`
    act(() => {
      root.render(
        <RemoteScreenWorkspace
          computerKey={remoteWin.key}
          standaloneChrome={false}
        />,
      );
    });
    const embeddedSubbar = container.querySelector(".ls-remote-subbar");
    expect(embeddedSubbar).not.toBeNull();
    expect(embeddedSubbar?.classList.contains("app-drag")).toBe(false);

    // 2. Standalone screen chrome (`standaloneChrome={true}`) -> HAS `app-drag`
    act(() => {
      root.render(
        <RemoteScreenWorkspace
          computerKey={remoteWin.key}
          standaloneChrome
        />,
      );
    });
    const standaloneSubbar = container.querySelector(".ls-remote-subbar");
    expect(standaloneSubbar).not.toBeNull();
    expect(standaloneSubbar?.classList.contains("app-drag")).toBe(true);
  });

  it("sends initial screen.configure on capabilities even when target matches startTarget so macOS NativeMetalStage completes control handshake", async () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#mac-control-handshake",
      "darwin",
      "Mac Studio",
    );
    // Seed a stale saved display index (2) that no longer exists on the remote host.
    screenPreferencesStore.setState({
      width: "1920",
      maxFps: "120",
      codec: "auto",
      pacing: "immediate",
      control: true,
      mode: "view",
      byComputer: { [remoteMac.key]: { display: 2 } },
    });

    const mockConn = makeMockConnection(remoteMac, async (method) => {
      if (method === "screen.access") {
        return { supported: true, recording: true, control: true };
      }
      if (method === "screen.start") {
        return {
          port: 49200,
          token: "tok-control",
          displays: [{ index: 0, name: "Built-in" }],
        };
      }
      return {};
    });
    engine.state.setState({
      computers: [remoteMac],
      connection: mockConn,
    });
    routerStore.getState().openScreen(remoteMac.key);
    installPreloadBridge("darwin");

    const wsSent: Record<string, unknown>[] = [];
    let wsEvents:
      | {
          open: () => void;
          data: (value: string | ArrayBuffer) => void;
          close: (reason?: string) => void;
        }
      | undefined;
    vi.spyOn(transport, "openWebSocket").mockImplementation(
      async (_streams, _port, _path, events) => {
        wsEvents = events;
        queueMicrotask(() => events.open());
        return {
          send(value: string | ArrayBuffer) {
            if (typeof value === "string") {
              wsSent.push(JSON.parse(value) as Record<string, unknown>);
            }
          },
          close() {},
        };
      },
    );

    await act(async () => {
      root.render(
        <DialogProvider>
          <RemoteScreenWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const nativeStart = postedMessages.find(
      (m) => m.action === "screen" && m.type === "start",
    );
    expect(nativeStart?.id).toBeTypeOf("string");
    expect(wsEvents).toBeDefined();

    // Host advertises configuration capability (`configure: true, pause: true`).
    await act(async () => {
      wsEvents?.data(
        JSON.stringify({
          session: {
            t: "capabilities",
            version: 1,
            configure: true,
            pause: true,
            keys: true,
          },
        }),
      );
      await Promise.resolve();
    });

    // NativeMetalStage MUST immediately send initial `screen.configure` (with clamped valid display 0)
    // to BOTH the native bridge (so DesktopScreenInputState unlocks) and the host WebSocket.
    const nativeConfigure = postedMessages.find(
      (m) =>
        m.action === "screen" &&
        m.type === "signal" &&
        (m.message as Record<string, unknown> | undefined)?.t === "screen.configure",
    );
    expect(nativeConfigure?.message).toEqual({
      t: "screen.configure",
      requestId: 1,
      display: 0,
      width: "1920",
      maxFps: 120,
      paused: false,
    });
    expect(wsSent).toContainEqual({
      t: "screen.configure",
      requestId: 1,
      display: 0,
      width: "1920",
      maxFps: 120,
      paused: false,
    });

    // Host acknowledges `configured`, native renders first frame -> requests control -> enters 控制中.
    await act(async () => {
      wsEvents?.data(
        JSON.stringify({
          session: {
            t: "configured",
            requestId: 1,
            display: 0,
            width: 1920,
            height: 1080,
            maxFps: 120,
            paused: false,
            generation: 1,
          },
        }),
      );
      window.dispatchEvent(
        new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
          detail: {
            id: nativeStart?.id,
            type: "status",
            status: { live: true, control: false, controlRequested: true },
          },
        }),
      );
      await Promise.resolve();
    });

    expect(
      postedMessages.some(
        (m) =>
          m.action === "screen" &&
          m.id === nativeStart?.id &&
          m.type === "control" &&
          m.enabled === true,
      ),
    ).toBe(true);
    expect(container.textContent).toContain("请求控制中");

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
          detail: {
            id: nativeStart?.id,
            type: "status",
            status: { control: true, controlRequested: true },
          },
        }),
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain("控制中");
    expect(container.textContent).not.toContain("请求控制中");
  });

  it("opens WebRtcScreenStage at the true measured viewport width (no 1280px thrash) and skips redundant initial screen.configure on zero-RTT capabilities", async () => {
    const remoteWin = makeMockComputer(
      "wss://gateway.itool.tech#win-zero-rtt",
      "win32",
      "Workstation",
    );
    screenPreferencesStore.setState({
      width: "auto",
      maxFps: "120",
      codec: "auto",
      pacing: "immediate",
      control: true,
      mode: "view",
      byComputer: {},
    });
    const mockConn = makeMockConnection(remoteWin, async (method) => {
      if (method === "screen.access") {
        return { supported: true, recording: true, control: true };
      }
      if (method === "screen.start") {
        return {
          port: 49300,
          token: "tok-win",
          displays: [{ index: 0, name: "Monitor 1" }],
        };
      }
      return {};
    });
    engine.state.setState({ computers: [remoteWin], connection: mockConn });
    routerStore.getState().openScreen(remoteWin.key);
    installPreloadBridge("win32");

    const origDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("ls-screen-stage-viewport") ? 1600 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("ls-screen-stage-viewport") ? 900 : 0;
      },
    });

    let openedPath = "";
    const wsSent: Record<string, unknown>[] = [];
    let wsEvents:
      | { open: () => void; data: (v: string | ArrayBuffer) => void; close: (r?: string) => void }
      | undefined;
    vi.spyOn(transport, "openWebSocket").mockImplementation(async (_streams, _port, path, events) => {
      openedPath = path;
      wsEvents = events;
      queueMicrotask(() => events.open());
      return {
        send(value: string | ArrayBuffer) {
          if (typeof value === "string") wsSent.push(JSON.parse(value) as Record<string, unknown>);
        },
        close() {},
      };
    });

    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <RemoteScreenWorkspace computerKey={remoteWin.key} />
          </DialogProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // 1600px @ DPR 2 -> fittedScreenWidth picks 3200px on frame 0 (never thrashes from 1280px) and pre-arms control=1.
      expect(openedPath).toContain("width=3200");
      expect(openedPath).toContain("control=1");

      // Host sends updated capabilities with initial generation + matching target -> ZERO screen.configure sent!
      await act(async () => {
        wsEvents?.data(
          JSON.stringify({
            session: {
              t: "capabilities",
              version: 1,
              configure: true,
              pause: true,
              keys: true,
              generation: 1,
              display: 0,
              width: 3200,
              maxFps: 120,
              paused: false,
            },
          }),
        );
        await Promise.resolve();
      });
      expect(wsSent.some((m) => m.t === "screen.configure")).toBe(false);
    } finally {
      if (origDpr) Object.defineProperty(window, "devicePixelRatio", origDpr);
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth);
      if (origClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientHeight);
    }
  });

  it("mounts DXGI native stage on Windows Electron when nativeViewer=dxgi and falls back cleanly on native_unavailable", async () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#mac-dxgi-target",
      "darwin",
      "Mac Studio",
    );
    screenPreferencesStore.setState({
      width: "1920",
      maxFps: "120",
      codec: "auto",
      chroma: "444",
      pacing: "immediate",
      control: true,
      mode: "view",
      byComputer: {},
    });
    const mockConn = makeMockConnection(remoteMac, async (method) => {
      if (method === "screen.access") {
        return { supported: true, recording: true, control: true };
      }
      if (method === "screen.start") {
        return {
          port: 49310,
          token: "tok-dxgi",
          displays: [{ index: 0, name: "Studio Display" }],
        };
      }
      return {};
    });
    engine.state.setState({ computers: [remoteMac], connection: mockConn });
    routerStore.getState().openScreen(remoteMac.key);
    installPreloadBridge("win32");
    (window.linkshellDesktop as { nativeViewer?: "metal" | "dxgi" }).nativeViewer = "dxgi";

    let openedPath = "";
    vi.spyOn(transport, "openWebSocket").mockImplementation(async (_streams, _port, path, events) => {
      openedPath = path;
      queueMicrotask(() => events.open());
      return { send() {}, close() {} };
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <RemoteScreenWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const dxgiViewport = container.querySelector('[data-stage-engine="dxgi"]');
    expect(dxgiViewport).not.toBeNull();
    expect(openedPath).toContain("transport=native");
    expect(openedPath).toContain("chroma=444");

    const startMsg = postedMessages.find((m) => m.action === "screen" && m.type === "start");
    expect(startMsg).toBeDefined();

    // Simulate missing/unavailable DXGI viewer -> immediate fallback to WebRtcScreenStage.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("linkshell-native-screen", {
          detail: {
            id: startMsg!.id,
            type: "error",
            code: "native_unavailable",
            recoverable: true,
            fallbackImmediately: true,
            error: "原生 DXGI 不可用",
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-stage-engine="dxgi"]')).toBeNull();
    expect(container.querySelector('[data-stage-engine="webrtc"]')).not.toBeNull();
  });

  it("syncs initial boot displayFps and frame-rate-capped Retina auto width before screen.start without triggering startup screen.configure", async () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#mac-startup-sync",
      "darwin",
      "M4 Mini",
    );
    screenPreferencesStore.setState({
      width: "auto",
      maxFps: "120",
      codec: "auto",
      chroma: "auto",
      pacing: "smooth",
      control: true,
      mode: "view",
      match: true,
      byComputer: {},
    });
    const mockConn = makeMockConnection(remoteMac, async (method) => {
      if (method === "screen.access") {
        return { supported: true, recording: true, control: true };
      }
      if (method === "screen.start") {
        return {
          port: 49320,
          token: "tok-sync",
          displays: [{ index: 0, name: "Built-in" }],
        };
      }
      return {};
    });
    engine.state.setState({ computers: [remoteMac], connection: mockConn });
    routerStore.getState().openScreen(remoteMac.key);
    installPreloadBridge("darwin");
    (window.linkshellDesktop as { displayFps?: number; getDisplayFps?: () => number }).displayFps = 60;
    (window.linkshellDesktop as { getDisplayFps?: () => number }).getDisplayFps = () => 60;

    const origDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("ls-screen-stage-viewport") ? 1512 : 0;
      },
    });

    let openedPath = "";
    const wsSent: Record<string, unknown>[] = [];
    let wsEvents:
      | { open: () => void; data: (v: string | ArrayBuffer) => void; close: (r?: string) => void }
      | undefined;
    vi.spyOn(transport, "openWebSocket").mockImplementation(async (_streams, _port, path, events) => {
      openedPath = path;
      wsEvents = events;
      queueMicrotask(() => events.open());
      return {
        send(value: string | ArrayBuffer) {
          if (typeof value === "string") wsSent.push(JSON.parse(value) as Record<string, unknown>);
        },
        close() {},
      };
    });

    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <RemoteScreenWorkspace computerKey={remoteMac.key} />
          </DialogProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const startMsg = postedMessages.find((m) => m.action === "screen" && m.type === "start");
      expect(startMsg).toBeDefined();
      expect(startMsg?.smooth).toBe(true);
      // 1512px @ 2x = 3024px -> autoScreenWidth would pick 3200, but boot displayFps=60 clamps maxFps
      // to 60 on frame 0, and the 60 fps auto cap holds the Apple-silicon encoder to 2560 (4:4:4 envelope).
      expect(openedPath).toContain("width=2560");
      expect(openedPath).toContain("maxFps=60");

      // Host confirms matching capabilities & native reports displayFps=60 -> ZERO redundant screen.configure!
      await act(async () => {
        wsEvents?.data(
          JSON.stringify({
            session: {
              t: "capabilities",
              version: 1,
              configure: true,
              pause: true,
              keys: true,
              generation: 1,
              display: 0,
              width: 2560,
              maxFps: 60,
              paused: false,
            },
          }),
        );
        window.dispatchEvent(
          new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
            detail: {
              id: startMsg!.id,
              type: "status",
              status: { live: true, displayFps: 60 },
            },
          }),
        );
        await Promise.resolve();
      });

      expect(wsSent.some((m) => m.t === "screen.configure")).toBe(false);
    } finally {
      if (origDpr) Object.defineProperty(window, "devicePixelRatio", origDpr);
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth);
    }
  });

  it("narrows ultrawide NativeMetalStage auto width using clientHeight and remote picture aspect once live dimensions arrive", async () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#mac-ultrawide",
      "darwin",
      "Mac Studio",
    );
    screenPreferencesStore.setState({
      width: "auto",
      maxFps: "120",
      codec: "auto",
      chroma: "auto",
      pacing: "smooth",
      control: true,
      mode: "view",
      match: false,
      byComputer: {},
    });
    const mockConn = makeMockConnection(remoteMac, async (method) => {
      if (method === "screen.access") {
        return { supported: true, recording: true, control: true };
      }
      if (method === "screen.start") {
        return {
          port: 49325,
          token: "tok-uw",
          displays: [{ index: 0, name: "16:9 Display" }],
        };
      }
      return {};
    });
    engine.state.setState({ computers: [remoteMac], connection: mockConn });
    routerStore.getState().openScreen(remoteMac.key);
    installPreloadBridge("darwin");
    // 30 fps keeps the Apple-silicon auto cap non-binding (<=30 -> 3840) so this test exercises the
    // picture-aspect ultrawide narrowing (3840 -> 2560), not the frame-rate cap (covered in core.test).
    (window.linkshellDesktop as { displayFps?: number; getDisplayFps?: () => number }).displayFps = 30;
    (window.linkshellDesktop as { getDisplayFps?: () => number }).getDisplayFps = () => 30;

    const origDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1 });
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("ls-screen-stage-viewport") ? 3440 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("ls-screen-stage-viewport") ? 1440 : 0;
      },
    });

    const wsSent: Record<string, unknown>[] = [];
    let wsEvents:
      | { open: () => void; data: (v: string | ArrayBuffer) => void; close: (r?: string) => void }
      | undefined;
    vi.spyOn(transport, "openWebSocket").mockImplementation(async (_streams, _port, _path, events) => {
      wsEvents = events;
      queueMicrotask(() => events.open());
      return {
        send(value: string | ArrayBuffer) {
          if (typeof value === "string") wsSent.push(JSON.parse(value) as Record<string, unknown>);
        },
        close() {},
      };
    });

    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <RemoteScreenWorkspace computerKey={remoteMac.key} />
          </DialogProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const startMsg = postedMessages.find((m) => m.action === "screen" && m.type === "start");
      expect(startMsg).toBeDefined();

      // Host confirms initial 3840 width, then native reports a 16:9 display (1920x1080).
      // Inside a 3440x1440@1x stage, 1440 * (16/9) = 2560px -> NativeMetalStage reconfigures down to "2560".
      await act(async () => {
        wsEvents?.data(
          JSON.stringify({
            session: {
              t: "capabilities",
              version: 1,
              configure: true,
              pause: true,
              keys: true,
              generation: 1,
              display: 0,
              width: 3840,
              maxFps: 30,
              paused: false,
            },
          }),
        );
        window.dispatchEvent(
          new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
            detail: {
              id: startMsg!.id,
              type: "status",
              status: { live: true, width: 1920, height: 1080, displayFps: 30 },
            },
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(wsSent.at(-1)).toMatchObject({
        t: "screen.configure",
        width: "2560",
      });
    } finally {
      if (origDpr) Object.defineProperty(window, "devicePixelRatio", origDpr);
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth);
      if (origClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientHeight);
    }
  });

  it("relays native.config, native.candidate, and native.path bidirectionally and reflects TURN relay/direct path telemetry", async () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#mac-native-turn",
      "darwin",
      "Studio TURN",
    );
    const mockConn = makeMockConnection(remoteMac, async (method) => {
      if (method === "screen.access") {
        return { supported: true, recording: true, control: true };
      }
      if (method === "screen.start") {
        return {
          port: 49322,
          token: "tok-turn",
          displays: [{ index: 0, name: "Studio Display" }],
        };
      }
      return {};
    });
    engine.state.setState({ computers: [remoteMac], connection: mockConn });
    routerStore.getState().openScreen(remoteMac.key);
    installPreloadBridge("darwin");

    const wsSent: Record<string, unknown>[] = [];
    let wsEvents:
      | { open: () => void; data: (v: string | ArrayBuffer) => void; close: (r?: string) => void }
      | undefined;
    vi.spyOn(transport, "openWebSocket").mockImplementation(async (_streams, _port, _path, events) => {
      wsEvents = events;
      queueMicrotask(() => events.open());
      return {
        send(value: string | ArrayBuffer) {
          if (typeof value === "string") wsSent.push(JSON.parse(value) as Record<string, unknown>);
        },
        close() {},
      };
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <RemoteScreenWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const startMsg = postedMessages.find((m) => m.action === "screen" && m.type === "start");
    expect(startMsg).toBeDefined();

    const turnServers = [{ urls: ["turn:turn.example.com:3478?transport=udp"], username: "u", credential: "p" }];
    const hostCand = "{\"ip\":\"203.0.113.10\",\"port\":49152,\"relayed\":true}";
    const peerCand = "{\"ip\":\"198.51.100.7\",\"port\":51234,\"relayed\":false}";

    await act(async () => {
      wsEvents?.data(JSON.stringify({ native: { t: "config", turnServers, relayKbps: 3000 } }));
      wsEvents?.data(JSON.stringify({ native: { t: "candidate", candidate: hostCand } }));
      wsEvents?.data(JSON.stringify({ native: { t: "path", relayed: true } }));
      window.dispatchEvent(
        new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
          detail: {
            id: startMsg!.id,
            type: "status",
            status: { live: true, transport: "native-udp", width: 1920, height: 1080, fps: 60 },
          },
        }),
      );
      window.dispatchEvent(
        new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
          detail: {
            id: startMsg!.id,
            type: "signal",
            message: { t: "native.candidate", candidate: peerCand },
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const postedSignals = postedMessages
      .filter((m) => m.action === "screen" && m.type === "signal")
      .map((m) => m.message);
    expect(postedSignals).toContainEqual({ native: { t: "config", turnServers, relayKbps: 3000 } });
    expect(postedSignals).toContainEqual({ native: { t: "candidate", candidate: hostCand } });
    expect(postedSignals).toContainEqual({ native: { t: "path", relayed: true } });
    expect(wsSent).toContainEqual({ t: "native.candidate", candidate: peerCand });
    expect(container.textContent).toContain("中继");

    // Asymmetric TURN: local viewer status/signal reports direct (relayed=false) while remote host is still relayed=true -> badge MUST stay "中继"!
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
          detail: {
            id: startMsg!.id,
            type: "status",
            status: { live: true, transport: "native-udp", path: "direct", relayed: false, width: 1920, height: 1080, fps: 60 },
          },
        }),
      );
      window.dispatchEvent(
        new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
          detail: {
            id: startMsg!.id,
            type: "signal",
            message: { t: "native.path", relayed: false },
          },
        }),
      );
      await Promise.resolve();
    });

    expect(wsSent).toContainEqual({ t: "native.path", relayed: false });
    expect(container.textContent).toContain("中继");

    // Once remote host ALSO roams up to direct (relayed=false), badge flips cleanly to "直连".
    await act(async () => {
      wsEvents?.data(JSON.stringify({ native: { t: "path", relayed: false } }));
      await Promise.resolve();
    });

    expect(container.textContent).toContain("直连");

    // Opposite asymmetry: local viewer switches to relayed=true while remote host is direct (relayed=false) -> immediately shows "中继", then flips back to "直连" in 0 RTT when local viewer roams direct.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
          detail: {
            id: startMsg!.id,
            type: "signal",
            message: { t: "native.path", relayed: true },
          },
        }),
      );
      await Promise.resolve();
    });
    expect(container.textContent).toContain("中继");

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
          detail: {
            id: startMsg!.id,
            type: "signal",
            message: { t: "native.path", relayed: false },
          },
        }),
      );
      await Promise.resolve();
    });
    expect(container.textContent).toContain("直连");
  });

  it("edge-triggers live control IPC once and updates 1 Hz telemetry without spamming control messages", async () => {
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech:machine-edge-live",
      "darwin",
      "Mac Studio LAN",
    );
    const mockConn = makeMockConnection(remoteMac, async (method) => {
      if (method === "screen.access") {
        return { supported: true, recording: true, control: true };
      }
      if (method === "screen.start") {
        return {
          port: 49325,
          token: "tok-edge",
          displays: [{ index: 0, name: "Studio Display" }],
        };
      }
      return {};
    });
    engine.state.setState({ computers: [remoteMac], connection: mockConn });
    routerStore.getState().openScreen(remoteMac.key);
    screenPreferencesStore.getState().setControl(true);
    installPreloadBridge("darwin");

    vi.spyOn(transport, "openWebSocket").mockImplementation(async (_streams, _port, _path, events) => {
      queueMicrotask(() => events.open());
      return { send() {}, close() {} };
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <RemoteScreenWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const startMsg = postedMessages.find((m) => m.action === "screen" && m.type === "start");
    expect(startMsg).toBeDefined();

    const countControlPosts = () =>
      postedMessages.filter((m) => m.action === "screen" && m.type === "control").length;
    const beforeLiveControls = countControlPosts();

    // First live: true status transitions !live -> live and emits control ONCE.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
          detail: {
            id: startMsg!.id,
            type: "status",
            status: {
              live: true,
              transport: "native-udp",
              renderer: "Metal",
              path: "lan",
              relayed: false,
              width: 2560,
              height: 1440,
              fps: 118,
              bitrateMbps: 24.5,
              rttMs: 7,
            },
          },
        }),
      );
      await Promise.resolve();
    });

    expect(countControlPosts()).toBe(beforeLiveControls + 1);
    expect(container.textContent).toContain("7ms");

    // Five subsequent 1 Hz stats ticks with live: true & changing fps/bitrate/rtt must emit ZERO
    // additional "control" IPC posts while still updating the isolated RTT pill in the subbar.
    for (const [fps, bitrateMbps, rttMs] of [
      [119, 25.1, 8],
      [120, 26.2, 6],
      [117, 23.4, 9],
      [120, 24.0, 5],
      [118, 22.8, 11],
    ] as const) {
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
            detail: {
              id: startMsg!.id,
              type: "status",
              status: {
                live: true,
                transport: "native-udp",
                renderer: "Metal",
                path: "lan",
                relayed: false,
                width: 2560,
                height: 1440,
                fps,
                bitrateMbps,
                rttMs,
              },
            },
          }),
        );
        await Promise.resolve();
      });
    }

    expect(countControlPosts()).toBe(beforeLiveControls + 1);
    expect(container.textContent).toContain("11ms");
  });

  it("renders quiet inline connection quality pill (route + RTT + FPS + degraded state) and fires showToast on drag-and-drop upload feedback", async () => {
    clearToasts();
    const remoteMac = makeMockComputer(
      "wss://gateway.itool.tech#quality-upload",
      "darwin",
      "Studio Mac",
    );
    const mockConn = makeMockConnection(remoteMac, async (method) => {
      if (method === "screen.access") {
        return { supported: true, recording: true, control: true };
      }
      if (method === "screen.privacy") {
        return { curtain: false, lockOnDisconnect: false, supported: true };
      }
      if (method === "fs.write") {
        return { ok: true };
      }
      if (method === "screen.start") {
        return { port: 45123, token: "tok-q", displays: [{ index: 0, name: "Built-in" }] };
      }
      return {};
    });
    engine.state.setState({
      computers: [remoteMac],
      connection: mockConn,
    });
    installPreloadBridge("darwin");
    vi.spyOn(transport, "openWebSocket").mockImplementation(
      async (_streams, _port, _path, events) => {
        queueMicrotask(() => events.open());
        return { send() {}, close() {} };
      },
    );

    await act(async () => {
      routerStore.getState().openScreen(remoteMac.key);
      root.render(
        <DialogProvider>
          <RemoteScreenWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const startMsg = postedMessages.find((m) => m.action === "screen" && m.type === "start");
    expect(startMsg).toBeDefined();

    // Simulate live good direct telemetry with RTT + FPS
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
          detail: {
            id: startMsg!.id,
            type: "status",
            status: {
              live: true,
              transport: "native-udp",
              renderer: "Metal",
              path: "direct",
              relayed: false,
              width: 2560,
              height: 1440,
              rttMs: 14,
              fps: 60,
            },
          },
        }),
      );
      await Promise.resolve();
    });

    const pill = container.querySelector<HTMLElement>(".ls-remote-quality-pill");
    expect(pill).not.toBeNull();
    expect(pill?.dataset.quality).toBe("good");
    expect(pill?.textContent).toContain("直连");
    expect(pill?.textContent).toContain("14ms");
    expect(pill?.textContent).toContain("60 FPS");

    // High RTT / TURN relay marks quality pill as degraded
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
          detail: {
            id: startMsg!.id,
            type: "status",
            status: {
              live: true,
              transport: "native-udp",
              renderer: "Metal",
              path: "relay",
              relayed: true,
              width: 2560,
              height: 1440,
              rttMs: 165,
              fps: 15,
            },
          },
        }),
      );
      await Promise.resolve();
    });

    expect(container.querySelector<HTMLElement>(".ls-remote-quality-pill")?.dataset.quality).toBe(
      "degraded",
    );
    expect(container.querySelector(".ls-remote-quality-pill")?.textContent).toContain("165ms");
    expect(container.querySelector(".ls-remote-quality-pill")?.textContent).toContain("15 FPS");

    // Drag-and-drop file upload fires showToast
    const stageShell = container.querySelector<HTMLElement>(".ls-screen-stage-shell")!;
    expect(stageShell).not.toBeNull();
    const droppedFile = new File(["hello"], "notes.txt", { type: "text/plain" });
    await act(async () => {
      const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvent, "dataTransfer", {
        value: { files: [droppedFile], types: ["Files"] },
      });
      stageShell.dispatchEvent(dropEvent);
      await new Promise((r) => setTimeout(r, 20));
    });

    const toasts = toastStore.getState().toasts;
    expect(toasts.length).toBeGreaterThanOrEqual(1);
    expect(toasts.some((item) => item.id === "screen-upload")).toBe(true);
    clearToasts();
  });

  it("requests icons for every Fusion app, past the first batch of 32", async () => {
    const remoteMac = makeMockComputer("wss://gateway.itool.tech#many-apps", "darwin", "Mac Pro");
    engine.state.setState({ computers: [remoteMac], connection: makeMockConnection(remoteMac) });
    const requested = new Set<string>();
    installPreloadBridge("darwin", (method, params) => {
      if (method === "fusionState") {
        // No apps in the snapshot: only the page's own icon loader may fetch them.
        return { running: true, connected: true, hostSlug: "mac-pro", apps: [], activeBundles: [], windowCounts: {} };
      }
      if (method === "fusionIcons") {
        const bundles = (params.bundles as string[]) ?? [];
        const icons: Record<string, { src: string; badged: boolean }> = {};
        for (const bundle of bundles) {
          requested.add(bundle);
          icons[bundle] = { src: "data:image/png;base64,iVBORw0KGgo=", badged: true };
        }
        return { icons };
      }
      return { ok: true };
    });
    const apps = Array.from({ length: 70 }, (_, i) => ({
      name: `App ${i}`,
      bundle: `com.example.app${i}`,
      category: "其他",
    }));
    seedFusionComputer(remoteMac.key, {
      phase: "connected",
      hubRunning: true,
      connected: true,
      hostSlug: "mac-pro",
      apps,
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <FusionWorkspace computerKey={remoteMac.key} />
        </DialogProvider>,
      );
    });
    for (let i = 0; i < 10; i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    expect(requested.size).toBe(70);
    expect(Object.keys(fusionStore.getState().byComputer[remoteMac.key]?.icons ?? {})).toHaveLength(70);
  });
});

describe("native screen and Fusion messages", () => {
  it("has English and Japanese for what LinkShell.app words in Chinese", async () => {
    const { localizeRemoteMessage } = await import("../src/features/remote/remote-copy");
    const samples = [
      "原生画面连接已关闭，请重新连接",
      "这台 Mac 无法使用 Metal 显示远程桌面",
      "所选显示器已断开",
      "融合视频连接超时，请检查网络后重新连接",
      "远端 Mac 已无响应（可能已睡眠或网络中断）",
      "远端 Mac 上找不到这个应用（com.example.app）",
    ];
    for (const zh of samples) {
      expect(localizeRemoteMessage(zh, "zh")).toBe(zh);
      for (const locale of ["en", "ja"] as const) {
        const text = localizeRemoteMessage(zh, locale);
        expect(text, `${locale}: ${zh}`).not.toBe(zh);
        if (locale === "en") expect(text).not.toMatch(/[\u4e00-\u9fff]/);
      }
    }
    expect(localizeRemoteMessage("远端 Mac 上找不到这个应用（com.example.app）", "en")).toContain("com.example.app");
  });
});
