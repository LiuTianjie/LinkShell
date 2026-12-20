// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { DESKTOP_LOCAL } from "../src/bridge/desktop-bridge";
import {
  ComputerConnections,
  DesktopEngine,
  I18nProvider,
  STORAGE_KEYS,
  SidecarStateCoordinator,
  applyPushedSnapshot,
  createRouterStore,
  engine,
  isLocalHostUnavailable,
  managementStore,
  resetDesktopStorageForTests,
  resetManagementStoreForTests,
  resetSidecarEventsForTests,
  resolveLocalHostPhase,
  routerStore,
  saveLocal,
  setDesktopLocalePreference,
  setHostMode,
  type Computer,
  type Connection,
  type DesktopSnapshot,
} from "../src/core";
import { LocalHostRecovery } from "../src/features/shell/LocalHostRecovery";
import { SystemHostModal } from "../src/features/system/SystemHostModal";
import { SystemSettingsPage } from "../src/features/system/SystemSettingsPage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flushAsync(ticks = 4): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeFakeConnection(computer: Computer) {
  const close = vi.fn();
  const reconnectNow = vi.fn();
  const connection = {
    computer,
    link: { reconnectNow, close: vi.fn(), call: vi.fn(), onStatus: () => () => {} },
    streams: { start: vi.fn(), stop: vi.fn() },
    store: createStore(() => ({ sessions: {}, status: "online", sessionsLoaded: true })),
    sessions: { close: vi.fn() },
  } as unknown as Connection;
  return { connection, close, reconnectNow };
}

describe("Wave 2C R3: linkshell-app://workspace origin, SidecarStateCoordinator, cold-boot dedup, store persistence & hostMode UI", () => {
  beforeEach(() => {
    engine.stop();
    resetDesktopStorageForTests();
    resetManagementStoreForTests();
    resetSidecarEventsForTests();
    setDesktopLocalePreference("zh");
  });

  afterEach(() => {
    engine.stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("supports linkshell-app://workspace fetch/SSE without renderer capability tokens, issues one-time WS tickets, and allows local/LAN ws://", async () => {
    vi.resetModules();
    vi.stubGlobal("location", {
      protocol: "linkshell-app:",
      hostname: "workspace",
      host: "workspace",
      port: "",
      origin: "linkshell-app://workspace",
      pathname: "/",
      search: "",
      hash: "",
    });
    window.__LINKSHELL_CONFIG__ = {
      desktop: true,
      desktopPlatform: "darwin",
      deployment: "official",
      previewOrigin: "http://localhost:54321",
    };

    const seenFetches: Array<{ url: string; method: string; auth: string | null }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? "GET";
      const auth = new Headers((init as RequestInit | undefined)?.headers).get("authorization");
      seenFetches.push({ url, method, auth });
      if (url === "/desktop/snapshot") {
        return new Response(JSON.stringify({ status: "running", revision: 3 }), { status: 200 });
      }
      if (url === "/desktop/ws-ticket" && method === "POST") {
        return new Response(
          JSON.stringify({
            ticket: "one-time-ws-ticket",
            expiresAt: Date.now() + 30_000,
            wsUrl: "ws://127.0.0.1:54321/desktop/host?ticket=one-time-ws-ticket",
          }),
          { status: 200 },
        );
      }
      if (url === "/desktop/events") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('event: snapshot\ndata: {"status":"running","revision":4}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const openedWsUrls: string[] = [];
    const sentFrames: string[] = [];
    class FakeWebSocket {
      readyState = 0;
      bufferedAmount = 0;
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      constructor(readonly url: string) {
        openedWsUrls.push(url);
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
        });
      }
      send(data: string) {
        sentFrames.push(data);
      }
      close() {
        this.readyState = 3;
        this.onclose?.({ code: 1000, reason: "" });
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);

    try {
      const bridge = await import("../src/bridge/desktop-bridge");
      const engineMod = await import("../src/core/engine");

      expect(bridge.isCustomDesktopOrigin()).toBe(true);
      expect(bridge.hasSidecarTransport()).toBe(true);
      expect(bridge.getDesktopCapability()).toBeUndefined();
      expect(bridge.previewOriginUrl()).toBe("http://localhost:54321");

      // Custom protocol allows local/LAN ws:// while still rejecting public ws://.
      expect(engineMod.validateGateway("ws://127.0.0.1:8787")).toBe("ws://127.0.0.1:8787");
      expect(engineMod.validateGateway("ws://192.168.1.50:8787")).toBe("ws://192.168.1.50:8787");
      expect(() => engineMod.validateGateway("ws://public.example.com")).toThrow();

      // desktopFetch works with zero Authorization header in renderer.
      const snap = await bridge.desktopFetch<{ status: string; revision: number }>("/desktop/snapshot");
      expect(snap).toEqual({ status: "running", revision: 3 });

      // openDesktopEventStream works with zero Authorization header in renderer.
      const events: Array<{ event: string; data: unknown }> = [];
      let streamClosed = false;
      bridge.openDesktopEventStream("/desktop/events", {
        onEvent: (event, data) => events.push({ event, data }),
        onClose: () => {
          streamClosed = true;
        },
      });
      await vi.waitFor(() => expect(streamClosed).toBe(true));
      expect(events).toEqual([{ event: "snapshot", data: { status: "running", revision: 4 } }]);

      // openDesktopHostSocket requests a one-time ticket and queues early frames until open.
      const sock = bridge.openDesktopHostSocket();
      let opened = false;
      sock.onopen = () => {
        opened = true;
      };
      sock.send('{"jsonrpc":"2.0","id":1,"method":"machine.info","params":{}}');
      await vi.waitFor(() => expect(opened).toBe(true));
      expect(openedWsUrls).toEqual(["ws://127.0.0.1:54321/desktop/host?ticket=one-time-ws-ticket"]);
      expect(sentFrames).toEqual(['{"jsonrpc":"2.0","id":1,"method":"machine.info","params":{}}']);
      sock.close();

      expect(seenFetches.every((entry) => entry.auth === null)).toBe(true);
    } finally {
      delete window.__LINKSHELL_CONFIG__;
      fetchSpy.mockRestore();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("enforces monotonic revisions in SidecarStateCoordinator and runs fallback polling only while SSE is disconnected", async () => {
    vi.useFakeTimers();
    let streamHandlers: {
      onOpen?: () => void;
      onEvent: (event: string, data: unknown) => void;
      onClose?: (err?: Error) => void;
    } | null = null;
    const openStream = vi.fn((_path, handlers) => {
      streamHandlers = handlers;
      return { close: vi.fn() };
    });
    const pollFallback = vi.fn(async () => ({
      snapshot: { status: "running", revision: 12 } as DesktopSnapshot,
    }));

    const coordinator = new SidecarStateCoordinator({
      canConnect: () => true,
      isVisible: () => true,
      openStream,
      pollFallback,
      fastPollMs: 500,
      idlePollMs: 2_000,
      attachWindowListeners: false,
    });

    const receivedSnapshots: DesktopSnapshot[] = [];
    coordinator.subscribe({
      onSnapshot: (snap) => receivedSnapshots.push(snap),
    });

    try {
      coordinator.start();
      expect(openStream).toHaveBeenCalledTimes(1);

      // Connected SSE: fallback poller MUST stay completely inactive.
      streamHandlers!.onOpen?.();
      streamHandlers!.onEvent("snapshot", { status: "starting", revision: 5 });
      streamHandlers!.onEvent("snapshot", { status: "running", revision: 10 });
      // Stale out-of-order snapshot (revision 7 <= 10) MUST be dropped!
      streamHandlers!.onEvent("snapshot", { status: "stopped", revision: 7 });

      expect(receivedSnapshots.map((s) => `${s.status}@${s.revision}`)).toEqual([
        "starting@5",
        "running@10",
      ]);
      expect(coordinator.store.getState().revision).toBe(10);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(pollFallback).not.toHaveBeenCalled();

      // SSE disconnects -> adaptive fallback poller activates.
      const releaseFast = coordinator.acquireFastFallback();
      streamHandlers!.onClose?.();
      await vi.advanceTimersByTimeAsync(600);
      expect(pollFallback).toHaveBeenCalledTimes(1);
      expect(coordinator.store.getState().revision).toBe(12);
      releaseFast();

      // SSE reconnects -> fallback poller stops immediately.
      streamHandlers!.onOpen?.();
      pollFallback.mockClear();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pollFallback).not.toHaveBeenCalled();
    } finally {
      coordinator.resetForTests();
      vi.useRealTimers();
    }
  });

  it("never drops pushed SSE snapshots during busy/starting in management-store while rejecting stale revisions", () => {
    managementStore.setState({ busy: true, starting: true });

    applyPushedSnapshot({ status: "starting", revision: 1 });
    expect(managementStore.getState().snapshot?.status).toBe("starting");

    // Transition `starting -> running` arrives while startup busy/starting lock is still held!
    applyPushedSnapshot({ status: "running", revision: 2 });
    expect(managementStore.getState().snapshot?.status).toBe("running");

    // Older revision MUST NOT revert newer state.
    applyPushedSnapshot({ status: "stopped", revision: 1 });
    expect(managementStore.getState().snapshot?.status).toBe("running");
  });

  it("collapses cold-boot duplicate local computer and atomically rebinds active relay selection & router session to desktop:local", () => {
    const relayLocal: Computer = {
      key: "wss://gateway.itool.tech#relay-local-id",
      gateway: "wss://gateway.itool.tech",
      machine: {
        id: "relay-local-id",
        name: "Studio Mac",
        platform: "darwin",
        online: true,
        via: "account",
      },
    };
    const otherRemote: Computer = {
      key: "wss://gateway.itool.tech#remote-other",
      gateway: "wss://gateway.itool.tech",
      machine: {
        id: "remote-other",
        name: "Linux Box",
        platform: "linux",
        online: true,
        via: "account",
      },
    };
    const localComp: Computer = {
      key: DESKTOP_LOCAL,
      gateway: DESKTOP_LOCAL,
      relayId: "relay-local-id",
      machine: {
        id: "local-machine-uuid",
        name: "Studio Mac",
        platform: "darwin",
        online: true,
        via: "paired",
      },
    };

    const opened = new Map<string, ReturnType<typeof makeFakeConnection>>();
    const pool = new ComputerConnections((computer) => {
      const created = makeFakeConnection(computer);
      opened.set(computer.key, created);
      return { connection: created.connection, close: created.close };
    });

    const testEngine = new DesktopEngine({ attachWindowListeners: false });
    const internal = testEngine as unknown as {
      active: boolean;
      identity: { id: string };
      connections: ComputerConnections;
      setLocalComputer: (computer?: Computer) => void;
    };
    internal.active = true;
    internal.identity = { id: "dev-client" };
    internal.connections = pool;

    const router = createRouterStore({
      location: { getHash: () => "", setHash: () => {} },
      initialRoute: { kind: "session", computerKey: relayLocal.key, sessionId: "sess-cold-42" },
    });
    const detachRebind = testEngine.onComputerRebound((fromKey, toKey) => {
      router.getState().rebindComputer(fromKey, toKey);
    });

    try {
      // Cold boot: relay list arrives before local Host socket is ready; user is active on relayLocal session.
      testEngine.state.setState({ computers: [relayLocal, otherRemote] });
      testEngine.select(relayLocal);
      expect(testEngine.state.getState().connection?.computer.key).toBe(relayLocal.key);
      expect(router.getState().activeRoute).toEqual({
        kind: "session",
        computerKey: relayLocal.key,
        sessionId: "sess-cold-42",
      });

      // Local Host finishes booting -> duplicate collapses atomically and active selection + route rebind to desktop:local!
      internal.setLocalComputer(localComp);

      const nextState = testEngine.state.getState();
      expect(nextState.computers.map((c) => c.key)).toEqual([DESKTOP_LOCAL, otherRemote.key]);
      expect(nextState.connection?.computer.key).toBe(DESKTOP_LOCAL);
      expect(opened.get(relayLocal.key)?.close).toHaveBeenCalled();
      expect(router.getState().activeRoute).toEqual({
        kind: "session",
        computerKey: DESKTOP_LOCAL,
        sessionId: "sess-cold-42",
      });
    } finally {
      detachRebind();
      testEngine.stop();
    }
  });

  it("wires createDesktopStorePersistence into openComputer for durable outbox & snapshot persistence", () => {
    const testEngine = new DesktopEngine({ attachWindowListeners: false });
    const internal = testEngine as unknown as {
      active: boolean;
      identity: { id: string; signKey: string; boxKey: string; signSecret: string; boxSecret: string };
      openComputer: (computer: Computer) => { connection: Connection; close: () => void };
    };
    internal.active = true;
    internal.identity = {
      id: "dev-persist",
      signKey: "sign-pub",
      boxKey: "box-pub",
      signSecret: "sign-sec",
      boxSecret: "box-sec",
    };

    const computerKey = "direct:ws://127.0.0.1:9999";
    const computer: Computer = {
      key: computerKey,
      gateway: "direct",
      machine: { id: "m-persist", name: "Persist Box", platform: "darwin", online: true, via: "paired" },
    };

    // Seed an outbox entry before opening the computer; createClientStore must hydrate it via store-persistence!
    saveLocal(STORAGE_KEYS.outbox(computerKey), [
      {
        clientMessageId: "cm-persisted-1",
        sessionId: "sess-p1",
        content: [{ type: "text", text: "queued across restart" }],
        createdAt: 1_700_000_000_000,
      },
    ]);

    vi.stubGlobal(
      "WebSocket",
      class {
        readyState = 0;
        onopen: (() => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onmessage: (() => void) | null = null;
        send() {}
        close() {
          this.readyState = 3;
        }
      } as unknown as typeof WebSocket,
    );

    const { connection, close } = internal.openComputer(computer);
    try {
      expect(connection.store.getState().outbox["cm-persisted-1"]).toEqual({
        sessionId: "sess-p1",
        content: [{ type: "text", text: "queued across restart" }],
      });
      expect(connection.store.getState().views["sess-p1"]?.index["local-cm-persisted-1"]).toBeDefined();
    } finally {
      close();
      testEngine.stop();
    }
  });

  it("renders calm starting state in LocalHostRecovery & SystemHostModal and exposes hostMode switcher in SystemSettingsPage", async () => {
    expect(
      resolveLocalHostPhase({ starting: false, snapshot: { status: "starting" }, problem: undefined }),
    ).toBe("starting");
    expect(
      isLocalHostUnavailable({ starting: false, snapshot: { status: "starting" }, problem: undefined }),
    ).toBe(false);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    const invoked: Array<{ method: string; params: Record<string, unknown> }> = [];
    const prevBridge = window.linkshellDesktop;
    window.linkshellDesktop = {
      shell: "electron",
      platform: "darwin",
      appearance: () => "dark",
      visible: () => true,
      postMessage: vi.fn(),
      invoke: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
        invoked.push({ method, params });
        if (method === "action" && params.name === "set-host-mode") {
          const mode = (params.input as { mode?: "app" | "service" } | undefined)?.mode ?? "app";
          return {
            status: "running",
            revision: 99,
            hostMode: mode,
            serviceInstalled: mode === "service",
            serviceRunning: mode === "service",
            machine: { hostname: "Studio.local", hostVersion: "0.10.136" },
            gateway: { status: "online", devices: [] },
          } satisfies DesktopSnapshot;
        }
        return {};
      }) as never,
    };

    try {
      // 1. LocalHostRecovery renders calm "正在启动本机服务…" without alarming restart button during "starting".
      managementStore.setState({
        starting: false,
        snapshot: { status: "starting", hostMode: "app", serviceInstalled: false, serviceRunning: false },
        problem: undefined,
      });
      act(() => {
        root.render(
          <I18nProvider>
            <LocalHostRecovery computerName="Studio" showConnect />
          </I18nProvider>,
        );
      });
      await flushAsync();
      expect(container.textContent).toContain("正在启动本机服务");
      expect(container.textContent).not.toContain("重启服务");

      // 2. SystemSettingsPage renders hostMode switcher + accurate serviceInstalled/serviceRunning badge and dispatches set-host-mode.
      managementStore.setState({
        starting: false,
        busy: false,
        snapshot: {
          status: "running",
          hostMode: "app",
          serviceInstalled: false,
          serviceRunning: false,
          machine: { hostname: "Studio.local", hostVersion: "0.10.136" },
          gateway: { status: "online", devices: [] },
        },
        about: { version: "0.10.136", standalone: true, home: "/Users/test/.linkshell" },
      });
      act(() => {
        root.render(
          <I18nProvider>
            <SystemSettingsPage />
          </I18nProvider>,
        );
      });
      await flushAsync();
      expect(container.textContent).toContain("随应用运行");
      expect(container.textContent).toContain("24 小时后台常驻服务");
      expect(container.textContent).toContain("未安装系统服务");

      const ok = await setHostMode("service");
      expect(ok).toBe(true);
      expect(invoked).toContainEqual({
        method: "action",
        params: { name: "set-host-mode", input: { mode: "service" } },
      });
      await flushAsync();
      expect(container.textContent).toContain("系统服务运行中");

      // 3. SystemHostModal displays "24h 常驻" badge in service mode and "正在启动" for starting status.
      routerStore.setState({ systemModal: { open: true, page: "overview" } });
      managementStore.setState({
        snapshot: {
          status: "starting",
          hostMode: "service",
          serviceInstalled: true,
          serviceRunning: true,
          machine: { hostname: "Studio.local", hostVersion: "0.10.136" },
          gateway: { status: "online", devices: [] },
        },
      });
      act(() => {
        root.render(
          <I18nProvider>
            <SystemHostModal />
          </I18nProvider>,
        );
      });
      await flushAsync();
      expect(container.textContent).toContain("正在启动");
      expect(container.textContent).toContain("24h 常驻");

      // 4. Switching hostMode from SystemSettingsPage requires explicit confirmation before invoking set-host-mode.
      const prevCount = invoked.length;
      const postedMessages: Record<string, unknown>[] = [];
      window.linkshellDesktop = {
        ...window.linkshellDesktop!,
        postMessage: (msg: Record<string, unknown>) => {
          postedMessages.push(msg);
        },
      };
      routerStore.setState({ systemModal: { open: true, page: "settings" } });
      managementStore.setState({
        busy: false,
        snapshot: {
          revision: 10,
          status: "running",
          hostMode: "app",
          serviceInstalled: false,
          serviceRunning: false,
          machine: { hostname: "Studio.local", hostVersion: "0.10.158" },
          gateway: { status: "online", devices: [] },
        },
      });
      act(() => {
        root.render(
          <I18nProvider>
            <SystemHostModal />
          </I18nProvider>,
        );
      });
      await flushAsync();
      const serviceTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) =>
        el.textContent?.includes("24 小时后台常驻服务"),
      );
      expect(serviceTab).toBeTruthy();
      act(() => {
        serviceTab!.click();
      });
      await flushAsync();
      // Must NOT invoke set-host-mode immediately; confirmation dialog must appear first.
      expect(invoked.length).toBe(prevCount);
      expect(document.body.textContent).toContain("切换为 24 小时后台常驻服务？");

      // 5. External SSE snapshot updating hostMode notifies Electron main process so tray menu stays in sync.
      applyPushedSnapshot({
        revision: 100,
        status: "running",
        hostMode: "service",
        serviceInstalled: true,
        serviceRunning: true,
        machine: { hostname: "Studio.local", hostVersion: "0.10.158" },
        gateway: { status: "online", devices: [] },
      });
      expect(postedMessages).toContainEqual({ action: "hostMode", value: "service" });
    } finally {
      routerStore.getState().closeSystemModal();
      act(() => {
        root.unmount();
      });
      container.remove();
      window.linkshellDesktop = prevBridge;
    }
  });
});
