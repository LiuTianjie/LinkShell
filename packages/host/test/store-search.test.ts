import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostStore } from "../src/store.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function openStore() {
  const dir = mkdtempSync(join(tmpdir(), "lsh-search-"));
  dirs.push(dir);
  return new HostStore(join(dir, "state.db"));
}
const session = (store: HostStore, id: string, updatedAt: number, archived = false) => {
  store.upsertSession({ id, agent: "codex", nativeId: id, cwd: "/w", createdAt: updatedAt, updatedAt });
  if (archived) store.patchSession(id, { archived: true });
};
const say = (store: HostStore, id: string, role: "user" | "agent", text: string, ts: number) =>
  store.appendEvent(id, { sessionUpdate: role === "user" ? "user_message_chunk" : "agent_message_chunk", messageId: `${id}-${ts}`, content: { type: "text", text } }, ts);

describe("searching message text", () => {
  it("finds the latest match of each session, newest session first, in Chinese and English", () => {
    const store = openStore();
    try {
      session(store, "a", 1000);
      session(store, "b", 2000);
      say(store, "a", "user", "给购物车加上优惠券支持", 1001);
      say(store, "a", "agent", "已经接入 Stripe 的支付回调。", 1002);
      say(store, "b", "agent", "The STRIPE webhook now verifies signatures.", 2001);
      // Activity decides the order, not creation.
      const hits = store.searchMessages("stripe").results;
      expect(hits.map((hit) => hit.sessionId)).toEqual(["b", "a"]);
      expect(hits[0]).toMatchObject({ role: "agent", snippet: "The STRIPE webhook now verifies signatures." });
      expect(store.searchMessages("优惠券").results).toMatchObject([{ sessionId: "a", role: "user" }]);
    } finally {
      store.close();
    }
  });

  it("takes wildcards and quotes literally and skips thoughts, sub-agents and archived sessions", () => {
    const store = openStore();
    try {
      session(store, "a", 1000);
      session(store, "old", 500, true);
      say(store, "a", "agent", 'discount is 10% and the key is "SPRING_1"', 1001);
      say(store, "old", "agent", "archived 10% note", 501);
      store.appendEvent("a", { sessionUpdate: "agent_thought_chunk", messageId: "t", content: { type: "text", text: "secret plan" } }, 1002);
      store.appendEvent("a", { sessionUpdate: "agent_message_chunk", parentToolCallId: "sub", messageId: "s", content: { type: "text", text: "from a subagent" } }, 1003);
      expect(store.searchMessages("10%").results.map((hit) => hit.sessionId)).toEqual(["a"]);
      expect(store.searchMessages('"SPRING_1"').results).toHaveLength(1);
      expect(store.searchMessages("1_%").results).toHaveLength(0);
      expect(store.searchMessages("secret plan").results).toHaveLength(0);
      expect(store.searchMessages("subagent").results).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("stops at the limit and says more may match", () => {
    const store = openStore();
    try {
      for (let i = 0; i < 5; i += 1) {
        session(store, `s${i}`, 1000 + i);
        say(store, `s${i}`, "user", `needle ${i}`, 1000 + i);
      }
      const { results, truncated } = store.searchMessages("needle", 3);
      expect(results.map((hit) => hit.sessionId)).toEqual(["s4", "s3", "s2"]);
      expect(truncated).toBe(true);
    } finally {
      store.close();
    }
  });

  it("finds older matches even when newer messages match JSON field names", () => {
    const store = openStore();
    try {
      session(store, "s1", 2000);
      say(store, "s1", "user", "parse plain text here", 1000);
      for (let i = 1; i <= 12; i += 1) {
        say(store, "s1", "agent", `unrelated reply ${i}`, 1000 + i);
      }
      const { results } = store.searchMessages("text");
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ sessionId: "s1", role: "user", snippet: "parse plain text here" });
      expect(store.searchMessages("").results).toEqual([]);
    } finally {
      store.close();
    }
  });
});
