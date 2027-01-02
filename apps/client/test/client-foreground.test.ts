import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
  const effects: Array<() => void | (() => void)> = [];
  let appStateListener: ((state: string) => void) | undefined;
  let networkPathListener: ((event: { status: string; interface: string; isExpensive: boolean; isConstrained: boolean }) => void) | undefined;
  let presenceWakeListener: ((event: { gateway: string; machineId?: string }) => void) | undefined;
  let linkStatus = "online";
  let selectedComputerValue: Record<string, unknown> | undefined = {
    key: "direct:ws://192.168.1.10:7878",
    kind: "direct",
    url: "ws://192.168.1.10:7878",
    name: "Studio Mac",
  };
  let recoveringHistory: boolean[] = [];
  let initialRecoveryRef = { current: true };
  const linkProbe = vi.fn<(ms?: number) => Promise<boolean>>(() => Promise.resolve(true));
  const linkReconnectNow = vi.fn<(force?: boolean) => void>();
  const linkResumeLatest = vi.fn();
  const reconnectRelays = vi.fn();
  const probeRelays = vi.fn();
  const startRelays = vi.fn();
  const restartLanDiscovery = vi.fn();
  const storeConnect = vi.fn();
  const storeDisconnect = vi.fn();
  const storeFlushSnapshot = vi.fn();
  const storeRefresh = vi.fn(() => Promise.resolve());
  const streamsStart = vi.fn();
  const streamsStop = vi.fn();
  const streamsConnect = vi.fn();
  let capturedStoreOptions: Record<string, unknown> | undefined;

  return {
    effects,
    get appStateListener() {
      return appStateListener;
    },
    set appStateListener(cb: ((state: string) => void) | undefined) {
      appStateListener = cb;
    },
    get networkPathListener() {
      return networkPathListener;
    },
    set networkPathListener(cb: ((event: { status: string; interface: string; isExpensive: boolean; isConstrained: boolean }) => void) | undefined) {
      networkPathListener = cb;
    },
    get presenceWakeListener() {
      return presenceWakeListener;
    },
    set presenceWakeListener(cb: ((event: { gateway: string; machineId?: string }) => void) | undefined) {
      presenceWakeListener = cb;
    },
    get linkStatus() {
      return linkStatus;
    },
    set linkStatus(value: string) {
      linkStatus = value;
    },
    get selectedComputerValue() {
      return selectedComputerValue;
    },
    set selectedComputerValue(value: Record<string, unknown> | undefined) {
      selectedComputerValue = value;
    },
    get recoveringHistory() {
      return recoveringHistory;
    },
    resetRecovering() {
      recoveringHistory = [];
      initialRecoveryRef = { current: true };
    },
    get initialRecoveryRef() {
      return initialRecoveryRef;
    },
    linkProbe,
    linkReconnectNow,
    linkResumeLatest,
    reconnectRelays,
    probeRelays,
    startRelays,
    restartLanDiscovery,
    storeConnect,
    storeDisconnect,
    storeFlushSnapshot,
    storeRefresh,
    streamsStart,
    streamsStop,
    streamsConnect,
    get capturedStoreOptions() {
      return capturedStoreOptions;
    },
    set capturedStoreOptions(opts: Record<string, unknown> | undefined) {
      capturedStoreOptions = opts;
    },
  };
});

vi.mock("react", () => ({
  createContext: () => ({}),
  use: () => null,
  useEffect: (fn: () => void | (() => void)) => harness.effects.push(fn),
  useLayoutEffect: (fn: () => void | (() => void)) => harness.effects.push(fn),
  useMemo: <T>(fn: () => T) => fn(),
  useRef: <T>(initial: T) => (typeof initial === "boolean" ? (harness.initialRecoveryRef as { current: T }) : { current: initial }),
  useState: <T>(initial: T | (() => T)) => {
    const val = typeof initial === "function" ? (initial as () => T)() : initial;
    const setter = vi.fn((next: unknown) => {
      if (typeof next === "boolean") harness.recoveringHistory.push(next);
    });
    return [val, setter];
  },
  useSyncExternalStore: (_sub: unknown, snap: () => unknown) => snap(),
}));
vi.mock("react/jsx-runtime", () => ({
  jsx: (_type: unknown, props: unknown) => props,
  jsxs: (_type: unknown, props: unknown) => props,
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    currentState: "active",
    addEventListener: (_event: string, listener: (state: string) => void) => {
      harness.appStateListener = listener;
      return { remove: vi.fn() };
    },
  },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid-1" }));
vi.mock("zustand", () => ({ useStore: vi.fn() }));
vi.mock("zustand/react/shallow", () => ({ useShallow: <T>(fn: T) => fn }));
vi.mock("@/lib/format", () => ({ setHostHome: vi.fn() }));
vi.mock("../src/lib/session-preferences", () => ({ sessionPreferences: {} }));
vi.mock("../src/lib/secure", () => ({
  readSecret: () => undefined,
  writeSecret: vi.fn(),
  deleteSecret: vi.fn(),
}));
vi.mock("../src/lib/identity", () => ({ deviceIdentity: () => ({ id: "dev-1", signKey: "s", boxKey: "b" }) }));
vi.mock("../src/lib/lan-socket", () => ({ HybridLanGatewaySocket: class {}, LanE2eeSocket: class {} }));
vi.mock("../src/lib/settings", () => ({ DEFAULT_HOST_URL: "ws://127.0.0.1:7878" }));
vi.mock("../src/lib/socket", () => ({
  createSocket: vi.fn(),
  restartLanDiscovery: harness.restartLanDiscovery,
  subscribeNetworkPathChange: (listener: (event: { status: string; interface: string; isExpensive: boolean; isConstrained: boolean }) => void) => {
    harness.networkPathListener = listener;
    return () => {
      if (harness.networkPathListener === listener) harness.networkPathListener = undefined;
    };
  },
}));
vi.mock("../src/lib/session-subscriptions", () => ({ createSessionSubscriptions: () => () => () => {} }));
vi.mock("../src/lib/computer-names", () => ({ syncComputerName: vi.fn() }));
vi.mock("../src/lib/account", () => ({
  setAppBackgrounded: vi.fn(),
  useAccount: { subscribe: () => () => {}, getState: () => ({ session: undefined }) },
}));
vi.mock("../src/lib/computers", () => ({
  accessTokenSecretKey: (key: string) => `linkshell.access.${key}`,
  onRelayPresenceWake: (listener: (event: { gateway: string; machineId?: string }) => void) => {
    harness.presenceWakeListener = listener;
    return () => {
      if (harness.presenceWakeListener === listener) harness.presenceWakeListener = undefined;
    };
  },
  startRelays: harness.startRelays,
  reconnectRelays: harness.reconnectRelays,
  probeRelays: harness.probeRelays,
  relayFor: vi.fn(),
  selectedComputer: () => harness.selectedComputerValue,
  useComputers: Object.assign(
    (selector: (state: { saved: unknown; live: unknown; lanHosts: unknown[]; discovery: Record<string, string> }) => unknown) =>
      selector({ saved: {}, live: {}, lanHosts: [], discovery: {} }),
    { getState: () => ({ addDirect: vi.fn(), select: vi.fn(), saved: { lanUrls: {} } }) },
  ),
}));
vi.mock("@linkshell/client-core", () => ({
  HostImageCache: class {
    peek = () => undefined;
    load = vi.fn();
    clear = vi.fn();
  },
  HostLink: class {
    get status() {
      return harness.linkStatus;
    }
    probe = harness.linkProbe;
    reconnectNow = harness.linkReconnectNow;
    resumeLatest = harness.linkResumeLatest;
    onStatus = () => () => {};
  },
  HostStreams: class {
    start = harness.streamsStart;
    stop = harness.streamsStop;
    connect = harness.streamsConnect;
    onPath = () => () => {};
    path = "relay";
  },
  TunnelSocket: class {},
  createClientStore: (_link: unknown, options: Record<string, unknown>) => {
    harness.capturedStoreOptions = options;
    return {
      getState: () => ({
        status: harness.linkStatus,
        sessions: {},
        machine: undefined,
        connect: harness.storeConnect,
        disconnect: harness.storeDisconnect,
        flushSnapshot: harness.storeFlushSnapshot,
        refresh: harness.storeRefresh,
        openSession: vi.fn(),
        closeSession: vi.fn(),
      }),
      subscribe: () => () => {},
    };
  },
}));

const { outboxStorage } = await import("../src/lib/outbox-db");
const { snapshotStorage } = await import("../src/lib/snapshot-db");
const { ClientProvider, FOREGROUND_PROBE_MS, connectionSignature } = await import("../src/lib/client");

describe("ClientProvider foreground reconnect & outboxStorage wiring", () => {
  let cleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    harness.effects.length = 0;
    harness.appStateListener = undefined;
    harness.networkPathListener = undefined;
    harness.capturedStoreOptions = undefined;
    harness.linkStatus = "online";
    harness.selectedComputerValue = {
      key: "direct:ws://192.168.1.10:7878",
      kind: "direct",
      url: "ws://192.168.1.10:7878",
      name: "Studio Mac",
    };
    harness.resetRecovering();
    harness.linkProbe.mockResolvedValue(true);
  });

  afterEach(() => {
    for (const fn of cleanups) fn();
    cleanups = [];
    vi.useRealTimers();
  });

  function mountProvider() {
    ClientProvider({ children: null });
    cleanups = harness.effects
      .map((effect) => effect())
      .filter((fn): fn is () => void => typeof fn === "function");
  }

  it("wires durable outboxStorage and snapshotStorage per computer into createClientStore", () => {
    mountProvider();
    expect(harness.capturedStoreOptions?.outboxStorage).toBe(outboxStorage);
    expect(harness.capturedStoreOptions?.outboxKey).toBe("direct:ws://192.168.1.10:7878");
    expect(harness.capturedStoreOptions?.snapshotStorage).toBe(snapshotStorage);
    expect(harness.capturedStoreOptions?.snapshotKey).toBe("direct:ws://192.168.1.10:7878");
  });

  it("keeps connectionSignature strictly keyed by computer.key so mDNS lanUrl flapping never tears down connections", () => {
    const base = {
      key: "wss://gateway.itool.tech#mac-1",
      kind: "relay" as const,
      gateway: "wss://gateway.itool.tech",
      machine: { id: "mac-1", name: "Mac", signKey: "s", boxKey: "b", online: true, via: "account" as const },
    };
    expect(connectionSignature(base)).toBe("wss://gateway.itool.tech#mac-1");
    expect(connectionSignature({ ...base, lanUrl: "ws://192.168.1.42:7878", lanE2ee: true })).toBe(
      "wss://gateway.itool.tech#mac-1",
    );
    expect(connectionSignature({ ...base, lanUrl: "ws://10.0.0.5:7878", lanE2ee: false })).toBe(
      "wss://gateway.itool.tech#mac-1",
    );
  });

  it("probes with 1500ms on foreground active when online without tearing down a healthy socket and clears recovering", async () => {
    harness.linkStatus = "online";
    harness.linkProbe.mockResolvedValue(true);
    mountProvider();
    harness.recoveringHistory.length = 0;

    harness.appStateListener?.("background");
    harness.recoveringHistory.length = 0;
    harness.appStateListener?.("active");
    await Promise.resolve();

    expect(harness.linkProbe).toHaveBeenCalledWith(FOREGROUND_PROBE_MS, { reconnect: false });
    expect(harness.probeRelays).toHaveBeenCalledWith(FOREGROUND_PROBE_MS);
    expect(harness.linkReconnectNow).not.toHaveBeenCalled();
    expect(harness.reconnectRelays).not.toHaveBeenCalled();
    expect(harness.streamsConnect).toHaveBeenCalledTimes(1);
    // Probe succeeded -> recovering was set true on resume then cleared immediately to false (not stuck 12s),
    // resumeLatest(false) is reset so future reconnects do not stay stuck in latest-only mode,
    // and sessions are refreshed silently to pick up any desktop state changes missed while suspended.
    expect(harness.recoveringHistory).toEqual([true, false]);
    expect(harness.linkResumeLatest).toHaveBeenCalledTimes(2);
    expect(harness.linkResumeLatest).toHaveBeenLastCalledWith(false);
    expect(harness.storeRefresh).toHaveBeenCalledTimes(1);
  });

  it("force-resets relays before redialing the host tunnel when the foreground probe detects a dead suspended socket", async () => {
    harness.linkStatus = "online";
    harness.linkProbe.mockResolvedValue(false);
    mountProvider();
    const callOrder: string[] = [];
    harness.reconnectRelays.mockImplementation(() => callOrder.push("relays"));
    harness.linkReconnectNow.mockImplementation(() => callOrder.push("link"));

    harness.appStateListener?.("background");
    expect(harness.storeFlushSnapshot).toHaveBeenCalledTimes(1);

    harness.appStateListener?.("active");
    await Promise.resolve();

    expect(harness.linkProbe).toHaveBeenCalledWith(FOREGROUND_PROBE_MS, { reconnect: false });
    expect(harness.reconnectRelays).toHaveBeenCalledWith({ force: true });
    expect(harness.linkReconnectNow).toHaveBeenCalledWith(true);
    expect(callOrder).toEqual(["relays", "link"]);
  });

  it("skips aggressive foreground probe across transient inactive overlays while online", async () => {
    harness.linkStatus = "online";
    mountProvider();
    vi.clearAllMocks();
    harness.recoveringHistory.length = 0;

    // Pulling down Notification Center / Control Center transitions active -> inactive -> active without backgrounding.
    harness.appStateListener?.("inactive");
    harness.appStateListener?.("active");
    await Promise.resolve();

    expect(harness.linkProbe).not.toHaveBeenCalled();
    expect(harness.probeRelays).not.toHaveBeenCalled();
    expect(harness.linkReconnectNow).not.toHaveBeenCalled();
    expect(harness.recoveringHistory).toEqual([]);

    // Actually entering background and returning via inactive -> active still probes as expected.
    harness.appStateListener?.("inactive");
    harness.appStateListener?.("background");
    harness.appStateListener?.("inactive");
    harness.appStateListener?.("active");
    await Promise.resolve();

    expect(harness.linkProbe).toHaveBeenCalledWith(FOREGROUND_PROBE_MS, { reconnect: false });
    expect(harness.probeRelays).toHaveBeenCalledWith(FOREGROUND_PROBE_MS);
  });

  it("forces immediate reconnectNow(true) + reconnectRelays({ force: true }) on foreground active when offline", () => {
    harness.linkStatus = "reconnecting";
    mountProvider();

    harness.appStateListener?.("active");

    expect(harness.linkReconnectNow).toHaveBeenCalledWith(true);
    expect(harness.reconnectRelays).toHaveBeenCalledWith({ force: true });
    expect(harness.linkProbe).not.toHaveBeenCalled();
    expect(harness.streamsConnect).toHaveBeenCalledTimes(1);
  });

  it("does not burn initialRecovery while connection.key is none", () => {
    harness.selectedComputerValue = {
      key: "none",
      kind: "direct",
      url: "",
      name: "LinkShell",
    };
    mountProvider();
    expect(harness.initialRecoveryRef.current).toBe(true);
    expect(harness.recoveringHistory.at(-1)).toBe(false);
  });

  it("reconnects relays, restarts LAN discovery, and forces reconnectNow(true) on Wi-Fi <-> cellular path transitions", () => {
    harness.linkStatus = "online";
    mountProvider();
    vi.clearAllMocks();

    // First satisfied event on wifi -> probes or reconnects cleanly and restarts LAN discovery.
    harness.networkPathListener?.({
      status: "satisfied",
      interface: "wifi",
      isExpensive: false,
      isConstrained: false,
    });
    expect(harness.reconnectRelays).toHaveBeenCalledTimes(1);
    expect(harness.restartLanDiscovery).toHaveBeenCalledTimes(1);
    expect(harness.streamsConnect).toHaveBeenCalledTimes(1);

    // Interface switches from wifi -> cellular: must force reconnectRelays({ force: true }) and reconnectNow(true) immediately.
    vi.clearAllMocks();
    harness.networkPathListener?.({
      status: "satisfied",
      interface: "cellular",
      isExpensive: true,
      isConstrained: false,
    });
    expect(harness.reconnectRelays).toHaveBeenCalledWith({ force: true });
    expect(harness.restartLanDiscovery).toHaveBeenCalledTimes(1);
    expect(harness.linkReconnectNow).toHaveBeenCalledWith(true);
    expect(harness.streamsConnect).toHaveBeenCalledTimes(1);
  });
});
