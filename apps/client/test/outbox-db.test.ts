import { describe, expect, it, vi } from "vitest";
import { createClientStore, type HostLink, type OutboxItem } from "@linkshell/client-core";

import { memoryStore } from "./memory-store";
import { createOutboxStorage } from "../src/lib/outbox-db";

function makeFakeLink(overrides?: Partial<HostLink>): HostLink {
  let onlineListener: (() => void) | undefined;
  return {
    status: "reconnecting",
    lastError: "连接已断开",
    connect: vi.fn(),
    disconnect: vi.fn(),
    reconnectNow: vi.fn(),
    probe: vi.fn(() => Promise.resolve(false)),
    resumeLatest: vi.fn(),
    subscribe: vi.fn(() => Promise.resolve(undefined)),
    unsubscribe: vi.fn(() => Promise.resolve()),
    call: vi.fn(() => Promise.reject(new Error("没有连上电脑"))),
    onStatus: vi.fn(() => () => {}),
    onEvent: vi.fn(() => () => {}),
    onSummary: vi.fn(() => () => {}),
    onOnline: vi.fn((cb: () => void) => {
      onlineListener = cb;
      return () => {
        if (onlineListener === cb) onlineListener = undefined;
      };
    }),
    onRestored: vi.fn(() => () => {}),
    on: vi.fn(() => () => {}),
    ...(overrides ?? {}),
  } as unknown as HostLink;
}

describe("MMKV durable outbox persistence (outbox-db)", () => {
  it("persists failed/unsent prompts and images across app termination and isolates computer keys", async () => {
    const db = memoryStore();
    const storageInstance1 = createOutboxStorage(() => db);
    const link1 = makeFakeLink();

    let idSeq = 0;
    const store1 = createClientStore(link1, {
      newId: () => `msg-${++idSeq}`,
      outboxStorage: storageInstance1,
      outboxKey: "relay:https://gateway.itool.tech#mac-1",
    });

    const imageAndTextContent = [
      { type: "image" as const, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ", mimeType: "image/png" },
      { type: "text" as const, text: "请修复截图里的布局错位" },
    ];

    const sendResult = await store1.getState().send("sess-1", imageAndTextContent);
    expect(sendResult).toBe("failed");
    expect(store1.getState().outbox["msg-1"]).toEqual({
      sessionId: "sess-1",
      content: imageAndTextContent,
    });

    // Another computer stores its own outbox in the same MMKV database without colliding.
    const otherItem: OutboxItem = {
      clientMessageId: "other-1",
      sessionId: "sess-other",
      content: [{ type: "text", text: "另一台电脑的消息" }],
      createdAt: 2000,
    };
    storageInstance1.save("relay:https://gateway.itool.tech#mac-2", [otherItem]);

    // Simulate iOS terminating the app and relaunching cold against the same MMKV file.
    const storageInstance2 = createOutboxStorage(() => db);
    const call2 = vi.fn().mockResolvedValue({ delivery: "started" });
    const link2 = makeFakeLink({ status: "online", call: call2 as never });
    const store2 = createClientStore(link2, {
      newId: () => `relaunch-${++idSeq}`,
      outboxStorage: storageInstance2,
      outboxKey: "relay:https://gateway.itool.tech#mac-1",
    });

    expect(store2.getState().outbox["msg-1"]).toEqual({
      sessionId: "sess-1",
      content: imageAndTextContent,
    });

    // Retrying once back online delivers the exact clientMessageId + image blocks and clears MMKV.
    await store2.getState().retry("msg-1");
    expect(call2).toHaveBeenCalledWith("sessions.prompt", {
      sessionId: "sess-1",
      content: imageAndTextContent,
      clientMessageId: "msg-1",
      whenBusy: "queue",
    });
    expect(store2.getState().outbox["msg-1"]).toBeUndefined();
    expect(storageInstance2.load("relay:https://gateway.itool.tech#mac-1")).toEqual([]);
    // Other computer's outbox remains untouched.
    expect(storageInstance2.load("relay:https://gateway.itool.tech#mac-2")).toEqual([otherItem]);
  });

  it("preserves ordering, removes discarded items, and skips corrupt rows without losing valid ones", async () => {
    const db = memoryStore();
    const storage = createOutboxStorage(() => db);
    const items: OutboxItem[] = [
      {
        clientMessageId: "m-1",
        sessionId: "s-1",
        content: [{ type: "text", text: "第一条" }],
        createdAt: 100,
      },
      {
        clientMessageId: "m-2",
        sessionId: "s-1",
        content: [{ type: "text", text: "第二条" }],
        createdAt: 200,
      },
    ];
    storage.save("mac-1", items);

    db.set("queue:mac-1", JSON.stringify([items[0], { content: null }, items[1]]));

    const loaded = storage.load("mac-1");
    expect(loaded.map((item) => item.clientMessageId)).toEqual(["m-1", "m-2"]);

    // Discarding from a hydrated store deletes the row from MMKV.
    const store = createClientStore(makeFakeLink(), {
      outboxStorage: storage,
      outboxKey: "mac-1",
    });
    store.getState().discard("m-1");
    expect(storage.load("mac-1").map((item) => item.clientMessageId)).toEqual(["m-2"]);

    store.getState().discard("m-2");
    expect(storage.load("mac-1")).toEqual([]);
  });

  it("falls back safely to in-memory storage when MMKV is unavailable or throws", () => {
    const fallback = createOutboxStorage(() => {
      throw new Error("Cannot find native module 'MMKV'");
    });
    const sample: OutboxItem = {
      clientMessageId: "mem-1",
      sessionId: "s-mem",
      content: [{ type: "text", text: "离线草稿" }],
      createdAt: 500,
    };

    expect(fallback.load("mac-mem")).toEqual([]);
    fallback.save("mac-mem", [sample]);
    expect(fallback.load("mac-mem")).toEqual([sample]);
    // Returned items are cloned so external mutation cannot corrupt stored records.
    fallback.load("mac-mem")[0]!.content[0] = { type: "text", text: "mutated" };
    expect(fallback.load("mac-mem")[0]!.content[0]).toEqual({ type: "text", text: "离线草稿" });
    fallback.save("mac-mem", []);
    expect(fallback.load("mac-mem")).toEqual([]);
  });

  it("recovers lazily after a transient MMKV open or write error instead of poisoning storage for the session", () => {
    const db = memoryStore();
    let openCalls = 0;
    let failNextOpen = true;
    let failNextWrite = false;
    const storage = createOutboxStorage(() => {
      openCalls += 1;
      if (failNextOpen) {
        failNextOpen = false;
        throw new Error("open failed");
      }
      return {
        ...db,
        set(key, value) {
          if (failNextWrite) {
            failNextWrite = false;
            throw new Error("write failure");
          }
          db.set(key, value);
        },
      };
    });

    const first: OutboxItem = {
      clientMessageId: "t-1",
      sessionId: "s-1",
      content: [{ type: "text", text: "第一次遇到短暂锁表" }],
      createdAt: 1000,
    };
    // Transient open failure falls back to memory without crashing.
    storage.save("mac-transient", [first]);
    expect(openCalls).toBe(1);

    // Next operation lazily retries opening MMKV instead of staying permanently disabled.
    const second: OutboxItem = {
      clientMessageId: "t-2",
      sessionId: "s-1",
      content: [{ type: "text", text: "恢复后持久写入" }],
      createdAt: 2000,
    };
    storage.save("mac-transient", [first, second]);
    expect(openCalls).toBe(2);

    // Verify durable write landed in MMKV using an independent storage instance.
    const reader = createOutboxStorage(() => db);
    expect(reader.load("mac-transient").map((item) => item.clientMessageId)).toEqual(["t-1", "t-2"]);

    // A transient write failure also resets the handle and recovers on the following save.
    failNextWrite = true;
    const third: OutboxItem = {
      clientMessageId: "t-3",
      sessionId: "s-1",
      content: [{ type: "text", text: "写事务瞬断" }],
      createdAt: 3000,
    };
    storage.save("mac-transient", [third]);
    storage.save("mac-transient", [third]);
    expect(openCalls).toBe(3);
    expect(reader.load("mac-transient").map((item) => item.clientMessageId)).toEqual(["t-3"]);
  });

  it("supports clear(key) and clearAll() on MMKV and in-memory fallback", () => {
    const db = memoryStore();
    const storage = createOutboxStorage(() => db);
    const itemA: OutboxItem = { clientMessageId: "a", sessionId: "s1", content: [{ type: "text", text: "A" }], createdAt: 1 };
    const itemB: OutboxItem = { clientMessageId: "b", sessionId: "s2", content: [{ type: "text", text: "B" }], createdAt: 2 };
    storage.save("comp-a", [itemA]);
    storage.save("comp-b", [itemB]);

    storage.clear("comp-a");
    expect(storage.load("comp-a")).toEqual([]);
    expect(storage.load("comp-b")).toEqual([itemB]);

    storage.clearAll();
    expect(storage.load("comp-b")).toEqual([]);
  });

  it("imports pending messages once and never replays them after discard or sign-out", () => {
    const db = memoryStore();
    const legacy = vi.fn(() => [["m", "s", '[{"type":"text","text":"draft"}]', "123"]]);
    const open = () => createOutboxStorage(() => db, legacy);
    expect(open().load("mac")[0]).toMatchObject({ clientMessageId: "m", createdAt: 123 });
    open().clear("mac");
    expect(open().load("mac")).toEqual([]);
    open().clearAll();
    expect(open().load("other")).toEqual([]);
    expect(legacy).toHaveBeenCalledTimes(1);
  });
});
