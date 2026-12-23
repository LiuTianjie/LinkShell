import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AcpAdapterContext } from "../src/drivers/acp/adapter.js";
import { grokAdapter, grokUsage } from "../src/drivers/acp/agents/grok.js";
import { isNoAskMode, isPlanMode, modeName } from "../src/drivers/acp/modes.js";
import { AcpDriver } from "../src/drivers/acp/driver.js";

const cwd = "/w/app";
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A Grok adapter on a machine of its own, with what Grok would answer to session/list fed by hand. */
function grok(command = "grok") {
  const home = mkdtempSync(join(tmpdir(), "lsh-grok-adapter-"));
  homes.push(home);
  const root = join(home, ".grok");
  const logs: string[] = [];
  const kept = new Map<string, string>();
  const reopened: string[] = [];
  const context: AcpAdapterContext = {
    label: "Grok", command, env: { HOME: home },
    rpc: async () => { throw new Error("not connected"); },
    sessionState: (id) => ({ get: (key) => kept.get(`${id}/${key}`), set: (key, value) => { kept.set(`${id}/${key}`, value); } }),
    approvePermissions: () => {},
    reopenSession: async (id) => { reopened.push(id); },
    log: (message) => { logs.push(message); },
  };
  const adapter = grokAdapter(context);
  return {
    adapter, logs, reopened,
    of: (id: string) => adapter.sessionInStorage!(id, cwd),
    lists(ids: string[], whole = true) {
      const pass = adapter.listPass!(whole)!;
      for (const id of ids) pass.saw(id, cwd);
      pass.end();
    },
    grouped(id: string, dir = encodeURIComponent(cwd)) { mkdirSync(join(root, "sessions", dir, id), { recursive: true }); },
    flat(id: string) { mkdirSync(join(root, "agent-host", "sessions", id), { recursive: true }); },
  };
}

describe("Grok's adapter", () => {
  it("finds a session in Grok 1.x's layout and in 2.x's, and misses one that is in neither", () => {
    const g = grok();
    g.grouped("old");
    g.grouped("slugged", "a-long-directory-3f9a");
    g.flat("new");
    // Until Grok has answered a list, its files are not read as the whole truth.
    expect(g.of("gone")).toBe("unknown");
    g.lists([]);
    expect(["old", "slugged", "new", "gone"].map(g.of)).toEqual(["available", "available", "available", "missing"]);
  });

  it("cannot say when there are no session folders to read", () => {
    const g = grok();
    g.lists([]);
    expect(g.of("any")).toBe("unknown");
  });

  it("takes Grok's list over its files, and stops reading them while Grok lists a session they don't have", () => {
    const g = grok();
    g.grouped("old");
    g.lists(["old", "moved"]);
    expect(g.of("moved")).toBe("available");
    expect(g.of("gone")).toBe("unknown");
    expect(g.logs).toHaveLength(1);
    // One directory's pass adds to what was listed and can't clear the doubt.
    g.lists(["old"], false);
    expect([g.of("moved"), g.of("gone")]).toEqual(["available", "unknown"]);
    g.lists(["old"]);
    expect([g.of("moved"), g.of("gone")]).toEqual(["missing", "missing"]);
    expect(g.logs).toHaveLength(1);
  });

  it("calls a removal mistaken only for a session in 2.x's layout that 1.x's folders don't have", () => {
    const g = grok();
    g.flat("dropped");
    expect(g.adapter.removalMistaken!("dropped", cwd)).toBe(false);
    g.grouped("deleted");
    g.flat("both");
    g.grouped("both");
    expect(["dropped", "deleted", "both"].map((id) => g.adapter.removalMistaken!(id, cwd))).toEqual([true, false, false]);
  });

  it("reads no files for a stand-in command", () => {
    const g = grok("/opt/stand-in");
    g.flat("new");
    expect(g.adapter.listPass!(true)).toBeUndefined();
    expect(g.of("gone")).toBe("unknown");
    expect(g.adapter.removalMistaken!("new", cwd)).toBe(false);
  });
});

describe("Grok's always-approve", () => {
  const modes = { id: "mode", name: "Mode", category: "mode" as const, current: "default", values: [{ value: "default", name: "Default" }, { value: "yolo", name: "Auto-Approve All" }], source: "modes" as const };
  const once = { optionId: "once", name: "Yes", kind: "allow_once" };
  const always = { optionId: "always", name: "Always allow", kind: "allow_always" };

  it("answers with the option that allows once, and leaves a request that only offers a lasting one to the user", async () => {
    const g = grok();
    expect(g.adapter.autoPermissionOption!("s", [always, once])).toBeUndefined();
    await g.adapter.selectMode!("s", modes, "yolo");
    expect(g.adapter.autoPermissionOption!("s", [always, once])).toBe("once");
    expect(g.adapter.autoPermissionOption!("s", [always, { optionId: "no", name: "No", kind: "reject_once" }])).toBeUndefined();
    expect(g.adapter.autoPermissionOption!("s", [{ optionId: "approve", name: "Approve" }, { optionId: "approve-always", name: "Always approve" }])).toBe("approve");
  });

  it("tells Grok when a session is loaded: on for one that has it, off for one that had it, nothing for one that never did or is new", async () => {
    const g = grok();
    expect(g.adapter.sessionMeta!()).toEqual({ _meta: { askUserQuestion: true } });
    expect(g.adapter.sessionMeta!("never")).toEqual({ _meta: { askUserQuestion: true } });
    await g.adapter.selectMode!("s", modes, "yolo");
    expect(g.adapter.sessionMeta!("s")).toEqual({ _meta: { askUserQuestion: true, yoloMode: true } });
    // Grok has it on now, so turning it off has the session opened again, and that load says so.
    await g.adapter.selectMode!("s", modes, "default");
    expect(g.reopened).toEqual(["s"]);
    expect(g.adapter.sessionMeta!("s")).toEqual({ _meta: { askUserQuestion: true, yoloMode: false } });
    expect(g.adapter.autoPermissionOption!("s", [once])).toBeUndefined();
  });

  it("does not have a session opened again that Grok was never told about", async () => {
    const g = grok();
    await g.adapter.selectMode!("s", modes, "yolo");
    await g.adapter.selectMode!("s", modes, "default");
    expect(g.reopened).toEqual([]);
  });
});

describe("Grok's token counts", () => {
  it("reads each spelling Grok documents into ACP's usage, with the total it leaves out", () => {
    expect(grokUsage({ inputTokens: 120, outputTokens: 30, cacheReadTokens: 80, cacheWriteTokens: 5, reasoningTokens: 7 }))
      .toEqual({ totalTokens: 150, inputTokens: 120, outputTokens: 30, cachedReadTokens: 80, cachedWriteTokens: 5, thoughtTokens: 7 });
    expect(grokUsage({ input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 4, total_tokens: 16 }))
      .toEqual({ totalTokens: 16, inputTokens: 10, outputTokens: 2, cachedReadTokens: 4 });
    expect(grokUsage({ inputTokens: 1 })).toBeUndefined();
    expect(grokUsage({ inputTokens: -1, outputTokens: 2 })).toBeUndefined();
    expect(grokUsage(undefined)).toBeUndefined();
  });

  it("counts an update of Grok's that names no session, and leaves other agents' notifications alone", () => {
    const g = grok();
    expect(g.adapter.notification!("_x.ai/session/update", { update: { sessionUpdate: "session_recap" } })).toEqual({ sessionId: "", unmapped: "_x.ai/session/update:session_recap" });
    expect(g.adapter.notification!("x.ai/session_notification", { sessionId: "s" })).toBeUndefined();
  });
});

describe("a mode's name", () => {
  it("is what follows the # of a URL, or its last segment", () => {
    expect(modeName("https://agentclientprotocol.com/protocol/session-modes#plan")).toBe("plan");
    expect(modeName("https://agent.test/modes/autopilot/")).toBe("autopilot");
    expect(modeName("plan")).toBe("plan");
    expect(modeName("team/plan#2")).toBe("team/plan#2");
    expect(isPlanMode("https://agentclientprotocol.com/protocol/session-modes#plan")).toBe(true);
    expect(isPlanMode("https://agentclientprotocol.com/protocol/session-modes#agent")).toBe(false);
    expect(isNoAskMode("https://agent.test/session-modes#bypassPermissions")).toBe(true);
    expect(isNoAskMode("https://agent.test/session-modes#autopilot")).toBe(false);
  });
});

describe("the generic ACP driver's session availability", () => {
  const spec = { id: "plain", label: "Plain", tier: "remote" as const, command: "plain-agent", args: [] };

  it("cannot say without an adapter that reads the agent's records", () => {
    expect(new AcpDriver(spec, { hostVersion: "test" }).nativeSessionAvailability("any", cwd)).toBe("unknown");
  });

  it("does not judge a session in a turn by the agent's files", () => {
    const g = grok();
    g.flat("kept");
    g.lists([]);
    const driver = new AcpDriver({ ...spec, adapter: () => g.adapter }, { hostVersion: "test" });
    expect(driver.nativeSessionAvailability("gone", cwd)).toBe("missing");
    expect(driver.nativeSessionAvailability("gone", cwd, true)).toBe("unknown");
    expect(driver.nativeSessionAvailability("kept", cwd, true)).toBe("unknown");
  });
});
