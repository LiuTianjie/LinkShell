import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface NativeRegistration { activityId: string; computerKey: string; token: string }
interface NativeActivityInfo {
  activityId: string;
  computerKey: string;
  computerName: string;
  token?: string;
  remoteReady: boolean;
  createdAt: number;
  activityState: "active" | "stale" | "dismissed" | "ended";
}
interface SavedRegistration extends NativeRegistration {
  grant: string;
  owner: string;
  serviceUrl?: string;
  expiresAt?: number;
  registeredAt?: number;
  pendingHostSubscribe?: boolean;
  ended?: boolean;
}
interface SavedBundleState {
  schema?: number;
  deviceId?: string;
  records: SavedRegistration[];
  pushToStartAuth?: {
    deviceId: string;
    token: string;
    grant: string;
    owner: string;
    serviceUrl: string;
    expiresAt?: number;
    registeredAt?: number;
  };
  pushToStartHosts?: Record<string, { token: string; grantHash: string; expiresAt: number; syncedAt: number }>;
}
interface FakeTransientLink {
  url: string;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  call: ReturnType<typeof vi.fn>;
}
interface MockRelayComputer {
  key: string;
  kind: "relay";
  gateway: string;
  machine: { id: string; name: string; signKey: string; boxKey: string; online: boolean };
}
const harness = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  owner: "owner-1" as string | undefined,
  online: true,
  available: true,
  appState: "active",
  computerKey: "computer-1",
  serviceUrl: "https://push.itool.tech",
  saved: undefined as SavedBundleState | null | undefined,
  native: { activityId: "activity-1", computerKey: "computer-1", token: "ab".repeat(32) },
  listedActivities: [] as NativeActivityInfo[],
  knownComputers: [] as MockRelayComputer[],
  relayStatus: {} as Record<string, string>,
  pushToStartToken: null as string | null,
  onToken: undefined as undefined | ((event: { activityId?: string; ended?: boolean }) => void),
  onPushToStart: undefined as undefined | (() => void),
  onAppState: undefined as undefined | ((state: string) => void),
  onOnline: undefined as undefined | (() => void),
  getNative: vi.fn(), ready: vi.fn(), end: vi.fn(), call: vi.fn(), token: vi.fn(),
  endById: vi.fn(), listNative: vi.fn(), createReplacement: vi.fn(), releaseBgTask: vi.fn(),
  setNativePtsAuth: vi.fn(),
  probe: vi.fn(),
  isAvailable: vi.fn(),
  transientLinks: [] as FakeTransientLink[],
  transientCall: vi.fn<(url: string, method: string, params: unknown) => Promise<unknown>>(),
  reconnectNow: vi.fn(), reconnectRelays: vi.fn(),
  randomFill: 7,
}));
vi.mock("react", () => ({ useEffect: (effect: () => void | (() => void)) => harness.effects.push(effect) }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    get currentState() { return harness.appState; },
    addEventListener: (_name: string, callback: (state: string) => void) => {
      harness.onAppState = callback;
      return { remove: () => { harness.onAppState = undefined; } };
    },
  },
}));
vi.mock("expo-crypto", () => ({
  getRandomBytes: (count: number) => new Uint8Array(count).fill(harness.randomFill),
}));
vi.mock("@linkshell/client-core", () => ({
  HostLink: class {
    url: string;
    start = vi.fn();
    stop = vi.fn();
    call = vi.fn((method: string, params: unknown) => harness.transientCall(this.url, method, params));
    constructor(options: { url: string }) {
      this.url = options.url;
      harness.transientLinks.push(this);
    }
  },
  TunnelSocket: class {},
}));
vi.mock("../modules/link-layout", () => ({
  get liveActivityPushURL() { return harness.serviceUrl; },
  isNativeLiveActivityAvailable: harness.isAvailable,
  getNativeLiveActivityRegistrations: harness.getNative,
  getNativeLiveActivityPushToStartToken: async () => harness.pushToStartToken,
  setNativeLiveActivityPushToStartAuth: harness.setNativePtsAuth,
  setNativeLiveActivityPushReady: harness.ready,
  listNativeLiveActivities: harness.listNative,
  createReplacementNativeLiveActivity: harness.createReplacement,
  endNativeLiveActivityById: harness.endById,
  releaseNativeLiveActivityRegistrationTask: harness.releaseBgTask,
  endNativeLiveActivity: harness.end,
  subscribeNativeLiveActivityTokens: (callback: typeof harness.onToken) => {
    harness.onToken = callback;
    return () => { harness.onToken = undefined; };
  },
  subscribeNativeLiveActivityPushToStartToken: (callback: () => void) => {
    harness.onPushToStart = callback;
    return () => { harness.onPushToStart = undefined; };
  },
}));
vi.mock("../src/lib/secure", () => ({
  readSecret: () => harness.saved,
  writeSecret: (_key: string, record: SavedBundleState | null) => { harness.saved = structuredClone(record); },
  deleteSecret: async () => { harness.saved = undefined; },
}));
vi.mock("../src/lib/account", () => {
  const state = () => ({ session: harness.owner ? { userId: harness.owner } : undefined, token: harness.token });
  return { useAccount: Object.assign((select: (value: ReturnType<typeof state>) => unknown) => select(state()), { getState: state }) };
});
vi.mock("../src/lib/computers", () => ({
  reconnectRelays: harness.reconnectRelays,
  relayFor: () => ({ status: "online", reconnectNow: vi.fn() }),
  listComputers: () => harness.knownComputers,
  useComputers: {
    getState: () => ({ saved: { relay: [], direct: [] }, live: {}, relayStatus: harness.relayStatus }),
    subscribe: () => () => {},
  },
}));
vi.mock("../src/lib/socket", () => ({
  createSocket: vi.fn(),
}));
vi.mock("../src/lib/identity", () => ({
  deviceIdentity: vi.fn(() => ({ id: "dev-1" })),
}));
vi.mock("../src/lib/client", () => ({
  accessToken: () => ({ load: () => undefined, save: vi.fn() }),
  useConnection: () => ({ computer: { key: harness.computerKey }, link: {
    call: harness.call, reconnectNow: harness.reconnectNow, probe: harness.probe, get status() { return harness.online ? "online" : "reconnecting"; },
    onOnline: (callback: () => void) => { harness.onOnline = callback; return () => { harness.onOnline = undefined; }; },
  } }),
  useClient: (select: (state: { status: string }) => unknown) => select({ status: harness.online ? "online" : "offline" }),
}));
const {
  useLiveActivityPush,
  useLiveActivityStatus,
  migrateSavedRegistrations,
  hashGrant,
  ACTIVITY_ROTATE_AGE_MS,
  TRANSIENT_TUNNEL_TIMEOUT_MS,
} = await import("../src/lib/live-activity-push");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const registered = () => Response.json({ activityId: harness.native.activityId, expiresAt: Date.now() + 3_600_000 });
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("ActivityKit registration handoff", () => {
  let cleanup: (() => void) | undefined;
  const request = vi.fn<typeof fetch>();
  const mount = () => {
    cleanup?.();
    harness.effects = [];
    useLiveActivityPush();
    cleanup = harness.effects[0]() || undefined;
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    harness.owner = "owner-1"; harness.online = true; harness.available = true; harness.appState = "active";
    harness.computerKey = "computer-1";
    harness.serviceUrl = "https://push.itool.tech"; harness.saved = undefined;
    harness.native = { activityId: "activity-1", computerKey: "computer-1", token: "ab".repeat(32) };
    harness.listedActivities = [];
    harness.knownComputers = [];
    harness.relayStatus = {};
    harness.transientLinks = [];
    harness.randomFill = 7;
    harness.pushToStartToken = null;
    harness.onToken = undefined; harness.onPushToStart = undefined; harness.onAppState = undefined;
    harness.isAvailable.mockImplementation(async () => harness.available);
    harness.getNative.mockImplementation(async () => [{ ...harness.native }]);
    harness.listNative.mockImplementation(async () => harness.listedActivities);
    harness.createReplacement.mockResolvedValue(null);
    harness.endById.mockResolvedValue(undefined);
    harness.releaseBgTask.mockResolvedValue(undefined);
    harness.setNativePtsAuth.mockResolvedValue(undefined);
    harness.probe.mockResolvedValue(true);
    harness.transientCall.mockResolvedValue({ ok: true });
    harness.token.mockResolvedValue("account-access-token");
    harness.call.mockResolvedValue({ ok: true });
    harness.ready.mockResolvedValue(true);
    harness.end.mockResolvedValue(undefined);
    request.mockImplementation(async (url, init) => {
      if (init?.method === "PUT") {
        const match = String(url).match(/\/v1\/activities\/([^/]+)$/);
        if (match) return Response.json({ activityId: match[1], expiresAt: Date.now() + 3_600_000 });
        return Response.json({ expiresAt: Date.now() + 24 * 3_600_000 });
      }
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", request);
  });
  afterEach(() => {
    cleanup?.(); cleanup = undefined;
    vi.unstubAllGlobals(); vi.useRealTimers();
  });

  it("hands only a scoped grant to the host and waits for its acknowledgement", async () => {
    const host = deferred<{ ok: boolean }>();
    harness.call.mockReturnValueOnce(host.promise);
    mount(); await settle();
    expect(request).toHaveBeenCalledWith("https://push.itool.tech/v1/activities/activity-1", expect.objectContaining({
      method: "PUT", headers: { Authorization: "Bearer account-access-token", "content-type": "application/json" },
    }));
    const [method, subscription] = harness.call.mock.calls[0];
    expect(method).toBe("liveActivities.subscribe");
    expect(subscription).toMatchObject({ activityId: "activity-1", computerKey: "computer-1", grant: "07".repeat(32) });
    expect(subscription).not.toHaveProperty("token");
    expect(harness.ready).not.toHaveBeenCalled();
    host.resolve({ ok: true }); await settle();
    expect(harness.ready).toHaveBeenCalledWith("activity-1");
  });

  it("does not register an activity belonging to another computer", async () => {
    harness.native.computerKey = "other-computer";
    mount(); await settle();
    expect(request).not.toHaveBeenCalled();
    expect(harness.call).not.toHaveBeenCalled();
    expect(harness.ready).not.toHaveBeenCalled();
  });

  it("re-registers a rotated ActivityKit token using the same grant", async () => {
    mount(); await settle();
    const grant = harness.saved?.records[0]?.grant;
    harness.native.token = "cd".repeat(32);
    harness.onToken?.({ activityId: "activity-1" }); await settle();
    expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(2);
    expect(JSON.parse(request.mock.calls[1][1]!.body as string)).toMatchObject({
      token: "cd".repeat(32),
      grant,
      computerKey: "computer-1",
      deviceId: expect.stringMatching(/^ios-/),
    });
    expect(harness.call).toHaveBeenCalledTimes(2);
    expect(harness.ready).toHaveBeenCalledTimes(2);
  });

  it("does not treat a failed token rotation as registered on the next retry", async () => {
    mount(); await settle();
    harness.native.token = "cd".repeat(32);
    request.mockResolvedValueOnce(new Response(null, { status: 503 }));
    harness.onToken?.({ activityId: "activity-1" }); await settle();
    expect(harness.call).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(3);
    expect(harness.call).toHaveBeenCalledTimes(2);
  });

  it("preserves an in-flight service registration across a socket reconnect", async () => {
    const registration = deferred<Response>();
    request.mockImplementationOnce(() => registration.promise);
    mount(); await settle();
    harness.online = false;
    harness.online = true; harness.onOnline?.();
    registration.resolve(registered()); await settle();
    expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
    expect(harness.ready).toHaveBeenCalledWith("activity-1");
  });

  it("revalidates a server registration after returning to the foreground", async () => {
    mount(); await settle();
    harness.onAppState?.("active"); await settle();
    expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(2);
    expect(harness.call).toHaveBeenCalledTimes(2);
  });

  it("retries a failed foreground validation before handing the grant to Host", async () => {
    mount(); await settle();
    request.mockResolvedValueOnce(new Response(null, { status: 503 }));
    harness.onAppState?.("active"); await settle();
    expect(harness.call).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(3);
    expect(harness.call).toHaveBeenCalledTimes(2);
  });

  it("ignores an ended activity even when its native lookup finishes late", async () => {
    const native = deferred<NativeRegistration[]>();
    harness.getNative.mockReturnValueOnce(native.promise);
    mount();
    harness.onToken?.({ activityId: "activity-1", ended: true });
    native.resolve([harness.native]); await settle();
    expect(request).not.toHaveBeenCalled();
    expect(harness.call).not.toHaveBeenCalled();
    expect(harness.ready).not.toHaveBeenCalled();
  });

  it("revokes an ended activity while registration is in flight and prunes it from Keychain", async () => {
    const registration = deferred<Response>();
    request.mockImplementationOnce(() => registration.promise);
    mount(); await settle();
    harness.onToken?.({ activityId: "activity-1", ended: true });
    registration.resolve(registered()); await settle();
    expect(harness.saved?.records.find((record) => record.activityId === "activity-1")).toBeUndefined();
    expect(request.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true);
    expect(harness.call.mock.calls.some(([method]) => method === "liveActivities.subscribe")).toBe(false);
    expect(harness.ready).not.toHaveBeenCalled();
  });

  it("does not mark the activity ready after it ends during host handoff", async () => {
    const host = deferred<{ ok: boolean }>();
    harness.call.mockReturnValueOnce(host.promise);
    mount(); await settle();
    harness.onToken?.({ activityId: "activity-1", ended: true });
    host.resolve({ ok: true }); await settle();
    expect(harness.ready).not.toHaveBeenCalled();
    expect(harness.call).toHaveBeenCalledWith("liveActivities.unsubscribe", { activityId: "activity-1" });
  });

  it("cannot restore a registration after the account signs out", async () => {
    const registration = deferred<Response>();
    request.mockImplementationOnce(() => registration.promise);
    mount(); await settle();
    harness.owner = undefined; mount();
    registration.resolve(registered()); await settle();
    expect(harness.saved).toBeFalsy();
    expect(harness.end).toHaveBeenCalledOnce();
    expect(harness.call.mock.calls.some(([method]) => method === "liveActivities.subscribe")).toBe(false);
    expect(harness.ready).not.toHaveBeenCalled();
  });

  it("leaves public builds independent of the service", async () => {
    harness.serviceUrl = "";
    mount(); await settle();
    expect(harness.getNative).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(harness.onToken).toBeUndefined();
  });

  it("retries a lost Host handoff without repeating account registration", async () => {
    harness.call.mockRejectedValueOnce(new Error("socket disconnected"));
    mount(); await settle();
    expect(harness.ready).not.toHaveBeenCalled();
    harness.onOnline?.(); await settle();
    expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
    expect(harness.call).toHaveBeenCalledTimes(2);
    expect(harness.ready).toHaveBeenCalledWith("activity-1");
  });

  it("repairs a missing Host subscription while the same native activity remains open", async () => {
    mount(); await settle();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(harness.call).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
  });

  it("preserves computer A while registering B and hands each grant only to its own host", async () => {
    mount(); await settle();
    const first = { ...harness.native };
    harness.computerKey = "computer-2";
    harness.native = { activityId: "activity-2", computerKey: "computer-2", token: "cd".repeat(32) };
    harness.getNative.mockImplementation(async () => [first, harness.native]);
    mount(); await settle();
    expect(harness.saved?.records.map((record) => record.activityId).sort()).toEqual(["activity-1", "activity-2"]);
    expect(request.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
    expect(harness.call.mock.calls.filter(([method]) => method === "liveActivities.subscribe").map(([, data]) => data.computerKey)).toEqual(["computer-1", "computer-2"]);
    expect(harness.end).not.toHaveBeenCalled();
  });

  it("continues registering B when background A's token refresh throws", async () => {
    mount(); await settle();
    const first = { ...harness.native, token: "ef".repeat(32) };
    harness.computerKey = "computer-2";
    harness.native = { activityId: "activity-2", computerKey: "computer-2", token: "cd".repeat(32) };
    harness.getNative.mockImplementation(async () => [first, harness.native]);
    request.mockRejectedValueOnce(new Error("network unavailable"));
    mount(); await settle();
    expect(harness.saved?.records.find((record) => record.activityId === "activity-2")).toBeDefined();
    expect(harness.ready).toHaveBeenCalledWith("activity-2");
  });

  it("rotates a background computer's token without forwarding its grant to the current host", async () => {
    mount(); await settle();
    const grant = harness.saved?.records[0]?.grant;
    harness.computerKey = "computer-2";
    harness.native.token = "cd".repeat(32);
    mount(); await settle();
    expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(2);
    expect(harness.saved?.records[0]?.grant).toBe(grant);
    expect(harness.call).toHaveBeenCalledTimes(1);
  });

  it("ending a background activity cannot revoke the foreground computer's registration", async () => {
    mount(); await settle();
    const first = { ...harness.native };
    harness.computerKey = "computer-2";
    harness.native = { activityId: "activity-2", computerKey: "computer-2", token: "cd".repeat(32) };
    harness.getNative.mockImplementation(async () => [first, harness.native]);
    mount(); await settle();
    harness.onToken?.({ activityId: "activity-1", ended: true }); await settle();
    expect(harness.saved?.records.find((record) => record.activityId === "activity-2")?.ended).not.toBe(true);
    expect(harness.call.mock.calls.filter(([method]) => method === "liveActivities.unsubscribe")).toHaveLength(0);
    expect(request.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([url]) => url)).toEqual(["https://push.itool.tech/v1/activities/activity-1"]);
  });

  it("signing out revokes all computers, not only the selected one", async () => {
    mount(); await settle();
    const first = { ...harness.native };
    harness.computerKey = "computer-2";
    harness.native = { activityId: "activity-2", computerKey: "computer-2", token: "cd".repeat(32) };
    harness.getNative.mockImplementation(async () => [first, harness.native]);
    mount(); await settle();
    harness.owner = undefined; mount(); await settle();
    expect(harness.saved).toBeNull();
    expect(request.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(2);
    expect(harness.end).toHaveBeenCalledOnce();
  });

  it("skips remote APNs push registration for QR-paired non-account users without ending local Live Activities", async () => {
    harness.owner = undefined;
    harness.saved = undefined;
    mount();
    await settle();
    expect(harness.end).not.toHaveBeenCalled();
    expect(harness.getNative).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(harness.call).not.toHaveBeenCalled();
  });

  it("registers iOS 17.2+ pushToStartToken with push service and hands it off to Host", async () => {
    harness.getNative.mockImplementation(async () => []);
    harness.pushToStartToken = "fe".repeat(32);
    mount(); await settle();
    expect(request).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/push\.itool\.tech\/v1\/push-to-start\/ios-/),
      expect.objectContaining({
        method: "PUT",
        headers: { Authorization: "Bearer account-access-token", "content-type": "application/json" },
      }),
    );
    expect(harness.call).toHaveBeenCalledWith(
      "liveActivities.registerPushToStart",
      expect.objectContaining({
        pushToStartToken: "fe".repeat(32),
        platform: "ios",
        serviceUrl: "https://push.itool.tech",
        grant: "07".repeat(32),
        computerKey: "computer-1",
      }),
    );

    harness.pushToStartToken = "dc".repeat(32);
    harness.onPushToStart?.();
    await settle();
    expect(harness.call).toHaveBeenLastCalledWith(
      "liveActivities.registerPushToStart",
      expect.objectContaining({
        pushToStartToken: "dc".repeat(32),
        computerKey: "computer-1",
      }),
    );
  });

  it("ending activity #1 NEVER revokes or cancels an in-flight registration for activity #2", async () => {
    const activity1 = { activityId: "activity-1", computerKey: "computer-1", token: "ab".repeat(32) };
    const activity2 = { activityId: "activity-2", computerKey: "computer-1", token: "cd".repeat(32) };
    harness.saved = {
      records: [{ ...activity1, grant: "11".repeat(32), owner: "owner-1", serviceUrl: "https://push.itool.tech", expiresAt: Date.now() + 3_600_000, registeredAt: Date.now() } as SavedRegistration & { serviceUrl: string; expiresAt: number; registeredAt: number }],
    };
    harness.getNative.mockImplementation(async () => [activity2]);
    const put2 = deferred<Response>();
    request.mockImplementation(async (url, init) => {
      if (String(url).endsWith("/activity-2") && init?.method === "PUT") return put2.promise;
      return new Response(null, { status: 204 });
    });

    mount();
    await settle();
    // While PUT for activity-2 is still in flight, native reconciliation ends stale activity-1.
    harness.onToken?.({ activityId: "activity-1", ended: true });
    put2.resolve(Response.json({ activityId: "activity-2", expiresAt: Date.now() + 3_600_000 }));
    await settle();

    // Activity-2 MUST NOT have been revoked; it must complete subscribe + pushReady cleanly.
    expect(request.mock.calls.filter(([url, init]) => String(url).endsWith("/activity-2") && init?.method === "DELETE")).toHaveLength(0);
    expect(request.mock.calls.filter(([url, init]) => String(url).endsWith("/activity-1") && init?.method === "DELETE")).toHaveLength(1);
    expect(harness.call).toHaveBeenCalledWith(
      "liveActivities.subscribe",
      expect.objectContaining({ activityId: "activity-2", computerKey: "computer-1" }),
    );
    expect(harness.ready).toHaveBeenCalledWith("activity-2");
    expect(harness.saved?.records.map((r) => r.activityId)).toEqual(["activity-2"]);
  });

  it("prunes legacy ended:true and expired records from SecureStore on startup", async () => {
    harness.saved = {
      records: [
        { activityId: "legacy-ended", computerKey: "computer-1", token: "aa".repeat(32), grant: "1".repeat(64), owner: "owner-1", ended: true },
        { activityId: "legacy-expired", computerKey: "computer-1", token: "bb".repeat(32), grant: "2".repeat(64), owner: "owner-1", expiresAt: Date.now() - 1000 } as SavedRegistration & { expiresAt: number },
      ],
    };
    harness.getNative.mockImplementation(async () => []);
    mount();
    await settle();
    expect(harness.saved?.records).toEqual([]);
  });

  it("falls back to { token, grant } when an older push service returns HTTP 400", async () => {
    request
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "invalid_registration" }), { status: 400 }))
      .mockResolvedValueOnce(registered());
    mount();
    await settle();
    const puts = request.mock.calls.filter(([, init]) => init?.method === "PUT");
    expect(puts).toHaveLength(2);
    expect(JSON.parse(puts[1]![1]!.body as string)).toEqual({
      token: harness.native.token,
      grant: "07".repeat(32),
    });
    expect(harness.ready).toHaveBeenCalledWith("activity-1");
  });

  it("wakes relay + host link and pre-registers a push-to-start activity arriving while offline, then hands off on online", async () => {
    harness.online = false;
    mount();
    await settle();

    // Must immediately try to wake the E2E link AND pre-register the new activity token with push.itool.tech.
    expect(harness.reconnectRelays).toHaveBeenCalled();
    expect(harness.reconnectNow).toHaveBeenCalled();
    expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
    expect(harness.call).not.toHaveBeenCalled();
    expect(harness.ready).not.toHaveBeenCalled();

    // As soon as the link reconnects, Host handoff completes without repeating PUT.
    harness.online = true;
    harness.onOnline?.();
    await settle();
    expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
    expect(harness.call).toHaveBeenCalledWith(
      "liveActivities.subscribe",
      expect.objectContaining({ activityId: "activity-1", computerKey: "computer-1" }),
    );
    expect(harness.ready).toHaveBeenCalledWith("activity-1");
  });

  it("migrates legacy schema v1 Keychain bundle seamlessly to schema v2 without rotating pushToStart grant", () => {
    const now = Date.now();
    const migrated = migrateSavedRegistrations({
      deviceId: "ios-legacy-1",
      records: [],
      pushToStart: {
        deviceId: "ios-legacy-1",
        token: "fe".repeat(32),
        grant: "aa".repeat(32),
        owner: "owner-1",
        serviceUrl: "https://push.itool.tech",
        computerKey: "mac-a",
        expiresAt: now + 3_600_000,
        registeredAt: now - 10_000,
      },
    });
    expect(migrated.schema).toBe(2);
    expect(migrated.deviceId).toBe("ios-legacy-1");
    expect(migrated.pushToStartAuth).toEqual({
      deviceId: "ios-legacy-1",
      token: "fe".repeat(32),
      grant: "aa".repeat(32),
      owner: "owner-1",
      serviceUrl: "https://push.itool.tech",
      expiresAt: now + 3_600_000,
      registeredAt: now - 10_000,
    });
    expect(migrated.pushToStartHosts["mac-a"]).toEqual({
      token: "fe".repeat(32),
      grantHash: hashGrant("aa".repeat(32)),
      expiresAt: now + 3_600_000,
      syncedAt: now - 10_000,
    });
  });

  it("preserves device-scoped pushToStart grant across computer switches, fans out to all online computers, and re-syncs onOnline when stale (>5m)", async () => {
    harness.getNative.mockImplementation(async () => []);
    harness.pushToStartToken = "fe".repeat(32);
    harness.relayStatus = { "wss://gateway.itool.tech": "online" };
    harness.knownComputers = [
      { key: "computer-1", kind: "relay", gateway: "wss://gateway.itool.tech", machine: { id: "m1", name: "Mac 1", signKey: "s1", boxKey: "b1", online: true } },
      { key: "computer-2", kind: "relay", gateway: "wss://gateway.itool.tech", machine: { id: "m2", name: "Mac 2", signKey: "s2", boxKey: "b2", online: true } },
      { key: "computer-3", kind: "relay", gateway: "wss://gateway.itool.tech", machine: { id: "m3", name: "Mac 3", signKey: "s3", boxKey: "b3", online: true } },
    ];

    mount(); await settle();
    const initialGrant = harness.saved?.pushToStartAuth?.grant;
    expect(initialGrant).toBe("07".repeat(32));
    // Selected computer-1 got registerPushToStart on primary link; computer-2 and computer-3 got fan-out via transient tunnels!
    expect(harness.call).toHaveBeenCalledWith("liveActivities.registerPushToStart", expect.objectContaining({
      computerKey: "computer-1",
      grant: initialGrant,
    }));
    const fanoutCalls = harness.transientCall.mock.calls.filter(([, method]) => method === "liveActivities.registerPushToStart");
    expect(fanoutCalls.map(([, , params]) => (params as { computerKey: string }).computerKey).sort()).toEqual([
      "computer-2",
      "computer-3",
    ]);
    for (const [, , params] of fanoutCalls) {
      expect((params as { grant: string }).grant).toBe(initialGrant);
    }
    expect(Object.keys(harness.saved?.pushToStartHosts ?? {}).sort()).toEqual(["computer-1", "computer-2", "computer-3"]);
    expect(useLiveActivityStatus.getState()).toMatchObject({
      status: "push_to_start_ready",
      pushToStartComputers: 3,
    });

    // Switch selected computer to computer-2 with a different RNG fill -> MUST NOT rotate grant or re-PUT!
    harness.randomFill = 9;
    harness.computerKey = "computer-2";
    const putsBeforeSwitch = request.mock.calls.filter(([url, init]) => String(url).includes("/v1/push-to-start/") && init?.method === "PUT").length;
    mount(); await settle();
    expect(harness.saved?.pushToStartAuth?.grant).toBe(initialGrant);
    expect(request.mock.calls.filter(([url, init]) => String(url).includes("/v1/push-to-start/") && init?.method === "PUT")).toHaveLength(putsBeforeSwitch);

    // onOnline after 6 minutes (> 5m resync window) MUST re-sync registerPushToStart with the same grant.
    harness.call.mockClear();
    vi.advanceTimersByTime(6 * 60_000);
    harness.onOnline?.();
    await settle();
    expect(harness.call).toHaveBeenCalledWith("liveActivities.registerPushToStart", expect.objectContaining({
      computerKey: "computer-2",
      grant: initialGrant,
    }));
  });

  it("never treats HTTP 404 on PUT /v1/push-to-start/:deviceId as success", async () => {
    harness.getNative.mockImplementation(async () => []);
    harness.pushToStartToken = "fe".repeat(32);
    request.mockImplementation(async () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }));

    mount(); await settle();
    expect(harness.call).not.toHaveBeenCalledWith("liveActivities.registerPushToStart", expect.anything());
    expect(harness.saved?.pushToStartAuth?.registeredAt).toBeUndefined();
    expect(harness.saved?.pushToStartHosts).toEqual({});
    expect(useLiveActivityStatus.getState().status).toBe("error");
  });

  it("subscribes non-selected computer push-to-start via bounded 12s transient tunnel and marks setNativeLiveActivityPushReady", async () => {
    harness.computerKey = "mac-b";
    harness.native = { activityId: "pts-from-mac-a", computerKey: "mac-a", token: "ee".repeat(32) };
    harness.knownComputers = [
      { key: "mac-a", kind: "relay", gateway: "wss://gateway.itool.tech", machine: { id: "ma", name: "Mac A", signKey: "sa", boxKey: "ba", online: true } },
      { key: "mac-b", kind: "relay", gateway: "wss://gateway.itool.tech", machine: { id: "mb", name: "Mac B", signKey: "sb", boxKey: "bb", online: true } },
    ];

    mount(); await settle();
    // Registered token with push.itool.tech
    expect(request).toHaveBeenCalledWith("https://push.itool.tech/v1/activities/pts-from-mac-a", expect.objectContaining({ method: "PUT" }));
    // Did NOT subscribe on mac-b's link; opened transient tunnel to mac-a instead!
    expect(harness.call).not.toHaveBeenCalledWith("liveActivities.subscribe", expect.anything());
    expect(harness.transientCall).toHaveBeenCalledWith(
      "mac-a",
      "liveActivities.subscribe",
      expect.objectContaining({ activityId: "pts-from-mac-a", computerKey: "mac-a" }),
    );
    // CRITICAL (#13 #2): MUST mark native push ready and cleanly stop the transient link.
    expect(harness.ready).toHaveBeenCalledWith("pts-from-mac-a");
    expect(harness.transientLinks[0]?.stop).toHaveBeenCalled();
    expect(harness.saved?.records.find((r) => r.activityId === "pts-from-mac-a")?.pendingHostSubscribe).toBe(false);
  });

  it("releases native background task and keeps pendingHostSubscribe=true when non-selected transient tunnel times out after 12s", async () => {
    harness.computerKey = "mac-b";
    harness.native = { activityId: "pts-timeout-a", computerKey: "mac-a", token: "dd".repeat(32) };
    harness.knownComputers = [
      { key: "mac-a", kind: "relay", gateway: "wss://gateway.itool.tech", machine: { id: "ma", name: "Mac A", signKey: "sa", boxKey: "ba", online: true } },
    ];
    // Transient call hangs forever -> must time out at 12s!
    harness.transientCall.mockImplementation(() => new Promise(() => {}));

    mount();
    await settle();
    await vi.advanceTimersByTimeAsync(TRANSIENT_TUNNEL_TIMEOUT_MS + 10);

    expect(harness.ready).not.toHaveBeenCalledWith("pts-timeout-a");
    expect(harness.releaseBgTask).toHaveBeenCalledWith("pts-timeout-a");
    expect(harness.transientLinks[0]?.stop).toHaveBeenCalled();
    expect(harness.saved?.records.find((r) => r.activityId === "pts-timeout-a")?.pendingHostSubscribe).toBe(true);
  });

  it("atomically rotates active activities >= 7h old on foreground resume (create -> register -> subscribe -> ready -> end old)", async () => {
    const now = Date.now();
    harness.getNative.mockImplementation(async () => []);
    harness.listedActivities = [
      {
        activityId: "act-old-7h",
        computerKey: "computer-1",
        computerName: "Mac",
        token: "aa".repeat(32),
        remoteReady: true,
        createdAt: now - ACTIVITY_ROTATE_AGE_MS - 60_000,
        activityState: "active",
      },
    ];
    harness.saved = {
      schema: 2,
      records: [{
        activityId: "act-old-7h",
        computerKey: "computer-1",
        token: "aa".repeat(32),
        grant: "11".repeat(32),
        owner: "owner-1",
        serviceUrl: "https://push.itool.tech",
        expiresAt: now + 30 * 60_000,
        registeredAt: now - 60_000,
      }],
      pushToStartHosts: {},
    };
    const order: string[] = [];
    harness.createReplacement.mockImplementation(async () => {
      order.push("createReplacement");
      return { activityId: "act-fresh-8h", computerKey: "computer-1", token: "bb".repeat(32), createdAt: Date.now() };
    });
    harness.call.mockImplementation(async (method: string) => {
      order.push(`host:${method}`);
      return { ok: true };
    });
    harness.ready.mockImplementation(async (id: string) => {
      order.push(`ready:${id}`);
    });
    harness.endById.mockImplementation(async (id: string) => {
      order.push(`endById:${id}`);
    });

    mount(); await settle();

    expect(order).toEqual([
      "createReplacement",
      "host:liveActivities.subscribe",
      "ready:act-fresh-8h",
      "endById:act-old-7h",
      "host:liveActivities.unsubscribe",
    ]);
    expect(request).toHaveBeenCalledWith("https://push.itool.tech/v1/activities/act-fresh-8h", expect.objectContaining({ method: "PUT" }));
    expect(request).toHaveBeenCalledWith("https://push.itool.tech/v1/activities/act-old-7h", expect.objectContaining({ method: "DELETE" }));
    expect(harness.saved?.records.map((r) => r.activityId)).toEqual(["act-fresh-8h"]);
  });

  it("rolls back replacement activity if subscribe fails during 8h rotation, preserving the existing card", async () => {
    const now = Date.now();
    harness.getNative.mockImplementation(async () => []);
    harness.listedActivities = [
      {
        activityId: "act-stale-1",
        computerKey: "computer-1",
        computerName: "Mac",
        token: "aa".repeat(32),
        remoteReady: true,
        createdAt: now - 1000,
        activityState: "stale",
      },
    ];
    harness.createReplacement.mockResolvedValueOnce({
      activityId: "act-broken-new",
      computerKey: "computer-1",
      token: "cc".repeat(32),
      createdAt: now,
    });
    harness.call.mockRejectedValueOnce(new Error("host offline"));

    mount(); await settle();
    expect(harness.endById).toHaveBeenCalledWith("act-broken-new");
    expect(harness.endById).not.toHaveBeenCalledWith("act-stale-1");
    expect(request).toHaveBeenCalledWith("https://push.itool.tech/v1/activities/act-broken-new", expect.objectContaining({ method: "DELETE" }));
  });

  it("publishes honest Chinese observable status via useLiveActivityStatus() across disabled, local-only, remote-active, and expiring-soon states", async () => {
    // 1. Logged out / QR-paired -> local_only_no_account
    harness.owner = undefined;
    mount(); await settle();
    expect(useLiveActivityStatus.getState()).toMatchObject({
      status: "local_only_no_account",
      canOpenSystemSettings: false,
    });
    expect(useLiveActivityStatus.getState().detail).toContain("登录账号");

    // 2. Disabled in iOS Settings -> disabled_in_settings with Settings deep-link flag
    harness.owner = "owner-1";
    harness.available = false;
    mount(); await settle();
    expect(useLiveActivityStatus.getState()).toMatchObject({
      status: "disabled_in_settings",
      canOpenSystemSettings: true,
    });
    expect(useLiveActivityStatus.getState().label).toContain("系统设置");

    // 3. Active remote activity near 8h cutoff -> remote_expiring_soon
    harness.available = true;
    harness.appState = "background"; // don't trigger rotation while checking expiring-soon copy
    const now = Date.now();
    harness.listedActivities = [{
      activityId: "activity-1",
      computerKey: "computer-1",
      computerName: "Mac",
      token: "ab".repeat(32),
      remoteReady: true,
      createdAt: now - 6.7 * 60 * 60 * 1000,
      activityState: "active",
    }];
    mount(); await settle();
    expect(useLiveActivityStatus.getState().status).toBe("remote_expiring_soon");
    expect(useLiveActivityStatus.getState().detail).toContain("8 小时");

    // 4. Fresh remote activity -> remote_active
    harness.listedActivities = [{
      activityId: "activity-1",
      computerKey: "computer-1",
      computerName: "Mac",
      token: "ab".repeat(32),
      remoteReady: true,
      createdAt: now - 60_000,
      activityState: "active",
    }];
    mount(); await settle();
    expect(useLiveActivityStatus.getState().status).toBe("remote_active");
  });

  it("mirrors push-to-start credentials to native Swift Keychain on sync, mount, 410, and logout", async () => {
    harness.getNative.mockResolvedValue([]);
    harness.pushToStartToken = "cc".repeat(32);

    mount(); await settle();
    const savedAuth = harness.saved?.pushToStartAuth;
    expect(savedAuth).toBeDefined();
    expect(harness.setNativePtsAuth).toHaveBeenLastCalledWith({
      deviceId: savedAuth!.deviceId,
      grant: savedAuth!.grant,
      serviceUrl: "https://push.itool.tech",
    });

    // Remounting with existing saved pushToStartAuth mirrors it immediately (upgrade path).
    harness.setNativePtsAuth.mockClear();
    mount(); await settle();
    expect(harness.setNativePtsAuth).toHaveBeenCalledWith({
      deviceId: savedAuth!.deviceId,
      grant: savedAuth!.grant,
      serviceUrl: "https://push.itool.tech",
    });

    // Sign-out clears native Swift Keychain credentials cleanly.
    harness.setNativePtsAuth.mockClear();
    harness.owner = undefined;
    mount(); await settle();
    expect(harness.setNativePtsAuth).toHaveBeenCalledWith(null);
  });

  it("forces reconnect and awaits bounded liveActivities.subscribe on background wakeup for selected computer", async () => {
    harness.appState = "background";
    harness.online = false;
    harness.native = { activityId: "pts-bg-1", computerKey: "computer-1", token: "dd".repeat(32) };

    mount(); await settle();
    expect(harness.reconnectRelays).toHaveBeenCalledWith({ force: true });
    expect(harness.reconnectNow).toHaveBeenCalledWith(true);
    expect(harness.call).toHaveBeenCalledWith(
      "liveActivities.subscribe",
      expect.objectContaining({ activityId: "pts-bg-1", computerKey: "computer-1" }),
      TRANSIENT_TUNNEL_TIMEOUT_MS,
    );
    expect(harness.ready).toHaveBeenCalledWith("pts-bg-1");

    // Zombie "online" socket in background: failed probe forces reconnect before subscribing.
    vi.clearAllMocks();
    harness.saved = undefined;
    harness.online = true;
    harness.probe.mockResolvedValueOnce(false);
    harness.native = { activityId: "pts-bg-2", computerKey: "computer-1", token: "ee".repeat(32) };
    mount(); await settle();
    expect(harness.probe).toHaveBeenCalledWith(1500, { reconnect: false });
    expect(harness.reconnectRelays).toHaveBeenCalledWith({ force: true });
    expect(harness.reconnectNow).toHaveBeenCalledWith(true);
    expect(harness.call).toHaveBeenCalledWith(
      "liveActivities.subscribe",
      expect.objectContaining({ activityId: "pts-bg-2", computerKey: "computer-1" }),
      TRANSIENT_TUNNEL_TIMEOUT_MS,
    );
  });
});
