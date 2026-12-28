import { describe, expect, it } from "vitest";
import { createStore } from "zustand/vanilla";
import type { SessionSummary } from "@linkshell/wire";
import {
  attentionEvents,
  attentionMessage,
  attentionPhases,
  startSessionAttention,
} from "../src/core/attention";
import type { Connection } from "../src/core/connections";

function session(id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agent: "codex",
    cwd: "/Users/me/code/portal",
    title: `会话 ${id}`,
    state: "idle",
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  } as SessionSummary;
}

function byId(...list: SessionSummary[]): Record<string, SessionSummary> {
  return Object.fromEntries(list.map((entry) => [entry.id, entry]));
}

describe("attentionEvents", () => {
  it("stays quiet about sessions it sees for the first time", () => {
    const sessions = byId(session("a", { state: "waiting" }), session("b", { state: "running" }));
    expect(attentionEvents(new Map(), attentionPhases(sessions), sessions)).toEqual([]);
  });

  it("reports a session that starts waiting, finishes or fails", () => {
    const before = byId(
      session("ask", { state: "running" }),
      session("done", { state: "running" }),
      session("broke", { state: "running" }),
      session("still", { state: "running" }),
    );
    const after = byId(
      session("ask", { state: "waiting" }),
      session("done", { state: "idle" }),
      session("broke", { state: "error" }),
      session("still", { state: "running" }),
    );
    expect(attentionEvents(attentionPhases(before), attentionPhases(after), after)).toEqual([
      { sessionId: "ask", kind: "waiting" },
      { sessionId: "done", kind: "finished" },
      { sessionId: "broke", kind: "failed" },
    ]);
  });

  it("leaves a sub-agent's end to its parent but still reports its questions", () => {
    const before = byId(
      session("child", { state: "running", parentId: "root" }),
      session("asks", { state: "running", parentId: "root" }),
    );
    const after = byId(
      session("child", { state: "idle", parentId: "root" }),
      session("asks", { state: "waiting", parentId: "root" }),
    );
    expect(attentionEvents(attentionPhases(before), attentionPhases(after), after)).toEqual([
      { sessionId: "asks", kind: "waiting" },
    ]);
  });

  it("does not call an idle session that was never running finished", () => {
    const before = byId(session("a", { state: "waiting" }));
    const after = byId(session("a", { state: "idle" }));
    expect(attentionEvents(attentionPhases(before), attentionPhases(after), after)).toEqual([]);
  });

  it("ignores archived sessions", () => {
    const sessions = byId(session("a", { state: "waiting", archived: true }));
    expect(attentionPhases(sessions).size).toBe(0);
  });
});

describe("attentionMessage", () => {
  it("names the session and where it runs", () => {
    const waiting = session("a", { state: "waiting" });
    expect(attentionMessage({ sessionId: "a", kind: "finished" }, waiting, "zh")).toEqual({
      title: "会话 a",
      body: "已完成 · portal",
    });
    expect(attentionMessage({ sessionId: "a", kind: "failed" }, waiting, "en").body).toBe(
      "Failed · portal",
    );
  });
});

describe("startSessionAttention", () => {
  function harness() {
    const posted: Record<string, unknown>[] = [];
    const store = createStore(() => ({
      status: "online" as string,
      sessions: byId(session("a", { state: "running" })),
    }));
    const connection = { computer: { key: "desktop:local" }, store } as unknown as Connection;
    let emit: (value: Connection | undefined) => void = () => {};
    const stop = startSessionAttention({
      post: (message) => {
        posted.push(message);
        return true;
      },
      subscribeConnection: (listener) => {
        emit = listener;
        listener(connection);
        return () => {};
      },
    });
    return { posted, store, stop, emit: (value: Connection | undefined) => emit(value) };
  }

  it("posts the badge count and one notification per change", () => {
    const { posted, store } = harness();
    expect(posted).toEqual([{ action: "badge", count: 0 }]);

    store.setState({ sessions: byId(session("a", { state: "waiting" })) });
    expect(posted.slice(1)).toEqual([
      {
        action: "notify",
        id: "desktop:local:a",
        computerKey: "desktop:local",
        sessionId: "a",
        title: "会话 a",
        body: expect.stringContaining("portal"),
      },
      { action: "badge", count: 1 },
    ]);

    // Resolving a waiting session automatically posts notifyClear so OS notification center doesn't keep stale approvals.
    store.setState({ sessions: byId(session("a", { state: "running" })) });
    expect(posted.slice(3)).toEqual([
      { action: "notifyClear", id: "desktop:local:a" },
      { action: "badge", count: 0 },
    ]);
  });

  it("reports what happened during a dropped link once the list is read again", () => {
    const { posted, store } = harness();
    const notified = () => posted.filter((message) => message.action === "notify");
    store.setState({ status: "connecting" });
    expect(notified()).toEqual([]);

    // Back online with the summaries the store kept: nothing has changed yet.
    store.setState({ status: "online" });
    expect(notified()).toEqual([]);

    store.setState({ sessions: byId(session("a", { state: "idle" })) });
    expect(notified()).toHaveLength(1);
  });

  it("clears the badge when no computer is selected and when stopped", () => {
    const { posted, store, stop, emit } = harness();
    store.setState({ sessions: byId(session("a", { state: "waiting" })) });
    emit(undefined);
    expect(posted.at(-1)).toEqual({ action: "badge", count: 0 });
    stop();
  });

  it("monitors all online computers simultaneously, aggregates badges, and notifies for non-selected machines", () => {
    const posted: Record<string, unknown>[] = [];
    const storeA = createStore(() => ({
      status: "online" as string,
      sessions: byId(session("a1", { state: "running" })),
    }));
    const storeB = createStore(() => ({
      status: "online" as string,
      sessions: byId(session("b1", { state: "running" })),
    }));
    const connA = {
      computer: { key: "desktop:local", machine: { id: "m1", name: "Mac Studio" } },
      store: storeA,
    } as unknown as Connection;
    const connB = {
      computer: { key: "wss://gw#linux-1", machine: { id: "m2", name: "Linux Box" } },
      store: storeB,
    } as unknown as Connection;

    let emitConnections: (list: Connection[]) => void = () => {};
    const stop = startSessionAttention({
      post: (message) => {
        posted.push(message);
        return true;
      },
      subscribeConnections: (listener) => {
        emitConnections = listener;
        listener([connA, connB]);
        return () => {};
      },
    });

    // Background machine B starts waiting while A is still running.
    storeB.setState({ sessions: byId(session("b1", { state: "waiting" })) });
    expect(posted).toContainEqual(
      expect.objectContaining({
        action: "notify",
        id: "wss://gw#linux-1:b1",
        computerKey: "wss://gw#linux-1",
        sessionId: "b1",
        body: expect.stringContaining("Linux Box"),
      }),
    );
    expect(posted.at(-1)).toEqual({ action: "badge", count: 1 });

    // Machine A also starts waiting -> total badge aggregates across both machines.
    storeA.setState({ sessions: byId(session("a1", { state: "waiting" })) });
    expect(posted.at(-1)).toEqual({ action: "badge", count: 2 });

    // Removing machine B decrements badge to 1 while preserving machine A's phase history.
    emitConnections([connA]);
    expect(posted.at(-1)).toEqual({ action: "badge", count: 1 });

    stop();
    expect(posted.at(-1)).toEqual({ action: "badge", count: 0 });
  });

  it("enables Web Notification API and document tab title badges in browser mode", () => {
    const store = createStore(() => ({
      status: "online" as string,
      sessions: byId(session("web-1", { state: "running" })),
    }));
    const connection = { computer: { key: "wss://gw#m1" }, store } as unknown as Connection;
    const fakeDoc = {
      title: "LinkShell",
      visibilityState: "hidden" as DocumentVisibilityState,
      hasFocus: () => false,
    };
    const created: Array<{ title: string; options?: NotificationOptions; closed: boolean; onclick: (() => void) | null }> = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      onclick: ((this: unknown, ev: Event) => unknown) | null = null;
      onclose: ((this: unknown, ev: Event) => unknown) | null = null;
      private readonly rec: (typeof created)[number];
      constructor(title: string, options?: NotificationOptions) {
        this.rec = { title, options, closed: false, onclick: null };
        created.push(this.rec);
      }
      close() {
        this.rec.closed = true;
      }
    }

    const selected: Array<[string, string]> = [];
    let focused = 0;
    const stop = startSessionAttention({
      subscribeConnections: (listener) => {
        listener([connection]);
        return () => {};
      },
      browser: {
        document: fakeDoc,
        Notification: FakeNotification,
        focusWindow: () => {
          focused += 1;
        },
        onSelectSession: (computerKey, sessionId) => {
          selected.push([computerKey, sessionId]);
        },
      },
    });

    expect(fakeDoc.title).toBe("LinkShell");
    store.setState({ sessions: byId(session("web-1", { state: "waiting" })) });
    expect(fakeDoc.title).toBe("(1) LinkShell");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      title: "会话 web-1",
      options: { tag: "wss://gw#m1:web-1", body: expect.stringContaining("portal") },
    });

    // When the user is actively viewing the focused visible tab, title updates but no redundant OS toast fires.
    fakeDoc.visibilityState = "visible";
    fakeDoc.hasFocus = () => true;
    store.setState({
      sessions: byId(
        session("web-1", { state: "waiting" }),
        session("web-2", { state: "running" }),
      ),
    });
    store.setState({
      sessions: byId(
        session("web-1", { state: "waiting" }),
        session("web-2", { state: "waiting" }),
      ),
    });
    expect(fakeDoc.title).toBe("(2) LinkShell");
    expect(created).toHaveLength(1);

    // Stopping restores the original tab title and closes open notifications.
    stop();
    expect(fakeDoc.title).toBe("LinkShell");
    expect(created[0]?.closed).toBe(true);
    expect(focused).toBe(0);
    expect(selected).toEqual([]);
  });
});
