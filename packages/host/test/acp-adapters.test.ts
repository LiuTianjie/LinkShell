import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AcpAdapterContext } from "../src/drivers/acp/adapter.js";
import { grokAdapter } from "../src/drivers/acp/agents/grok.js";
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
  const context: AcpAdapterContext = {
    label: "Grok", command, env: { HOME: home },
    rpc: async () => { throw new Error("not connected"); },
    sessionState: () => ({ get: () => undefined, set: () => {} }),
    approvePermissions: () => {},
    log: (message) => { logs.push(message); },
  };
  const adapter = grokAdapter(context);
  return {
    adapter, logs,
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
