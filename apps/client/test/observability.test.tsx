import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LumaEyeRNClient, LumaEyeRNConfig } from "@nickname4th/luma-eye/react-native";

const mocks = vi.hoisted(() => {
  const kv = new Map<string, string>();
  const setStringAsync = vi.fn().mockResolvedValue(undefined);
  const storage = {
    getItemSync: vi.fn((key: string) => kv.get(key) ?? null),
    setItemSync: vi.fn((key: string, value: string) => {
      kv.set(key, value);
    }),
    removeItemSync: vi.fn((key: string) => {
      kv.delete(key);
      return true;
    }),
    getItem: vi.fn(async (key: string) => kv.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      kv.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      kv.delete(key);
    }),
  };
  return { kv, setStringAsync, storage };
});

vi.mock("expo-sqlite/kv-store", () => ({
  default: mocks.storage,
}));

vi.mock("expo-clipboard", () => ({
  setStringAsync: mocks.setStringAsync,
}));

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Platform: { OS: "ios", Version: "18.0", select: <T,>(map: { ios?: T; default?: T }) => map.ios ?? map.default },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 0.5 },
  View: "View",
}));

vi.mock("@/components/fixed-text", () => ({
  Text: "Text",
}));

vi.mock("@/theme/colors", () => ({
  colors: {
    background: "#f3f3f7",
    card: "#ffffff",
    separator: "#d9d9e0",
    label: "#101014",
    secondaryLabel: "#4f505b",
    inset: "#f2f2f7",
    danger: "#d92d20",
    accentFill: "#007aff",
    onAccent: "#ffffff",
    fill: "#ececf1",
  },
}));

vi.mock("@/theme/type", () => ({
  mono: "Menlo",
  radius: { panel: 24, control: 12 },
  type: { title3: {}, subhead: {}, footnote: {} },
}));

const {
  captureClientError,
  createExpoKVStorage,
  initObservability,
  isObservabilityEnabled,
  resetObservabilityForTests,
  scrubTelemetryPayload,
  scrubTelemetryString,
} = await import("../src/lib/observability");
const { ErrorBoundary } = await import("../src/components/error-boundary");

function createMockRNClient() {
  const captureError = vi.fn();
  const destroy = vi.fn();
  const client = {
    track: vi.fn(),
    screen: vi.fn(),
    identify: vi.fn(),
    addBreadcrumb: vi.fn(),
    captureError,
    flushFlightRecorder: vi.fn(),
    log: vi.fn(),
    flush: vi.fn(),
    destroy,
    getRingBufferSnapshot: vi.fn(() => []),
    getForegroundTimeMs: vi.fn(() => 0),
    getActorId: vi.fn(() => "rn-actor-1"),
    getSessionId: vi.fn(() => "rn-session-1"),
  } satisfies LumaEyeRNClient;
  return { client, captureError, destroy };
}

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (node && typeof node === "object" && "props" in node) {
    const props = (node as { props?: { children?: unknown } }).props;
    return collectText(props?.children);
  }
  return "";
}

function findElementsByType(node: unknown, targetType: string): ReactElement<Record<string, unknown>>[] {
  const matches: ReactElement<Record<string, unknown>>[] = [];
  const visit = (current: unknown) => {
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    if (!current || typeof current !== "object") return;
    const el = current as ReactElement<Record<string, unknown>>;
    if (el.type === targetType) matches.push(el);
    if (el.props && "children" in el.props) {
      visit(el.props.children);
    }
  };
  visit(node);
  return matches;
}

describe("mobile client observability and ErrorBoundary", () => {
  beforeEach(() => {
    resetObservabilityForTests();
    mocks.kv.clear();
    mocks.setStringAsync.mockClear();
    mocks.storage.getItemSync.mockClear();
    mocks.storage.setItemSync.mockClear();
    mocks.storage.removeItemSync.mockClear();
  });

  afterEach(() => {
    resetObservabilityForTests();
    vi.restoreAllMocks();
  });

  it("stays a zero-telemetry no-op unless BOTH EXPO_PUBLIC_LUMA_EYE_URL and EXPO_PUBLIC_LUMA_EYE_KEY are set", () => {
    const initSdk = vi.fn();
    expect(initObservability({ env: {}, initSdk })).toBeNull();
    expect(initObservability({ env: { EXPO_PUBLIC_LUMA_EYE_URL: "https://eye.example.com" }, initSdk })).toBeNull();
    expect(initObservability({ env: { EXPO_PUBLIC_LUMA_EYE_KEY: "pk_rn_123" }, initSdk })).toBeNull();
    expect(
      initObservability({
        env: { EXPO_PUBLIC_LUMA_EYE_URL: "ftp://eye.example.com", EXPO_PUBLIC_LUMA_EYE_KEY: "pk_rn_123" },
        initSdk,
      }),
    ).toBeNull();

    expect(initSdk).not.toHaveBeenCalled();
    expect(isObservabilityEnabled()).toBe(false);
    expect(() => captureClientError(new Error("silent"))).not.toThrow();
  });

  it("reads direct process.env.EXPO_PUBLIC_* values when options.env is omitted", () => {
    const keys = [
      "EXPO_PUBLIC_LUMA_EYE_URL",
      "EXPO_PUBLIC_LUMA_EYE_KEY",
      "EXPO_PUBLIC_LUMA_EYE_PROJECT",
      "EXPO_PUBLIC_APP_VERSION",
    ] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) delete process.env[k];
      const initSdk = vi.fn();
      expect(initObservability({ initSdk, errorUtils: null })).toBeNull();
      expect(initSdk).not.toHaveBeenCalled();

      process.env.EXPO_PUBLIC_LUMA_EYE_URL = "https://eye.itool.tech";
      process.env.EXPO_PUBLIC_LUMA_EYE_KEY = "pk_mobile_env";
      process.env.EXPO_PUBLIC_LUMA_EYE_PROJECT = "linkshell-mobile";
      process.env.EXPO_PUBLIC_APP_VERSION = "2.9.1";

      const { client } = createMockRNClient();
      const configs: LumaEyeRNConfig[] = [];
      const initialized = initObservability({
        initSdk: (cfg) => {
          configs.push(cfg);
          return client;
        },
        errorUtils: null,
      });
      expect(initialized).toBe(client);
      expect(isObservabilityEnabled()).toBe(true);
      expect(configs).toHaveLength(1);
      expect(configs[0]).toMatchObject({
        endpoint: "https://eye.itool.tech",
        key: "pk_mobile_env",
        project: "linkshell-mobile",
        release: "2.9.1",
        autoErrors: false,
        captureConsoleLogs: false,
      });
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it("wraps expo-sqlite/kv-store with sync & async fallback and isolates storage failures", async () => {
    const syncAdapter = createExpoKVStorage(mocks.storage);
    syncAdapter.setItem("outbox", "payload-1");
    expect(syncAdapter.getItem("outbox")).toBe("payload-1");
    expect(mocks.kv.get("luma-eye:outbox")).toBe("payload-1");
    syncAdapter.removeItem("outbox");
    expect(syncAdapter.getItem("outbox")).toBeNull();

    // Async-only store fallback
    const asyncMap = new Map<string, string>();
    const asyncAdapter = createExpoKVStorage({
      getItem: async (k) => asyncMap.get(k) ?? null,
      setItem: async (k, v) => {
        asyncMap.set(k, v);
      },
      removeItem: async (k) => {
        asyncMap.delete(k);
      },
    });
    await asyncAdapter.setItem("session", "s1");
    expect(await asyncAdapter.getItem("session")).toBe("s1");
    await asyncAdapter.removeItem("session");
    expect(await asyncAdapter.getItem("session")).toBeNull();

    // Failing sync store degrades cleanly to memory fallback
    const failingAdapter = createExpoKVStorage({
      getItemSync: () => {
        throw new Error("sqlite busy");
      },
      setItemSync: () => {
        throw new Error("sqlite busy");
      },
    });
    failingAdapter.setItem("k", "v");
    expect(failingAdapter.getItem("k")).toBe("v");
  });

  it("initializes @nickname4th/luma-eye/react-native with expo-sqlite storage and scrubs payloads", () => {
    const { client, captureError } = createMockRNClient();
    const configs: LumaEyeRNConfig[] = [];
    let registeredHandler: ((error: unknown, isFatal?: boolean) => void) | undefined;
    const prevHandler = vi.fn();

    const initialized = initObservability({
      env: {
        EXPO_PUBLIC_LUMA_EYE_URL: "https://eye.example.com",
        EXPO_PUBLIC_LUMA_EYE_KEY: "pk_mobile_123",
        EXPO_PUBLIC_APP_VERSION: "1.2.3",
      },
      initSdk: (cfg) => {
        configs.push(cfg);
        return client;
      },
      errorUtils: {
        getGlobalHandler: () => prevHandler,
        setGlobalHandler: (handler) => {
          registeredHandler = handler;
        },
      },
    });

    expect(initialized).toBe(client);
    expect(isObservabilityEnabled()).toBe(true);
    expect(configs[0]).toMatchObject({
      endpoint: "https://eye.example.com",
      key: "pk_mobile_123",
      project: "linkshell-mobile",
      release: "1.2.3",
      autoErrors: false,
      captureConsoleLogs: false,
    });
    expect(configs[0]?.storage).toBeDefined();

    // Global ErrorUtils hook scrubs before reporting and chains previous handler
    const grantHex = "b".repeat(64);
    registeredHandler?.(
      new Error(`Crash with Bearer tok_987654321 pushToStartToken=pts_secret grant=${grantHex} /Users/bob/app.ts`),
      true,
    );
    expect(prevHandler).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledTimes(1);
    const [reportedErr] = captureError.mock.calls[0] as [Error];
    expect(reportedErr.message).not.toContain("tok_987654321");
    expect(reportedErr.message).not.toContain("pts_secret");
    expect(reportedErr.message).not.toContain(grantHex);
    expect(reportedErr.message).not.toContain("/Users/bob");

    expect(
      scrubTelemetryPayload({
        prompt: "sensitive prompt",
        token: "secret-tok",
        safe: "https://example.com/#desktop=cap_abc&ticket=t_123",
      }),
    ).toEqual({
      prompt: "[redacted]",
      token: "[redacted]",
      safe: "https://example.com/#desktop=[redacted]&ticket=[redacted]",
    });
    expect(scrubTelemetryString("AIzaSyD1234567890123456789012345")).toBe("[redacted-key]");
  });

  it("ErrorBoundary renders Chinese recovery UI, captures scrubbed errors, copies sanitized summary, and resets", async () => {
    const { client, captureError } = createMockRNClient();
    initObservability({
      env: {
        EXPO_PUBLIC_LUMA_EYE_URL: "https://eye.example.com",
        EXPO_PUBLIC_LUMA_EYE_KEY: "pk_mobile_123",
      },
      initSdk: () => client,
      errorUtils: null,
    });

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onReset = vi.fn();
    const boundary = new ErrorBoundary({ children: "child-ok", source: "root", onReset });

    // Healthy state renders children inside Fragment
    const healthyTree = boundary.render();
    expect(collectText(healthyTree)).toContain("child-ok");

    // Simulate React error lifecycle
    const crashError = new Error(
      "Render failed at /Users/alice/screen.tsx Bearer my-secret-token-value #desktop=cap_xyz",
    );
    const derived = ErrorBoundary.getDerivedStateFromError(crashError);
    boundary.state = { ...boundary.state, ...derived };
    boundary.setState = ((updater: unknown) => {
      const patch =
        typeof updater === "function"
          ? (updater as (prev: typeof boundary.state) => Partial<typeof boundary.state>)(boundary.state)
          : (updater as Partial<typeof boundary.state>);
      boundary.state = { ...boundary.state, ...patch };
    }) as typeof boundary.setState;

    boundary.componentDidCatch(crashError, { componentStack: "\n    at SessionScreen (/Users/alice/app.tsx:42)" });
    expect(errSpy).toHaveBeenCalled();
    expect(captureError).toHaveBeenCalledTimes(1);
    const [reported] = captureError.mock.calls[0] as [Error];
    expect(reported.message).not.toContain("/Users/alice");
    expect(reported.message).not.toContain("my-secret-token-value");
    expect(reported.message).not.toContain("cap_xyz");

    const fallbackTree = boundary.render();
    const text = collectText(fallbackTree);
    expect(text).toContain("界面遇到意外错误");
    expect(text).toContain("重新加载");
    expect(text).toContain("复制错误摘要");
    expect(text).not.toContain("my-secret-token-value");
    expect(text).not.toContain("cap_xyz");
    expect(text).not.toContain("/Users/alice");

    const pressables = findElementsByType(fallbackTree, "Pressable");
    expect(pressables).toHaveLength(2);

    // Copy sanitized crash summary
    await boundary.handleCopySummary();
    expect(mocks.setStringAsync).toHaveBeenCalledTimes(1);
    const copied = mocks.setStringAsync.mock.calls[0]![0] as string;
    expect(copied).toContain("LinkShell Mobile Crash Summary");
    expect(copied).not.toContain("my-secret-token-value");
    expect(copied).not.toContain("cap_xyz");
    expect(copied).not.toContain("/Users/alice");

    // Reload button resets boundary state
    (pressables[0]!.props.onPress as () => void)();
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(boundary.state.error).toBeNull();
    expect(boundary.state.resetCount).toBe(1);
  });
});
