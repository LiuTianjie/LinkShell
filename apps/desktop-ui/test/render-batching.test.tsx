import { afterEach, describe, expect, it, vi } from "vitest";
import type { TimelineItem } from "@linkshell/client-core";
import {
  HOST_LOG_FLUSH_MS,
  appendHostLog,
  flushHostLog,
  managementStore,
  parseHostLog,
  setHostLog,
  updateHostLogView,
} from "../src/core";
import { computeSubagentPillKey } from "../src/features/session/SessionComposer";

const line = (second: number, text: string, tag?: string) =>
  `2026-12-22T10:00:${String(second).padStart(2, "0")}.000Z ${tag ? `[${tag}] ` : ""}${text}\n`;

describe("host log batching and incremental parsing", () => {
  afterEach(() => {
    vi.useRealTimers();
    setHostLog("");
  });

  it("collects streamed chunks and writes them once per flush interval", () => {
    vi.useFakeTimers();
    setHostLog(line(1, "start"));
    const writes = vi.fn();
    const unsubscribe = managementStore.subscribe((state, prev) => {
      if (state.log !== prev.log) writes();
    });
    appendHostLog(line(2, "a"));
    appendHostLog(line(3, "b"));
    appendHostLog(line(4, "c"));
    expect(writes).not.toHaveBeenCalled();
    vi.advanceTimersByTime(HOST_LOG_FLUSH_MS);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(managementStore.getState().log).toBe(line(1, "start") + line(2, "a") + line(3, "b") + line(4, "c"));
    unsubscribe();
  });

  it("drops chunks still waiting when a full text replaces the log", () => {
    vi.useFakeTimers();
    setHostLog(line(1, "old"));
    appendHostLog(line(2, "stale"));
    const epoch = managementStore.getState().logEpoch;
    setHostLog(line(5, "fresh"));
    vi.advanceTimersByTime(HOST_LOG_FLUSH_MS * 2);
    flushHostLog();
    expect(managementStore.getState().log).toBe(line(5, "fresh"));
    expect(managementStore.getState().logEpoch).toBe(epoch + 1);
  });

  it("parses a whole log like parseHostLog", () => {
    const text = `cut-off tail of a line\n${line(1, "one", "host")}continued\n${line(2, "two")}`;
    const view = updateHostLogView(undefined, text, 0, 1);
    expect(view.entries.map(({ at, tag, text: t }) => ({ at, tag, text: t }))).toEqual(
      parseHostLog(text).map(({ at, tag, text: t }) => ({ at, tag, text: t })),
    );
  });

  it("re-parses only the tail on append and keeps rows and keys across head trimming", () => {
    const first = line(1, "one") + line(2, "two") + "partial";
    const a = updateHostLogView(undefined, first, 0, 7);
    expect(a.entries.map((e) => e.text)).toEqual(["one", "two\npartial"]);

    // The chunk finishes the line the last flush left open.
    const second = first + " line\n" + line(3, "three");
    const b = updateHostLogView(a, second, 0, 7);
    expect(b.entries.map((e) => e.text)).toEqual(["one", "two\npartial line", "three"]);
    expect(b.entries[0]).toBe(a.entries[0]);

    // The size cap cut the first entry away: the others keep their objects and keys.
    const cut = line(1, "one").length;
    const c = updateHostLogView(b, second.slice(cut) + line(4, "four"), cut, 7);
    expect(c.entries.map((e) => e.text)).toEqual(["two\npartial line", "three", "four"]);
    expect(c.entries[0]).toBe(b.entries[1]);
    // The last entry is parsed again (a chunk may extend it) but keeps its key.
    expect(c.entries[1]!.key).toBe(b.entries[2]!.key);

    // Nothing new: the same view comes back.
    expect(updateHostLogView(c, second.slice(cut) + line(4, "four"), cut, 7)).toBe(c);
    // A replaced log starts over with new keys.
    const d = updateHostLogView(c, line(9, "nine"), 0, 8);
    expect(d.entries).toHaveLength(1);
    expect(d.entries[0]!.key).toBe("8:0");
  });
});

describe("subagent pill key", () => {
  const spawn = (id: string, status: "in_progress" | "completed"): TimelineItem =>
    ({
      kind: "tool",
      id,
      title: "Task",
      toolKind: "think",
      status,
      content: [],
      ts: 1,
      detail: { type: "subagent", action: "spawn", name: `worker ${id}`, agentType: "researcher" },
    }) as unknown as TimelineItem;

  it("is computed once per items array and recomputed for a new one", () => {
    const items = [spawn("t1", "in_progress")];
    const key = computeSubagentPillKey(items);
    expect(key).toBe("1\u00001\u0000t1\u0000worker t1\u0000researcher");
    // The cache is keyed by the array: a mutated copy would be a new array in the store.
    expect(computeSubagentPillKey(items)).toBe(key);
    const next = [spawn("t1", "completed")];
    expect(computeSubagentPillKey(next)).toBe("1\u00000\u0000t1\u0000worker t1\u0000researcher");
    expect(computeSubagentPillKey([])).toBe("");
  });
});
