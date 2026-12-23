import { describe, expect, it } from "vitest";
import {
  createTerminalReplay,
  type TerminalReplayPage,
  type TerminalReplayProblem,
  type TerminalReplayTarget,
} from "../src/terminal-replay.js";

const { restoreTerminalState, restoreTerminalRecording } = createTerminalReplay(
  (problem: TerminalReplayProblem) => new Error(`replay:${problem}`),
);

function target() {
  const actions: unknown[][] = [];
  const terminal: TerminalReplayTarget = {
    async beginReplay(reset) {
      actions.push(["begin", reset]);
    },
    async replay(data, cols, rows) {
      actions.push(["write", data, cols, rows]);
    },
    async endReplay() {
      actions.push(["end"]);
    },
  };
  return { terminal, actions };
}

const frame = (n: number, data: string, cols = 80, rows = 24) => ({ frame: n, cols, rows, data });

describe("restoreTerminalState", () => {
  it("writes one saved state chunk by chunk at its geometry, from a clean terminal", async () => {
    const { terminal, actions } = target();
    const offsets: number[] = [];
    await restoreTerminalState(terminal, { length: 5, cols: 100, rows: 30 }, async (offset) => {
      offsets.push(offset);
      return offset === 0 ? { data: "abc", nextOffset: 3, done: false } : { data: "de", nextOffset: 5, done: true };
    });
    expect(offsets).toEqual([0, 3]);
    expect(actions).toEqual([["begin", true], ["write", "abc", 100, 30], ["write", "de", 100, 30], ["end"]]);
  });

  it("loads nothing for an empty state but still opens and closes the replay", async () => {
    const { terminal, actions } = target();
    await restoreTerminalState(terminal, { length: 0, cols: 80, rows: 24 }, async () => {
      throw new Error("must not load");
    });
    expect(actions).toEqual([["begin", true], ["end"]]);
  });

  it.each([
    ["an empty page", { data: "", nextOffset: 0, done: false }],
    ["an offset that skips ahead", { data: "abc", nextOffset: 4, done: false }],
    ["an offset past the end", { data: "abcdef", nextOffset: 6, done: true }],
    ["a page that says done too early", { data: "abc", nextOffset: 3, done: true }],
  ])("rejects %s and still ends the replay", async (_name, page) => {
    const { terminal, actions } = target();
    await expect(restoreTerminalState(terminal, { length: 5, cols: 80, rows: 24 }, async () => page)).rejects.toThrow(
      "replay:state_incomplete",
    );
    expect(actions).toEqual([["begin", true], ["end"]]);
  });

  it("rejects a last page that does not say it is the last", async () => {
    const { terminal } = target();
    await expect(
      restoreTerminalState(terminal, { length: 3, cols: 80, rows: 24 }, async () => ({ data: "abc", nextOffset: 3, done: false })),
    ).rejects.toThrow("replay:state_incomplete");
  });

  it("stops before loading when the view is already gone, and before writing a page that arrived too late", async () => {
    const gone = target();
    let loads = 0;
    await expect(
      restoreTerminalState(
        gone.terminal,
        { length: 3, cols: 80, rows: 24 },
        async () => {
          loads += 1;
          return { data: "abc", nextOffset: 3, done: true };
        },
        () => false,
      ),
    ).rejects.toThrow("replay:cancelled");
    expect(loads).toBe(0);
    expect(gone.actions).toEqual([["begin", true], ["end"]]);

    const late = target();
    let current = true;
    await expect(
      restoreTerminalState(
        late.terminal,
        { length: 3, cols: 80, rows: 24 },
        async () => {
          current = false;
          return { data: "abc", nextOffset: 3, done: true };
        },
        () => current,
      ),
    ).rejects.toThrow("replay:cancelled");
    expect(late.actions).toEqual([["begin", true], ["end"]]);
  });

  it("ends the replay when a page request fails, and passes the failure on", async () => {
    const { terminal, actions } = target();
    await expect(
      restoreTerminalState(terminal, { length: 3, cols: 80, rows: 24 }, async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    expect(actions).toEqual([["begin", true], ["end"]]);
  });
});

describe("restoreTerminalRecording", () => {
  it("replays frames across pages, one write per run of the same geometry", async () => {
    const { terminal, actions } = target();
    const requests: number[][] = [];
    const pages: Record<number, TerminalReplayPage> = {
      0: { frames: [frame(1, "a"), frame(2, "b"), frame(3, "c", 120, 40), frame(4, "d", 120, 40)], nextFrame: 4, done: false },
      4: { frames: [frame(5, "e", 120, 40), frame(6, "", 80, 24)], nextFrame: 6, done: true },
    };
    await restoreTerminalRecording(terminal, { afterFrame: 0, throughFrame: 6 }, async (after, through) => {
      requests.push([after, through]);
      return pages[after]!;
    });
    expect(requests).toEqual([
      [0, 6],
      [4, 6],
    ]);
    expect(actions).toEqual([
      ["begin", true],
      ["write", "ab", 80, 24],
      ["write", "cd", 120, 40],
      ["write", "e", 120, 40],
      // A resize with no output is still a frame: the geometry has to arrive.
      ["write", "", 80, 24],
      ["end"],
    ]);
  });

  it("keeps what is on screen when resuming after a frame already received", async () => {
    const { terminal, actions } = target();
    await restoreTerminalRecording(terminal, { afterFrame: 7, throughFrame: 8 }, async () => ({
      frames: [frame(8, "tail")],
      nextFrame: 8,
      done: true,
    }));
    expect(actions).toEqual([["begin", false], ["write", "tail", 80, 24], ["end"]]);
  });

  it("asks for nothing when there is nothing after the frame already received", async () => {
    const { terminal, actions } = target();
    await restoreTerminalRecording(terminal, { afterFrame: 4, throughFrame: 4 }, async () => {
      throw new Error("must not load");
    });
    expect(actions).toEqual([["begin", false], ["end"]]);
  });

  it.each<[string, TerminalReplayPage, string]>([
    ["a page with no frames", { frames: [], nextFrame: 2, done: false }, "recording_incomplete"],
    ["a page that does not advance", { frames: [frame(1, "a")], nextFrame: 0, done: false }, "recording_incomplete"],
    ["a page that runs past the range", { frames: [frame(1, "a")], nextFrame: 9, done: false }, "recording_incomplete"],
    ["a missing frame", { frames: [frame(1, "a"), frame(3, "c")], nextFrame: 3, done: true }, "recording_out_of_order"],
    ["a repeated frame", { frames: [frame(1, "a"), frame(1, "a")], nextFrame: 2, done: false }, "recording_out_of_order"],
    ["a frame without a size", { frames: [frame(1, "a", 0, 24)], nextFrame: 1, done: false }, "recording_out_of_order"],
    ["frames that stop short of the page's end", { frames: [frame(1, "a")], nextFrame: 2, done: false }, "recording_range_mismatch"],
    ["a page that says done too early", { frames: [frame(1, "a")], nextFrame: 1, done: true }, "recording_range_mismatch"],
  ])("rejects %s and still ends the replay", async (_name, page, problem) => {
    const { terminal, actions } = target();
    await expect(
      restoreTerminalRecording(terminal, { afterFrame: 0, throughFrame: 3 }, async () => page),
    ).rejects.toThrow(`replay:${problem}`);
    expect(actions[0]).toEqual(["begin", true]);
    expect(actions.at(-1)).toEqual(["end"]);
    // Nothing of a page that fails its checks reaches the terminal.
    expect(actions.filter((action) => action[0] === "write")).toEqual([]);
  });

  it("writes the pages that were good before one that is not", async () => {
    const { terminal, actions } = target();
    await expect(
      restoreTerminalRecording(terminal, { afterFrame: 0, throughFrame: 3 }, async (after) =>
        after === 0
          ? { frames: [frame(1, "a")], nextFrame: 1, done: false }
          : { frames: [frame(3, "c")], nextFrame: 3, done: true },
      ),
    ).rejects.toThrow("replay:recording_out_of_order");
    expect(actions).toEqual([["begin", true], ["write", "a", 80, 24], ["end"]]);
  });

  it("does not feed a page that arrived after the view was replaced", async () => {
    const { terminal, actions } = target();
    let current = true;
    await expect(
      restoreTerminalRecording(
        terminal,
        { afterFrame: 0, throughFrame: 1 },
        async () => {
          current = false;
          return { frames: [frame(1, "late")], nextFrame: 1, done: true };
        },
        () => current,
      ),
    ).rejects.toThrow("replay:cancelled");
    expect(actions).toEqual([["begin", true], ["end"]]);
  });

  it("ends the replay when the terminal itself fails to take a write", async () => {
    const actions: unknown[][] = [];
    const terminal: TerminalReplayTarget = {
      async beginReplay() {
        actions.push(["begin"]);
      },
      async replay() {
        throw new Error("view destroyed");
      },
      async endReplay() {
        actions.push(["end"]);
      },
    };
    await expect(
      restoreTerminalRecording(terminal, { afterFrame: 0, throughFrame: 1 }, async () => ({
        frames: [frame(1, "a")],
        nextFrame: 1,
        done: true,
      })),
    ).rejects.toThrow("view destroyed");
    expect(actions).toEqual([["begin"], ["end"]]);
  });
});
