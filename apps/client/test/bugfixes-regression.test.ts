import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SocketLike, TimelineItem } from "@linkshell/client-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CLIENT_ROOT = resolve(import.meta.dirname, "..");

const kvMap = new Map<string, string>();
const secureMocks = vi.hoisted(() => ({
  readSecret: vi.fn(),
  writeSecret: vi.fn(),
  deleteSecret: vi.fn(),
}));
const accountSubscribers: Array<(state: { session?: { userId: string } }, prev: { session?: { userId: string } }) => void> = [];
let accountState: { session?: { userId: string } } = { session: { userId: "user-1" } };

vi.stubGlobal("__DEV__", false);
vi.mock("@/lib/storage", () => ({
  default: {
    getItemSync: (key: string) => kvMap.get(key) ?? null,
    setItemSync: (key: string, value: string) => kvMap.set(key, value),
  },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));
vi.mock("expo-device", () => ({ deviceName: "Test iPhone" }));
vi.mock("../src/lib/identity", () => ({
  deviceIdentity: () => ({
    id: "dev-1",
    signKey: "sign-pub",
    boxKey: "box-pub",
    signSecret: "sign-sec",
    boxSecret: "box-sec",
  }),
}));
vi.mock("../src/lib/socket", () => ({
  createSocket: vi.fn(() => ({
    readyState: 0,
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send: vi.fn(),
    close: vi.fn(),
  })),
}));
vi.mock("../src/lib/secure", () => secureMocks);
vi.mock("../src/lib/account", () => ({
  useAccount: Object.assign(() => accountState.session, {
    getState: () => ({
      session: accountState.session,
      token: async () => "token-1",
    }),
    subscribe: (listener: (state: { session?: { userId: string } }, prev: { session?: { userId: string } }) => void) => {
      accountSubscribers.push(listener);
      return () => {
        const idx = accountSubscribers.indexOf(listener);
        if (idx >= 0) accountSubscribers.splice(idx, 1);
      };
    },
  }),
}));

const {
  clearAttachmentImageCaches,
  createBoundedUriCache,
  imageRatios,
  imageRequested,
  markImageRequested,
  rememberImageRatio,
  resolvedUris,
} = await import("../src/lib/image-cache");
const { HybridLanGatewaySocket } = await import("../src/lib/lan-socket");
const { buildRows, buildRowsCached, deriveSessionItemsCached } = await import("../src/lib/timeline-rows");
const { applyLineCommentEdit, SHORTCUT_DEDUP_WINDOW_MS, shouldHandleShortcutAction } = await import("../src/lib/coding-ux");
const { outboxStorage } = await import("../src/lib/outbox-db");
const { snapshotStorage } = await import("../src/lib/snapshot-db");
const computers = await import("../src/lib/computers");

function makeManualSocket(): SocketLike & {
  emitError: (message: string, code?: string) => void;
  emitClose: (reason?: string) => void;
  emitOpen: () => void;
  closed: boolean;
} {
  const sock = {
    readyState: 0,
    onopen: null as SocketLike["onopen"],
    onclose: null as SocketLike["onclose"],
    onerror: null as SocketLike["onerror"],
    onmessage: null as SocketLike["onmessage"],
    closed: false,
    send: vi.fn(),
    close() {
      this.closed = true;
      this.readyState = 3;
    },
    emitError(message: string, code?: string) {
      this.onerror?.(code ? { message, code } : { message });
    },
    emitClose(reason = "") {
      this.readyState = 3;
      this.onclose?.({ code: 1006, reason });
    },
    emitOpen() {
      this.readyState = 1;
      this.onopen?.({});
    },
  };
  return sock;
}

describe("P1 HybridLanGatewaySocket error priority", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("prioritizes Gateway protocol refusal (not_paired) over later LAN transport errors", () => {
    vi.useFakeTimers();
    const lan = makeManualSocket();
    const gw = makeManualSocket();
    const hybrid = new HybridLanGatewaySocket({
      openLan: () => lan,
      openGateway: () => gw,
      lanTimeoutMs: 1_800,
      happyEyeballsDelayMs: 0,
    });
    const errors: Array<{ message?: string; code?: string }> = [];
    hybrid.onerror = (event) => {
      const e = event as { message?: string; code?: string };
      errors.push({ message: e.message, code: e.code });
    };

    // Let happy-eyeballs stagger timer start the gateway socket, then fail Gateway with terminal refusal before LAN fails.
    vi.advanceTimersByTime(0);
    gw.emitError("未配对或已被取消配对", "not_paired");
    gw.emitClose("not_paired");
    lan.emitError("connect ECONNREFUSED 192.168.1.9:7878");
    lan.emitClose("ECONNREFUSED");

    expect(errors).toEqual([{ message: "未配对或已被取消配对", code: "not_paired" }]);
  });

  it("prioritizes Gateway protocol refusal even when LAN failed first", () => {
    vi.useFakeTimers();
    const lan = makeManualSocket();
    const gw = makeManualSocket();
    const hybrid = new HybridLanGatewaySocket({
      openLan: () => lan,
      openGateway: () => gw,
      lanTimeoutMs: 1_800,
      happyEyeballsDelayMs: 0,
    });
    const errors: Array<{ message?: string; code?: string }> = [];
    hybrid.onerror = (event) => {
      const e = event as { message?: string; code?: string };
      errors.push({ message: e.message, code: e.code });
    };

    lan.emitError("connect ECONNREFUSED 192.168.1.9:7878");
    lan.emitClose("ECONNREFUSED");
    gw.emitError("电脑密钥不匹配", "bad_identity");
    gw.emitClose("bad_identity");

    expect(errors).toEqual([{ message: "电脑密钥不匹配", code: "bad_identity" }]);
  });
});

describe("P1 image-cache LRU bounds and computer/lock cleanup", () => {
  beforeEach(() => {
    clearAttachmentImageCaches();
  });

  it("enforces character budget with true LRU eviction", () => {
    const cache = createBoundedUriCache(20);
    cache.set("k1", "1234567890"); // 10
    cache.set("k2", "abcdefghij"); // 10 (total 20)
    // Refresh k1 so k2 becomes oldest.
    expect(cache.get("k1")).toBe("1234567890");
    cache.set("k3", "zzzzzzzzzz"); // 10 -> evicts k2, keeps k1 + k3
    expect(cache.get("k1")).toBe("1234567890");
    expect(cache.get("k2")).toBeUndefined();
    expect(cache.get("k3")).toBe("zzzzzzzzzz");
    expect(cache.chars).toBe(20);
  });

  it("clears per-computer attachment caches on clearAttachmentImageCaches(computerKey)", () => {
    resolvedUris.set("event:comp-a\0s1 linkshell-event:1", "data:image/png;base64,AAA");
    resolvedUris.set("event:comp-b\0s2 linkshell-event:2", "data:image/png;base64,BBB");
    markImageRequested("event:comp-a\0s1 linkshell-event:1");
    markImageRequested("event:comp-b\0s2 linkshell-event:2");
    rememberImageRatio("event:comp-a\0s1 linkshell-event:1", 1.5);
    rememberImageRatio("event:comp-b\0s2 linkshell-event:2", 0.75);

    clearAttachmentImageCaches("comp-a");
    expect(resolvedUris.get("event:comp-a\0s1 linkshell-event:1")).toBeUndefined();
    expect(resolvedUris.get("event:comp-b\0s2 linkshell-event:2")).toBe("data:image/png;base64,BBB");
    expect(imageRequested.has("event:comp-a\0s1 linkshell-event:1")).toBe(false);
    expect(imageRequested.has("event:comp-b\0s2 linkshell-event:2")).toBe(true);
    expect(imageRatios.has("event:comp-a\0s1 linkshell-event:1")).toBe(false);
    expect(imageRatios.has("event:comp-b\0s2 linkshell-event:2")).toBe(true);
  });
});

describe("P1 computers.ts relay leak & security cleanup on remove/sign-out/clearLanUrl", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    kvMap.clear();
    clearAttachmentImageCaches();
    outboxStorage.clearAll();
    accountState = { session: { userId: "user-1" } };
    computers.useComputers.setState({
      saved: { relay: [], direct: [], lanUrls: {} },
      live: {},
      lanHosts: [],
      discovery: {},
    });
  });

  it("clears outbox, image caches, and Keychain access tokens on remove() and sign-out", async () => {
    const compKey = "wss://gateway.itool.tech#mac-1";
    computers.useComputers.setState({
      saved: {
        relay: [
          {
            gateway: "wss://gateway.itool.tech",
            machine: { id: "mac-1", signKey: "s", boxKey: "b", name: "Mac 1", via: "paired" },
          },
        ],
        direct: [],
        lanUrls: { [compKey]: { url: "ws://192.168.1.5:7878", e2ee: false } },
      },
      live: {},
      lanHosts: [],
    });

    outboxStorage.save(compKey, [
      { clientMessageId: "m1", sessionId: "s1", content: [{ type: "text", text: "secret" }], createdAt: 1 },
    ]);
    resolvedUris.set(`event:${compKey}\0s1 linkshell-event:1`, "data:image/png;base64,AAA");

    await computers.useComputers.getState().remove(compKey, { localOnly: true });

    expect(outboxStorage.load(compKey)).toEqual([]);
    expect(resolvedUris.get(`event:${compKey}\0s1 linkshell-event:1`)).toBeUndefined();
    await vi.waitFor(() =>
      expect(secureMocks.deleteSecret).toHaveBeenCalledWith(computers.accessTokenSecretKey(compKey)),
    );

    // Sign-out wipes account-only machines' snapshots, outbox, image caches, and Keychain access tokens.
    secureMocks.deleteSecret.mockClear();
    const acctKey = "wss://gateway.itool.tech#acct-mac";
    computers.useComputers.setState({
      saved: {
        relay: [],
        direct: [],
        accountMachines: {
          userId: "user-1",
          gateway: "wss://gateway.itool.tech",
          machines: [{ id: "acct-mac", signKey: "s2", boxKey: "b2", name: "Work Mac", via: "account" }],
        },
      },
      live: {},
    });
    outboxStorage.save(acctKey, [
      { clientMessageId: "m2", sessionId: "s2", content: [{ type: "text", text: "work secret" }], createdAt: 2 },
    ]);
    const clearSnapshotSpy = vi.spyOn(snapshotStorage, "clear");
    resolvedUris.set(`event:${acctKey}\0s2 linkshell-event:9`, "data:image/png;base64,CCC");

    accountState = { session: undefined };
    for (const fn of accountSubscribers) fn({ session: undefined }, { session: { userId: "user-1" } });

    expect(clearSnapshotSpy).toHaveBeenCalledWith(acctKey);
    expect(outboxStorage.load(acctKey)).toEqual([]);
    expect(resolvedUris.get(`event:${acctKey}\0s2 linkshell-event:9`)).toBeUndefined();
    await vi.waitFor(() =>
      expect(secureMocks.deleteSecret).toHaveBeenCalledWith(computers.accessTokenSecretKey(acctKey)),
    );
    clearSnapshotSpy.mockRestore();
  });

  it("clears saved lanUrl via clearLanUrl without keeping stale entries", () => {
    const compKey = "wss://gateway.itool.tech#mac-2";
    computers.useComputers.getState().setLanUrl(compKey, "ws://192.168.1.9:7878");
    const savedEntry = computers.useComputers.getState().saved.lanUrls?.[compKey];
    expect(typeof savedEntry === "string" ? savedEntry : savedEntry?.url).toBe("ws://192.168.1.9:7878");

    computers.useComputers.getState().clearLanUrl(compKey);
    expect(computers.useComputers.getState().saved.lanUrls?.[compKey]).toBeUndefined();
  });

  it("keeps the LAN gateway relay alive while its URL is saved and drops it once replaced or cleared", () => {
    const compKey = "wss://gateway.itool.tech#mac-3";
    const oldLan = "ws://192.168.1.20:7878";
    const newLan = "ws://192.168.1.21:7878";
    computers.useComputers.getState().setLanUrl(compKey, oldLan, { e2ee: true });
    const oldRelay = computers.relayFor(oldLan);
    // Still saved: the intended LAN fast path keeps its relay.
    computers.dropRelayIfUnused(oldLan);
    expect(computers.relayFor(oldLan)).toBe(oldRelay);

    // Replaced: the old LAN URL's relay is dropped (no permanent RelayClient leak).
    const stop = vi.spyOn(oldRelay, "stop");
    computers.useComputers.getState().setLanUrl(compKey, newLan, { e2ee: true });
    expect(stop).toHaveBeenCalled();
    const newRelay = computers.relayFor(newLan);

    // Cleared: the new one goes too.
    const stopNew = vi.spyOn(newRelay, "stop");
    computers.useComputers.getState().clearLanUrl(compKey);
    expect(stopNew).toHaveBeenCalled();
  });
});

describe("P1 streaming fast path in timeline-rows (buildRowsCached & deriveSessionItemsCached)", () => {
  it("reuses earlier Row references on agent text chunks and skips rebuild on thought chunks", () => {
    const userItem: TimelineItem = {
      kind: "user",
      id: "u1",
      blocks: [{ type: "text", text: "Explain this" }],
      ts: 1_000,
    };
    const agentV1: TimelineItem = {
      kind: "agent",
      id: "a1",
      text: "Hello",
      streaming: true,
      ts: 2_000,
    };
    const agentV2: TimelineItem = {
      kind: "agent",
      id: "a1",
      text: "Hello world!",
      streaming: true,
      ts: 2_000,
    };

    const open = new Set<string>();
    const seams = new Set<string>();

    const derived1 = deriveSessionItemsCached(null, [userItem, agentV1], undefined, undefined, undefined);
    const derived2 = deriveSessionItemsCached(derived1, [userItem, agentV2], undefined, undefined, undefined);
    expect(derived2.answeredUserSig).toBe(derived1.answeredUserSig);
    expect(derived2.openBox).toBe(derived1.openBox);
    expect(derived2.changeCount).toBe(derived1.changeCount);
    expect(derived2.started).toBe(true);
    expect(derived2.timelineItems[0]).toBe(userItem);
    expect(derived2.timelineItems[1]).toBe(agentV2);

    const rows1 = buildRowsCached(null, derived1.timelineItems, 3_000, open, seams, true);
    const rows2 = buildRowsCached(rows1, derived2.timelineItems, 3_050, open, seams, true);
    // Earlier rows keep exact object identity so LegendList avoids re-rendering history!
    expect(rows2.rows.length).toBe(rows1.rows.length);
    for (let i = 0; i < rows1.rows.length - 1; i += 1) {
      expect(rows2.rows[i]).toBe(rows1.rows[i]);
    }
    expect(rows2.rows.at(-1)).toMatchObject({ type: "item", item: agentV2 });
    // Matches full buildRows output identically.
    expect(rows2.rows).toEqual(buildRows(derived2.timelineItems, 3_000, open, seams, true));

    // Hidden thought tail streaming returns the exact same `rows` array reference without allocating.
    const thoughtV1: TimelineItem = { kind: "thought", id: "th1", text: "Step 1", streaming: true, ts: 4_000 };
    const thoughtV2: TimelineItem = { kind: "thought", id: "th1", text: "Step 1... Step 2", streaming: true, ts: 4_000 };
    const rowsT1 = buildRowsCached(rows2, [userItem, agentV2, thoughtV1], 4_000, open, seams, true);
    const rowsT2 = buildRowsCached(rowsT1, [userItem, agentV2, thoughtV2], 4_050, open, seams, true);
    expect(rowsT2.rows).toBe(rowsT1.rows);
  });
});

describe("P1 Mobile UX pure helpers & structural contracts", () => {
  it("deletes an existing diff annotation immediately when applyLineCommentEdit receives empty text (no stale closure)", () => {
    const target = {
      key: "src/app.ts:0:12",
      filePath: "src/app.ts",
      editIndex: 0,
      lineIndex: 12,
      lineCode: "+const x = 1;",
    };
    const saved = applyLineCommentEdit({}, target, "Rename x to count");
    expect(saved[target.key]?.comment).toBe("Rename x to count");

    const deleted = applyLineCommentEdit(saved, target, "");
    expect(deleted[target.key]).toBeUndefined();
    expect(Object.keys(deleted)).toEqual([]);
  });

  it("deduplicates cold-start shortcut launches across param + getInitialURL within the dedup window", () => {
    const t0 = 10_000;
    expect(shouldHandleShortcutAction(null, "approve-latest", t0)).toBe(true);
    // Same action arriving 20ms later from Linking.getInitialURL() is dropped.
    expect(shouldHandleShortcutAction({ action: "approve-latest", at: t0 }, "approve-latest", t0 + 20)).toBe(false);
    // Different action is allowed immediately.
    expect(shouldHandleShortcutAction({ action: "approve-latest", at: t0 }, "quick-voice", t0 + 20)).toBe(true);
    // Same action after window expires is allowed again.
    expect(
      shouldHandleShortcutAction({ action: "approve-latest", at: t0 }, "approve-latest", t0 + SHORTCUT_DEDUP_WINDOW_MS),
    ).toBe(true);
  });

  it("enforces P0/P1 contracts in composer, session-screen, changes-screen, notification-action-sync, and WatchDirectClient", () => {
    const composerSrc = readFileSync(resolve(CLIENT_ROOT, "src/components/composer.tsx"), "utf8");
    expect(composerSrc).toContain("allowOutbox: true");
    expect(composerSrc).toContain("const hardBlocked = Boolean(blocked && !blocked.allowOutbox);");
    expect(composerSrc).toContain("holdingVoice");
    expect(composerSrc).toContain("mergeVoiceTranscript(current, phrase)");

    const sessionSrc = readFileSync(resolve(CLIENT_ROOT, "src/screens/session-screen.tsx"), "utf8");
    expect(sessionSrc).toContain("commandSendRef.current(content, steer, clientMessageId, sendOptions)");
    expect(sessionSrc).toContain("transferComposerDraft(computer.key, id, session.id)");
    expect(sessionSrc).toContain("sessionsSynced && online");
    expect(sessionSrc).toContain("stopCommuterSpeech");

    const changesSrc = readFileSync(resolve(CLIENT_ROOT, "src/screens/changes-screen.tsx"), "utf8");
    expect(changesSrc).toContain('onPress={() => saveLineComment("")}');
    expect(changesSrc).toContain("diffRequestSeqRef");

    const notifSrc = readFileSync(resolve(CLIENT_ROOT, "src/components/notification-action-sync.tsx"), "utf8");
    expect(notifSrc).toContain('status === "online" && sessionsSynced');

    // The LAN URL is the computer's `--lan` gateway (`/v2/connect`): it must go through the E2EE tunnel.
    const clientSrc = readFileSync(resolve(CLIENT_ROOT, "src/lib/client.tsx"), "utf8");
    expect(clientSrc).toContain("new TunnelSocket(relayFor(lanUrl), deviceIdentity(), active.machine, { codec: mobileChannelCodec() })");
    expect(clientSrc).toContain("new TunnelSocket(relayFor(targetUrl), deviceIdentity(), machine, { codec: mobileChannelCodec() })");
    expect(clientSrc).toContain("new TunnelSocket(relayFor(targetUrl), deviceIdentity(), latest.machine, { codec: mobileChannelCodec() })");
    const pushSrc = readFileSync(resolve(CLIENT_ROOT, "src/lib/live-activity-push.ts"), "utf8");
    expect(pushSrc).toContain("new TunnelSocket(relayFor(url), deviceIdentity(), target.machine, { codec: mobileChannelCodec() })");
    const connectSrc = readFileSync(resolve(CLIENT_ROOT, "src/screens/connect-screen.tsx"), "utf8");
    expect(connectSrc).toContain("<Switch value={lanE2ee} onValueChange={setLanE2ee} />");

    const watchSrc = readFileSync(resolve(CLIENT_ROOT, "plugins/watch/WatchDirectClient.swift"), "utf8");
    expect(watchSrc).toContain('if details["locked"] as? Bool == true');
    expect(watchSrc).toContain("self.handleLocked()");
    expect(watchSrc).toContain("!online && opening == nil && !locked");
  });
});
