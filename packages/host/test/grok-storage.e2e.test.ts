import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { grokAdapter } from "../src/drivers/acp/agents/grok.js";
import { AcpDriver, type AcpAgentSpec } from "../src/drivers/acp/driver.js";
import { connectHost } from "../src/rpc/client.js";
import { startHost, type RunningHost } from "../src/host.js";
import { HostStore } from "../src/store.js";

// Grok keeps its sessions in files and has no ACP method to delete one, so the
// host reads those files to notice a session deleted in Grok. Grok 1.x groups
// them by working directory; 2.x keeps them flat under agent-host.

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url));
chmodSync(FAKE_ACP, 0o755);

const spec: AcpAgentSpec = { id: "grok", label: "Grok", tier: "remote", command: "grok", args: [], discover: true, cachedAuthMethod: "cached_token", adapter: grokAdapter };
const cwd = "/w/app";
const entry = (title: string) => ({ cwd, title, updatedAt: "2026-12-20T00:00:00.000Z", mode: "default", model: "fast", history: [{ role: "user", id: `${title}-1`, text: title }] });

const homes: string[] = [];
let running: RunningHost | undefined;

function machine() {
  const home = mkdtempSync(join(tmpdir(), "lsh-grok-"));
  homes.push(home);
  mkdirSync(join(home, "bin"));
  symlinkSync(FAKE_ACP, join(home, "bin", "grok"));
  mkdirSync(join(home, "linkshell"));
  const grok = join(home, ".grok");
  return {
    home,
    database: join(home, "linkshell", "state.db"),
    /** What Grok would answer to session/list. */
    lists(sessions: Record<string, unknown>) { writeFileSync(join(home, "store.json"), JSON.stringify(sessions)); },
    grouped(id: string) { mkdirSync(join(grok, "sessions", encodeURIComponent(cwd), id), { recursive: true }); },
    flat(id: string) { mkdirSync(join(grok, "agent-host", "sessions", id), { recursive: true }); },
    erase(id: string) {
      rmSync(join(grok, "sessions", encodeURIComponent(cwd), id), { recursive: true, force: true });
      rmSync(join(grok, "agent-host", "sessions", id), { recursive: true, force: true });
    },
  };
}

/** Starts a host on that machine and returns the Grok sessions it shows once discovery has run. */
async function shown(home: string): Promise<string[]> {
  await running?.stop();
  const env = { ...process.env, HOME: home, GROK_HOME: "", PATH: `${join(home, "bin")}${delimiter}${process.env.PATH}`, FAKE_ACP_STORE: join(home, "store.json") };
  running = await startHost({ home: join(home, "linkshell"), version: "test", discoveryIntervalMs: 0, drivers: () => [new AcpDriver(spec, { env, hostVersion: "test" })], log: () => {} });
  const client = await connectHost(running.paths.hostSocket);
  const { sessions } = await client.call("sessions.list", {});
  return sessions.map((session) => session.nativeId).sort();
}

afterEach(async () => {
  await running?.stop();
  running = undefined;
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("Grok's session folders", () => {
  it("shows sessions kept in Grok 1.x's and in Grok 2.x's layout", async () => {
    const m = machine();
    m.lists({ old: entry("old"), new: entry("new") });
    m.grouped("old");
    m.flat("new");
    expect(await shown(m.home)).toEqual(["new", "old"]);
    // After a restart the host knows them from its own state and checks each against Grok's files.
    expect(await shown(m.home)).toEqual(["new", "old"]);
  });

  it("keeps what Grok lists when its files are somewhere the host does not know", async () => {
    const m = machine();
    m.lists({ old: entry("old"), moved: entry("moved"), unlisted: entry("unlisted") });
    m.grouped("old");
    m.grouped("unlisted");
    expect(await shown(m.home)).toEqual(["moved", "old", "unlisted"]);
    // Grok stops listing one and its files are not where the host looks: with
    // "moved" also not there, the host can't tell a deleted session from a moved one.
    m.lists({ old: entry("old"), moved: entry("moved") });
    m.erase("unlisted");
    expect(await shown(m.home)).toEqual(["moved", "old", "unlisted"]);
  });

  it("hides a session deleted in Grok without forgetting it", async () => {
    const m = machine();
    m.lists({ kept: entry("kept"), gone: entry("gone") });
    m.grouped("kept");
    m.flat("gone");
    expect(await shown(m.home)).toEqual(["gone", "kept"]);

    m.lists({ kept: entry("kept") });
    m.erase("gone");
    expect(await shown(m.home)).toEqual(["kept"]);
    await running!.stop();
    const store = new HostStore(m.database);
    expect(store.isRemoved("grok:gone")).toBe(false);
    expect(store.getSession("grok:gone")).toBeDefined();
    store.close();

    m.lists({ kept: entry("kept"), gone: entry("gone") });
    m.flat("gone");
    expect(await shown(m.home)).toEqual(["gone", "kept"]);
  });

  it("brings back 2.x sessions an earlier host dropped, and nothing the user deleted", async () => {
    const m = machine();
    m.lists({ dropped: entry("dropped"), deleted: entry("deleted"), later: entry("later") });
    m.flat("dropped");
    m.grouped("deleted");
    m.flat("later");
    // An earlier host: "dropped" was not where it looked; "deleted" was, so only the user can have removed it.
    const before = new HostStore(m.database);
    before.removeSession("grok:dropped");
    before.removeSession("grok:deleted");
    before.close();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(await shown(m.home)).toEqual(["dropped", "later"]);
    const client = await connectHost(running!.paths.hostSocket);
    await client.call("sessions.delete", { sessionId: "grok:later" });
    expect(await shown(m.home)).toEqual(["dropped"]);
  });
});
