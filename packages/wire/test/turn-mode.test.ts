import { describe, expect, it } from "vitest";
import { sessionEventSchema, sessionUpdateSchema, TURN_MODES } from "../src/index.js";

describe("ls_turn.mode", () => {
  it("carries a known mode, and a mode this version doesn't know, as given", () => {
    for (const mode of [...TURN_MODES, "future-mode"]) {
      expect(sessionUpdateSchema.parse({ sessionUpdate: "ls_turn", state: "started", mode })).toEqual({ sessionUpdate: "ls_turn", state: "started", mode });
    }
  });

  it("still reads a turn without one, as older hosts send it", () => {
    expect(sessionUpdateSchema.parse({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn", parentToolCallId: "t1" }))
      .toEqual({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn", parentToolCallId: "t1" });
  });

  it("drops a malformed mode instead of failing the whole update", () => {
    for (const mode of [42, { name: "boost" }, null, "x".repeat(65)]) {
      const parsed = sessionUpdateSchema.safeParse({ sessionUpdate: "ls_turn", state: "started", turnId: "t", mode });
      expect(parsed.success).toBe(true);
      expect(parsed.data).toEqual({ sessionUpdate: "ls_turn", state: "started", turnId: "t" });
    }
    expect(sessionEventSchema.safeParse({ sessionId: "a:b", seq: 1, ts: 1, update: { sessionUpdate: "ls_turn", state: "started", mode: 7 } }).success).toBe(true);
  });
});
