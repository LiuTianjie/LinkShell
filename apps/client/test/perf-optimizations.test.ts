import { emptyView, type SessionView, type TimelineItem, type WorkflowRecords } from "@linkshell/client-core";
import type { SessionSummary, TerminalInfo, ToolCallContent } from "@linkshell/wire";
import { describe, expect, it, vi } from "vitest";
import { describeTool, describeToolSummary, fileChanges, fileChangeSummary } from "@/lib/describe";
import { sessionTimelineItems } from "@/lib/workflows";

type ToolItem = Extract<TimelineItem, { kind: "tool" }>;

function makeDiffTool(id: string, content: ToolCallContent[]): ToolItem {
  return {
    kind: "tool",
    id,
    title: "Edit file",
    ts: 1000,
    toolKind: "edit",
    status: "completed",
    content,
    output: "",
  };
}

describe("fileChanges WeakMap & lightweight tool summary", () => {
  it("memoizes fileChanges per content array reference and computes O(1) summary counts", () => {
    const content: ToolCallContent[] = [
      { type: "diff", path: "/repo/a.ts", oldText: "const a = 1;\nconst b = 2;", newText: "const a = 1;\nconst b = 3;\nconst c = 4;" },
    ];
    const summary = fileChangeSummary(content);
    expect(summary).toEqual({ added: 2, removed: 1, hasDiff: true });
    expect(fileChangeSummary(content)).toBe(summary);

    const tool = makeDiffTool("t1", content);
    const lightweight = describeToolSummary(tool);
    expect(lightweight.changeSummary).toBe(summary);

    const first = fileChanges(content);
    const second = fileChanges(content);
    expect(second).toBe(first);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ path: "/repo/a.ts", added: 2, removed: 1 });

    // describeTool exposes the same memoized array lazily
    const described = describeTool(tool);
    expect(described.changeSummary).toBe(summary);
    expect(described.changes).toBe(first);
  });
});

describe("sessionTimelineItems WeakMap identity preservation", () => {
  it("returns the original array reference when unchanged and preserves enriched workflow tool identity", () => {
    const plain: TimelineItem[] = [
      { kind: "agent", id: "a1", text: "Hello", ts: 1000, streaming: false },
    ];
    expect(sessionTimelineItems(plain, undefined, undefined)).toBe(plain);

    const wfTool: ToolItem = {
      kind: "tool",
      id: "wf-1",
      title: "Workflow",
      ts: 1000,
      toolKind: "other",
      status: "completed",
      content: [],
      output: "",
      detail: { type: "subagent", action: "spawn" },
    };
    const records: WorkflowRecords = {
      "wf-1": { toolCallId: "wf-1", task: "Audit", startedAt: 1000, lastSeq: 10, workflow: { name: "Audit", state: "running" } },
    };
    const itemsA: TimelineItem[] = [wfTool, { kind: "agent", id: "a2", text: "part 1", ts: 1001, streaming: true }];
    const itemsB: TimelineItem[] = [wfTool, { kind: "agent", id: "a2", text: "part 1 + part 2", ts: 1001, streaming: true }];

    const outA = sessionTimelineItems(itemsA, records, undefined);
    const outB = sessionTimelineItems(itemsB, records, undefined);
    // Streaming chunk updates the tail agent item, but the workflow tool keeps identical reference!
    expect(outA[0]).toBe(outB[0]);
    expect((outA[0] as ToolItem).detail).toMatchObject({ workflow: records["wf-1"]!.workflow, task: "Audit" });

    // When the workflow record updates, a new enriched tool item is produced
    const nextRecords: WorkflowRecords = {
      "wf-1": { toolCallId: "wf-1", task: "Audit", startedAt: 1000, lastSeq: 12, workflow: { name: "Audit", state: "completed" } },
    };
    const outC = sessionTimelineItems(itemsB, nextRecords, undefined);
    expect(outC[0]).not.toBe(outB[0]);
    expect((outC[0] as ToolItem).detail).toMatchObject({ workflow: nextRecords["wf-1"]!.workflow });
  });
});

describe("homeListLiveSignature & attentionViewsSignature", () => {
  const makeSession = (id: string, lastSeq = 1): SessionSummary => ({
    id,
    nativeId: id,
    agent: "codex",
    cwd: "/repo",
    state: "running",
    pendingPermissions: 0,
    createdAt: 1000,
    updatedAt: 1000,
    lastSeq,
    archived: false,
  });

  it("homeListLiveSignature stays stable across streaming text chunks and reacts to promptProgress/tool changes", async () => {
    vi.doMock("expo-sqlite/kv-store", () => ({
      default: { getItemSync: () => null, setItemSync: vi.fn(), removeItemSync: vi.fn() },
    }));
    vi.doMock("react-native", () => ({
      AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
      Platform: { OS: "ios", select: <T>(m: { ios?: T; default?: T }) => m.ios ?? m.default },
    }));
    vi.doMock("../modules/link-layout", () => ({
      setNativeShortcutItems: vi.fn(),
      syncNativeLiveActivity: vi.fn(),
    }));
    const { homeListLiveSignature } = await import("@/lib/session-attention");

    const sessions: Record<string, SessionSummary> = {};
    for (let i = 0; i < 120; i += 1) sessions[`s${i}`] = makeSession(`s${i}`);

    const viewA: SessionView = {
      ...emptyView("s1"),
      lastSeq: 5,
      state: "running",
      turnActive: true,
      items: [{ kind: "agent", id: "m1", text: "Hello", ts: 1000, streaming: true }],
    };
    const viewB: SessionView = {
      ...viewA,
      lastSeq: 6,
      items: [{ kind: "agent", id: "m1", text: "Hello world, more streaming tokens...", ts: 1000, streaming: true }],
    };

    const sigA = homeListLiveSignature(sessions, { s1: viewA }, {});
    const sigB = homeListLiveSignature(sessions, { s1: viewB }, {});
    expect(sigA).toBe(sigB);

    // promptProgress-only change (no view for s2) still updates signature
    const sigC = homeListLiveSignature(sessions, { s1: viewB }, { s2: { clientMessageId: "c1", phase: "sending", afterSeq: 1 } });
    expect(sigC).not.toBe(sigB);
  });

  it("attentionViewsSignature stays stable during plain streaming chunks and flips when turn finishes", async () => {
    vi.doMock("@/lib/client", () => ({
      useActions: () => ({}),
      useClient: vi.fn(),
      useConnection: vi.fn(),
      useSessionSubscriber: vi.fn(),
    }));
    vi.doMock("@/lib/computers", () => ({
      listComputers: () => [],
      reconnectRelays: vi.fn(),
      useComputers: vi.fn(),
    }));
    vi.doMock("@/lib/computer-names", () => ({
      computerDisplayName: () => "Mac",
      useComputerNames: vi.fn(),
    }));
    vi.doMock("@/lib/terminals", () => ({ useTerminals: () => ({ terminals: [], loaded: true }) }));
    vi.doMock("@/lib/live-activity-push", () => ({ useLiveActivityPush: vi.fn() }));
    vi.doMock("@/lib/watch-sync", () => ({ useIOSWatchSync: vi.fn() }));

    const { attentionViewsSignature } = await import("@/components/ios-attention-sync");
    const sessions = { s1: makeSession("s1", 1) };
    const chunk1: SessionView = {
      ...emptyView("s1"),
      lastSeq: 2,
      state: "running",
      turnActive: true,
      items: [{ kind: "agent", id: "m1", text: "chunk 1", ts: 1000, streaming: true }],
    };
    const chunk2: SessionView = {
      ...chunk1,
      lastSeq: 3,
      items: [{ kind: "agent", id: "m1", text: "chunk 1 + chunk 2", ts: 1000, streaming: true }],
    };
    const done: SessionView = {
      ...chunk2,
      lastSeq: 4,
      state: "idle",
      turnActive: false,
      items: [{ kind: "agent", id: "m1", text: "chunk 1 + chunk 2", ts: 1000, streaming: false }],
    };

    expect(attentionViewsSignature(sessions, { s1: chunk1 })).toBe(attentionViewsSignature(sessions, { s1: chunk2 }));
    expect(attentionViewsSignature(sessions, { s1: done })).not.toBe(attentionViewsSignature(sessions, { s1: chunk2 }));
  });
});

describe("shared per-link useTerminals store", () => {
  it("deduplicates terminals.list RPCs across subscribers and cleans up at refcount 0", async () => {
    const subscribers: Array<{ unsub: () => void; getSnapshot: () => { terminals: TerminalInfo[]; loaded: boolean; error: string } }> = [];
    let callCount = 0;
    let onOnlineCount = 0;
    let onChangedCount = 0;
    let offOnlineCalled = 0;
    let offChangedCalled = 0;
    let emitChanged: ((payload: { terminal: TerminalInfo; closed?: boolean }) => void) | undefined;

    const fakeLink = {
      call: vi.fn(async (method: string) => {
        if (method === "terminals.list") {
          callCount += 1;
          return {
            terminals: [{ id: "term-1", title: "zsh", cwd: "/repo", createdAt: 100, cols: 80, rows: 24 }] as TerminalInfo[],
          };
        }
        return {};
      }),
      onOnline: vi.fn(() => {
        onOnlineCount += 1;
        return () => {
          offOnlineCalled += 1;
        };
      }),
      on: vi.fn((event: string, fn: (payload: { terminal: TerminalInfo; closed?: boolean }) => void) => {
        if (event === "terminal.changed") {
          onChangedCount += 1;
          emitChanged = fn;
        }
        return () => {
          offChangedCalled += 1;
        };
      }),
    };

    vi.resetModules();
    vi.doUnmock("@/lib/terminals");
    vi.doMock("react", () => ({
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useSyncExternalStore: <T>(
        subscribe: (listener: () => void) => () => void,
        getSnapshot: () => T,
      ) => {
        const unsub = subscribe(() => {});
        subscribers.push({
          unsub,
          getSnapshot: getSnapshot as () => { terminals: TerminalInfo[]; loaded: boolean; error: string },
        });
        return getSnapshot();
      },
    }));
    vi.doMock("@/lib/client", () => ({
      useConnection: () => ({ link: fakeLink }),
    }));

    const { useTerminals } = await import("@/lib/terminals");

    // Disabled caller subscribes to nothing and fires zero RPCs
    const disabled = useTerminals(false);
    expect(disabled.terminals).toEqual([]);
    expect(disabled.loaded).toBe(false);
    expect(callCount).toBe(0);

    // Three enabled callers share ONE RPC and ONE pair of event listeners
    useTerminals(true);
    useTerminals(true);
    useTerminals(true);
    expect(callCount).toBe(1);
    expect(onOnlineCount).toBe(1);
    expect(onChangedCount).toBe(1);

    await Promise.resolve();
    await Promise.resolve();

    // All three active subscribers see the loaded terminal
    const activeSubs = subscribers.slice(1);
    expect(activeSubs[0]!.getSnapshot().loaded).toBe(true);
    expect(activeSubs[1]!.getSnapshot().terminals.map((t) => t.id)).toEqual(["term-1"]);

    // Live terminal.changed event updates the shared snapshot
    emitChanged?.({
      terminal: { id: "term-2", title: "node", cwd: "/repo", createdAt: 200, cols: 80, rows: 24 } as TerminalInfo,
    });
    expect(activeSubs[2]!.getSnapshot().terminals.map((t) => t.id)).toEqual(["term-2", "term-1"]);

    // Unsubscribing first two keeps listeners alive; third tears down cleanly
    activeSubs[0]!.unsub();
    activeSubs[1]!.unsub();
    expect(offOnlineCalled).toBe(0);
    expect(offChangedCalled).toBe(0);
    activeSubs[2]!.unsub();
    expect(offOnlineCalled).toBe(1);
    expect(offChangedCalled).toBe(1);
  });
});
