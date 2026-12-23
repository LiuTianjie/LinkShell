import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  acpInitializeShape, addedTraces, agentsNamedIn, agyLayout, ALLOWED_METHODS, assertAllowed, assertNoUserData, BASELINE_SETS, baselineSet, claudeRecordShape, claudeRecordTypes, codexRollouts,
  compareSnapshots, geminiChatIsIdle, geminiProjectFolder, grokLayout, linkChain, listFailure, mergedBaseline, ownTraces, probeAcp, probeCodex, ProbeConnection, ProbeRpcError,
  removeOwnTraces, safeName, shapeOf, traceState, withoutClaudeEnv, type ProbeLaunch, type Snapshot, type TraceWatch,
} from "../scripts/agent-probe-core.js";

const fakeAcp = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url));
const secret = { home: "/Users/alice", user: "alice" };
const directories: string[] = [];
const temporary = () => { const directory = mkdtempSync(join(tmpdir(), "ls-probe-")); directories.push(directory); return directory; };
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

const sessionId = "0f8fad5b-d9cb-469f-a165-70867728950e";
/** A fake agent whose store holds the kind of thing a snapshot must never repeat, and a log of every method it was sent. */
function fakeAgent(extra: Record<string, string> = {}): { launch: ProbeLaunch; sent: () => string[] } {
  const directory = temporary();
  const store = join(directory, "store.json"), log = join(directory, "calls.log");
  writeFileSync(store, JSON.stringify({
    [sessionId]: { cwd: "/Users/alice/secret-project", title: "Rotate the production API key", updatedAt: "2026-12-01T00:00:00.000Z", mode: "default", model: "fast", history: [{ role: "user", id: "m1", text: "token sk-live-123" }] },
  }));
  return {
    launch: { command: process.execPath, args: [fakeAcp], env: { ...process.env, FAKE_ACP_STORE: store, FAKE_ACP_CALL_LOG: log, ...extra }, cwd: directory },
    sent: () => { try { return readFileSync(log, "utf8").trim().split("\n").filter(Boolean); } catch { return []; } },
  };
}
const options = (launch: ProbeLaunch) => ({ launch, version: "1.2.3", clientVersion: "0.0.0", secret });

describe("what may be sent to a real agent", () => {
  it("is initialize and session/list, and for Codex the handshake and its two read-only lists", () => {
    expect(ALLOWED_METHODS).toEqual({ acp: ["initialize", "session/list"], codex: ["initialize", "initialized", "thread/list", "model/list"] });
  });

  it("refuses everything else by name", () => {
    for (const method of ["session/new", "session/load", "session/resume", "session/prompt", "session/delete", "session/fork", "authenticate", "auth/login", "logout", "auth/logout", "_x.ai/btw", "_x.ai/logout", "thread/list", "initialized", "", "Initialize"]) {
      expect(() => assertAllowed("acp", method), method).toThrow(/not on the acp allowlist/);
    }
    for (const method of ["thread/start", "thread/resume", "thread/read", "thread/delete", "thread/archive", "turn/start", "account/read", "account/logout", "config/read", "session/list"]) {
      expect(() => assertAllowed("codex", method), method).toThrow(/not on the codex allowlist/);
    }
    for (const method of ALLOWED_METHODS.acp) expect(() => assertAllowed("acp", method)).not.toThrow();
    for (const method of ALLOWED_METHODS.codex) expect(() => assertAllowed("codex", method)).not.toThrow();
  });

  it("checks before a byte is written: a refused method never reaches the agent", async () => {
    const agent = fakeAgent();
    const connection = new ProbeConnection("acp", agent.launch);
    try {
      await connection.request("initialize", { protocolVersion: 1 });
      for (const method of ["session/new", "authenticate", "logout", "_x.ai/btw"]) {
        expect(() => connection.request(method, {})).toThrow(/allowlist/);
        expect(() => connection.notify(method, {})).toThrow(/allowlist/);
      }
      await connection.request("session/list", {});
    } finally {
      await connection.close();
    }
    expect(agent.sent()).toEqual(["initialize", "session/list"]);
  });

  it("sends Codex its JSONL without the version field, and only allowed methods", async () => {
    const directory = temporary();
    const log = join(directory, "lines.log");
    // Answers every request with its own method name and keeps each line it was sent.
    const echo = `const fs=require("fs");require("readline").createInterface({input:process.stdin}).on("line",l=>{fs.appendFileSync(${JSON.stringify(log)},l+"\\n");const m=JSON.parse(l);if(m.id!==undefined)process.stdout.write(JSON.stringify({id:m.id,result:{userAgent:"x",codexHome:"/Users/alice/.codex",data:[{id:"${sessionId}",preview:"private words",cwd:"/Users/alice/work"}],nextCursor:null}})+"\\n")})`;
    const probed = await probeCodex({ ...options({ command: process.execPath, args: ["-e", echo], env: process.env, cwd: directory }), codexHome: join(directory, "none") });
    const lines = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { jsonrpc?: string; method: string });
    expect(lines.map((line) => line.method)).toEqual(["initialize", "initialized", "thread/list", "model/list"]);
    expect(lines.every((line) => line.jsonrpc === undefined)).toBe(true);
    expect(probed.snapshot.initialize).toEqual({ resultKeys: ["codexHome", "data", "nextCursor", "userAgent"] });
    expect(probed.snapshot.local).toMatchObject({ threadList: { ok: true, items: "some", itemKeys: ["cwd", "id", "preview"] }, layout: { source: "list", sessions: "some", hitRate: 0 } });
    expect(JSON.stringify(probed.snapshot)).not.toMatch(/alice|private words|0f8fad5b/);
    expect(probed.warnings.join("\n")).toMatch(/ALERT: only 0%/);
  });
});

describe("which binary may be started", () => {
  const ids = ["codex", "claude", "gemini", "grok", "cursor", "qoder"];
  /** `<home>/.local/bin/<name>` leading, link by link, to `target` (relative to home). */
  function linked(home: string, name: string, ...hops: string[]): string {
    const paths = [join(home, ".local/bin", name), ...hops.map((hop) => join(home, hop))];
    for (const path of paths) mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(paths.at(-1)!, "");
    for (let index = paths.length - 2; index >= 0; index -= 1) symlinkSync(paths[index + 1]!, paths[index]!);
    return paths[0]!;
  }

  it("does not take `agent` for Cursor when it leads to one of Grok's binaries", () => {
    // As Grok installs it: ~/.local/bin/agent → ~/.grok/bin/agent → ~/.grok/downloads/grok-1.0.44-macos-aarch64.
    const home = temporary();
    const chain = linkChain(linked(home, "agent", ".grok/bin/agent", ".grok/downloads/grok-1.0.44-macos-aarch64"));
    expect(chain.map((path) => path.slice(home.length))).toEqual(expect.arrayContaining(["/.local/bin/agent", "/.grok/bin/agent", "/.grok/downloads/grok-1.0.44-macos-aarch64"]));
    expect(agentsNamedIn(chain, "cursor", ids, home)).toEqual({ own: false, others: ["grok"] });
  });

  it("takes a fallback whose path names its own agent, and none that names nobody", () => {
    const home = temporary();
    expect(agentsNamedIn(linkChain(linked(home, "agent", ".local/share/cursor-agent/versions/2026.12.01/cursor-agent")), "cursor", ids, home)).toEqual({ own: true, others: [] });
    expect(agentsNamedIn(linkChain(linked(home, "qoder")), "qoder", ids, home)).toEqual({ own: true, others: [] });
    // A plain file called `agent`: nothing says whose it is.
    const bare = temporary();
    expect(agentsNamedIn(linkChain(linked(bare, "agent")), "cursor", ids, bare)).toEqual({ own: false, others: [] });
  });

  it("does not read an agent's name into the user's home directory", () => {
    const home = join(temporary(), "Users", "grok");
    expect(agentsNamedIn(linkChain(linked(home, "agent")), "cursor", ids, home)).toEqual({ own: false, others: [] });
  });
});

describe("ending what was started", () => {
  it("ends what the agent started itself, not only the agent", async () => {
    const directory = temporary();
    const pidFile = join(directory, "child.pid");
    // An agent that starts a helper which ignores its parent's exit, as an MCP server can.
    const agent = `const {spawn}=require("child_process");const c=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});require("fs").writeFileSync(${JSON.stringify(pidFile)},String(c.pid));process.stdin.on("end",()=>process.exit(0));process.stdin.resume();require("readline").createInterface({input:process.stdin}).on("line",l=>{const m=JSON.parse(l);process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}})+"\\n")})`;
    const connection = new ProbeConnection("acp", { command: process.execPath, args: ["-e", agent], env: process.env, cwd: directory });
    await connection.request("initialize", { protocolVersion: 1 });
    const helper = Number(readFileSync(pidFile, "utf8"));
    expect(() => process.kill(helper, 0)).not.toThrow();
    await connection.close();
    await new Promise((done) => setTimeout(done, 100));
    expect(() => process.kill(helper, 0)).toThrow();
    expect(() => process.kill(connection.pid!, 0)).toThrow();
  });
});

describe("the shape snapshot", () => {
  it("records the fake agent's shape and nothing of its sessions", async () => {
    const agent = fakeAgent();
    const pids: number[] = [];
    const { snapshot, warnings } = await probeAcp("fake", { ...options(agent.launch), onStart: (pid) => pids.push(pid), layout: (listed) => ({ source: "list", sessions: listed?.length ? "some" : "none", hitRate: 1 }) });
    // What the fixture declares beyond this is its own business: other tests add to it.
    expect(snapshot).toMatchObject({
      agent: "fake", family: "acp", info: { agentVersion: "1.2.3", platform: process.platform },
      initialize: {
        protocolVersion: 1,
        capabilities: { loadSession: true, "promptCapabilities.image": true, "sessionCapabilities.list": "object" },
        agentInfoKeys: ["name", "version"],
        authMethods: expect.arrayContaining([{ id: "interactive", keys: expect.arrayContaining(["id", "name"]) }]),
      },
      local: {
        sessionList: { declared: true, ok: true, resultKeys: ["nextCursor", "sessions"], items: "some", itemKeys: ["cwd", "sessionId", "title", "updatedAt"] },
        layout: { source: "list", sessions: "some", hitRate: 1 },
      },
    });
    expect((snapshot.initialize as { resultKeys: string[] }).resultKeys).toEqual(expect.arrayContaining(["agentCapabilities", "authMethods", "protocolVersion"]));
    expect(warnings).toEqual([]);
    expect(pids).toHaveLength(1);
    expect(() => process.kill(pids[0]!, 0)).toThrow(); // closed, not left running
    expect(agent.sent()).toEqual(["initialize", "session/list"]);
    const text = JSON.stringify(snapshot);
    for (const value of [sessionId, "secret-project", "Rotate", "API key", "/Users", "alice", "sk-live", "2026-12-01", "Browser login", "fake-acp"]) expect(text, value).not.toContain(value);
    expect(() => assertNoUserData(snapshot, secret)).not.toThrow();
  });

  it("reduces an initialize result to its protocol, switches, sign-in methods and keys", () => {
    expect(acpInitializeShape({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false }, sessionCapabilities: { list: {}, close: {} }, _meta: { "x.ai/fs_notify": true } },
      agentInfo: { name: "grok", version: "1.0.116" },
      authMethods: [{ id: "grok.com", name: "Grok", description: "Sign in with your account" }, { id: "cached_token", name: "Saved sign-in" }],
      _meta: { hostname: "alices-macbook", currentWorkingDirectory: "/Users/alice", voiceMode: true, defaultAuthMethodId: null },
    }, secret)).toEqual({
      protocolVersion: 1,
      resultKeys: ["_meta", "agentCapabilities", "agentInfo", "authMethods", "protocolVersion"],
      capabilities: { "_meta.x.ai/fs_notify": true, loadSession: true, "promptCapabilities.audio": false, "promptCapabilities.image": true, "sessionCapabilities.close": "object", "sessionCapabilities.list": "object" },
      agentInfoKeys: ["name", "version"],
      authMethods: [{ id: "cached_token", keys: ["id", "name"] }, { id: "grok.com", keys: ["description", "id", "name"] }],
      meta: { currentWorkingDirectory: "string", defaultAuthMethodId: "null", hostname: "string", voiceMode: "boolean" },
    });
    // ACP 2 renames the same things.
    expect(acpInitializeShape({ protocolVersion: 2, capabilities: { session: { fork: {} } }, info: { name: "x" }, authMethods: [{ methodId: "api-key" }] }, secret)).toMatchObject({
      protocolVersion: 2, capabilities: { "session.fork": "object" }, agentInfoKeys: ["name"], authMethods: [{ id: "api-key", keys: ["methodId"] }],
    });
    expect(acpInitializeShape(undefined, secret)).toEqual({ protocolVersion: "missing", resultKeys: [], capabilities: {}, agentInfoKeys: [], authMethods: [], meta: {} });
  });

  it("asks for no list without a sign-in or the user's data", async () => {
    const agent = fakeAgent();
    const { snapshot } = await probeAcp("fake", { ...options(agent.launch), initializeOnly: true, layout: () => { throw new Error("not in this mode"); } });
    expect(snapshot.local).toBeUndefined();
    expect(agent.sent()).toEqual(["initialize"]);
  });

  it("takes the version from initialize for an agent that has no version flag", async () => {
    const { snapshot } = await probeAcp("fake", { ...options(fakeAgent().launch), version: "unknown", initializeOnly: true });
    expect(snapshot.info.agentVersion).toBe("1.2.3");
  });

  it("keeps a capability's switch and the type of everything else, never a value", () => {
    const value = { on: true, off: false, name: "Alice's laptop", count: 3, nothing: null, empty: {}, nested: { deep: { path: "/Users/alice/x" } }, modes: [{ id: "a", secret: "s" }, { extra: 1 }], tags: ["x"] };
    expect(shapeOf(value, secret, { switches: true })).toEqual({
      count: "number", empty: "object", "modes": "array", "modes[].extra": "number", "modes[].id": "string", "modes[].secret": "string",
      name: "string", "nested.deep.path": "string", nothing: "null", off: false, on: true, tags: "array",
    });
    // Outside the capabilities a boolean can be a setting of the user's: its type is all that is kept.
    expect(shapeOf(value, secret)).toMatchObject({ on: "boolean", off: "boolean" });
    expect(shapeOf({ a: { b: { c: 1 } } }, secret, { depth: 2 })).toEqual({ "a.b": "object" });
  });

  it("names every kind a list's members hold, in whatever order they come", () => {
    const commands = [{ input: null, on: true }, { input: { hint: "words" }, on: false }, { input: {} }];
    const expected = { commands: "array", "commands[].input": "null|object", "commands[].input.hint": "string", "commands[].on": "boolean" };
    expect(shapeOf({ commands }, secret, { switches: true })).toEqual(expected);
    expect(shapeOf({ commands: [...commands].reverse() }, secret, { switches: true })).toEqual(expected);
  });

  it("does not repeat a key or an id that could be somebody's data", () => {
    for (const name of ["/Users/alice/project", "~/notes", "alice", "team-alice-prod", "bob@example.com", "C:\\Users\\bob", sessionId, "9f86d081884c7d659a2feaa0c55ad015", "account 12", "", "x".repeat(65), "../up", "id-20261223"]) {
      expect(safeName(name, secret), name).toBe("<redacted>");
    }
    for (const name of ["loadSession", "cached_token", "oauth-personal", "x.ai/btw", "_meta", "claudeCode", "mcp:http", "$schema"]) expect(safeName(name, secret)).toBe(name);
    // A user name every runner has is not a reason to hide a capability.
    expect(safeName("runnerCapabilities", { home: "/home/runner", user: "runner" })).toBe("runnerCapabilities");

    const shape = acpInitializeShape({
      protocolVersion: 1,
      agentCapabilities: { "/Users/alice/project": { trusted: true }, loadSession: true },
      authMethods: [{ id: "bob@example.com", name: "Bob", "alice": 1 }, { methodId: "api-key" }],
      _meta: { account: { email: "bob@example.com", [sessionId]: true } },
    }, secret);
    expect(shape.capabilities).toEqual({ "<redacted>.trusted": true, loadSession: true });
    expect(shape.authMethods).toEqual([{ id: "<redacted>", keys: ["<redacted>", "id", "name"] }, { id: "api-key", keys: ["methodId"] }]);
    expect(shape.meta).toEqual({ "account.<redacted>": "boolean", "account.email": "string" });
    expect(JSON.stringify(shape)).not.toMatch(/alice|bob|0f8fad5b/i);
  });

  it("refuses to write a baseline that holds a path, a name, an address, an identifier or prose", () => {
    const snapshot = (value: unknown): Snapshot => ({ agent: "x", family: "acp", info: { agentVersion: "1.0.0", platform: "darwin" }, initialize: { value } });
    for (const value of ["/Users/alice", "in /home/bob/x", "alice", "bob@example.com", sessionId, "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz012345", "Rotate the production API key now", { "/tmp/x": true }]) {
      expect(() => assertNoUserData(snapshot(value), secret), JSON.stringify(value)).toThrow(/may hold user data/);
    }
    expect(() => assertNoUserData(snapshot(["sessionCapabilities.additionalDirectories", "<redacted>", "signed-out", true, 0.98]), secret)).not.toThrow();
  });

  it("marks a list that needs a sign-in as skipped, not as a failure of the probe", () => {
    expect(listFailure(new ProbeRpcError(-32000, "Authentication required"))).toEqual({ declared: true, ok: false, unavailable: "signed-out", errorCode: -32000 });
    expect(listFailure(new ProbeRpcError(-32603, "Internal error"))).toEqual({ declared: true, ok: false, unavailable: "error", errorCode: -32603 });
    expect(listFailure(new Error("session/list timed out after 30 s"))).toEqual({ declared: true, ok: false, unavailable: "error" });
  });
});

describe("comparing with the baseline", () => {
  const base = (): Snapshot => ({
    agent: "grok", family: "acp", info: { agentVersion: "1.0.0", platform: "darwin" },
    initialize: {
      protocolVersion: 1, resultKeys: ["agentCapabilities", "authMethods"], capabilities: { loadSession: true, "sessionCapabilities.list": "object" },
      authMethods: [{ id: "cached_token", keys: ["id", "name"] }, { id: "interactive", keys: ["id"] }], meta: { "x.ai/btw": true },
    },
    local: { sessionList: { declared: true, ok: true, items: "some", itemKeys: ["cwd", "sessionId"] }, layout: { source: "list", sessions: "some", hitRate: 1, populated: { flat: "none", grouped: "some" } } },
  });
  type Loose = Snapshot & { initialize: Record<string, unknown> & { capabilities: Record<string, unknown> }; local: { sessionList: Record<string, unknown>; layout: Record<string, unknown> } };
  const edit = (change: (snapshot: Loose) => void) => { const next = base() as Loose; change(next); return next; };

  it("finds nothing in the same shape, whatever the version", () => {
    expect(compareSnapshots(base(), edit((s) => { s.info = { agentVersion: "2.0.0", platform: "linux" }; }))).toEqual({ differences: [], notes: ["version 1.0.0 → 2.0.0"] });
  });

  it("names a capability, a sign-in method or a key that came, went or changed", () => {
    const { differences } = compareSnapshots(base(), edit((s) => {
      s.initialize.capabilities = { loadSession: false, "sessionCapabilities.fork": "object" };
      s.initialize.authMethods = [{ id: "cached_token", keys: ["id", "name", "description"] }, { id: "api_key", keys: ["id"] }];
      s.initialize.meta = {};
      s.initialize.protocolVersion = 2;
      s.local.sessionList.itemKeys = ["cwd", "id", "sessionId"];
    }));
    expect(differences).toEqual([
      "- initialize.authMethods: interactive",
      "+ initialize.authMethods[cached_token].keys: description",
      "+ initialize.authMethods: api_key",
      "~ initialize.capabilities.loadSession: true → false",
      "+ initialize.capabilities.sessionCapabilities.fork: object",
      "- initialize.capabilities.sessionCapabilities.list: object",
      "- initialize.meta.x.ai/btw: true",
      "~ initialize.protocolVersion: 1 → 2",
      "+ local.sessionList.itemKeys: id",
    ]);
  });

  it("fails on a hit rate that fell and on a layout that changed, not on one that recovered", () => {
    const moved = compareSnapshots(base(), edit((s) => { s.local.layout.hitRate = 0.4; s.local.layout.populated = { flat: "some", grouped: "some" }; }));
    expect(moved.differences).toEqual([
      "! local.layout.hitRate: 1 → 0.4 (sessions the agent has are not where the driver looks)",
      "~ local.layout.populated.flat: none → some",
    ]);
    const low = edit((s) => { s.local.layout.hitRate = 0.4; });
    expect(compareSnapshots(low, base())).toEqual({ differences: [], notes: ["local.layout.hitRate: 0.4 → 1"] });
  });

  it("does not fail on the first sessions a user makes after an empty baseline", () => {
    const empty = edit((s) => { s.local.sessionList = { declared: true, ok: true, items: "none", itemKeys: [] }; s.local.layout = { source: "list", sessions: "none", populated: { flat: "none", grouped: "some" } }; });
    expect(compareSnapshots(empty, base())).toEqual({ differences: [], notes: ["local.layout.hitRate: none → 1", "local.layout.sessions: none → some", "local.sessionList.items: none → some"] });
    // Unless they are already somewhere the driver does not look.
    expect(compareSnapshots(empty, edit((s) => { s.local.layout.hitRate = 0.5; })).differences).toContain("! local.layout.hitRate: none → 0.5 (sessions the agent has are not where the driver looks)");
  });

  it("says when the sessions are gone or the list is, without comparing keys it cannot see", () => {
    expect(compareSnapshots(base(), edit((s) => { s.local.sessionList = { declared: true, ok: true, items: "none", itemKeys: [] }; })).differences).toEqual(["~ local.sessionList.items: some → none"]);
    expect(compareSnapshots(base(), edit((s) => { s.local.sessionList = { declared: true, ok: false, unavailable: "signed-out", errorCode: -32000 }; })).differences).toEqual([
      "+ local.sessionList.errorCode: -32000", "- local.sessionList.itemKeys: [\"cwd\",\"sessionId\"]", "- local.sessionList.items: some", "~ local.sessionList.ok: true → false", "+ local.sessionList.unavailable: signed-out",
    ]);
  });

  it("leaves what needs a sign-in out of an initialize-only comparison", () => {
    const current = edit((s) => { delete (s as Snapshot).local; s.initialize.capabilities.loadSession = false; });
    expect(compareSnapshots(base(), current, { initializeOnly: true }).differences).toEqual(["~ initialize.capabilities.loadSession: true → false"]);
    expect(compareSnapshots(base(), current).differences.length).toBeGreaterThan(1);
  });

  it("fails on a record type nobody has seen, not on one that this week's transcripts lack", () => {
    const claude = (unread: string[], share = 0.1): Snapshot => ({ agent: "claude", family: "claude", info: { agentVersion: "2.0.0", platform: "darwin" }, local: { transcripts: "some", recordTypes: { read: ["user"], unread }, rollouts: { info: { zstShare: share } } } });
    expect(compareSnapshots(claude(["mode", "pr-link"]), claude(["mode"], 0.9)).differences).toEqual([]);
    expect(compareSnapshots(claude(["mode"]), claude(["mode", "relocated"])).differences).toEqual(["+ local.recordTypes: relocated (a record type the driver does not read and the baseline has not seen)"]);
    // --update keeps what the baseline knew: a rare type is not forgotten because it was not written this week.
    expect(mergedBaseline(claude(["mode", "pr-link"]), claude(["relocated"])).local?.recordTypes).toEqual({ read: ["user"], unread: ["mode", "pr-link", "relocated"] });
  });

  it("keeps the installed versions' baselines and upstream's apart", () => {
    expect([baselineSet(undefined), baselineSet("local"), baselineSet("latest")]).toEqual(["local", "local", "latest"]);
    expect(BASELINE_SETS.local).not.toBe(BASELINE_SETS.latest);
    for (const name of ["", "upstream", "../latest", "constructor"]) expect(() => baselineSet(name), name).toThrow(/no baseline set/);
    // Upstream released again and declares the same: the version is a record, not a difference.
    const latest = (version: string): Snapshot => ({ agent: "gemini", family: "acp", info: { agentVersion: version, platform: "darwin" }, initialize: { protocolVersion: 1, capabilities: { loadSession: true } } });
    expect(compareSnapshots(latest("0.74.1"), { ...latest("0.75.0"), info: { agentVersion: "0.75.0", platform: "linux" } }, { initializeOnly: true })).toEqual({ differences: [], notes: ["version 0.74.1 → 0.75.0"] });
  });

  it("keeps the signed-in half of a baseline when it is updated from an initialize-only run", () => {
    const current = edit((s) => { delete (s as Snapshot).local; s.info.agentVersion = "2.0.0"; });
    const merged = mergedBaseline(base(), current, { initializeOnly: true });
    expect(merged.info.agentVersion).toBe("2.0.0");
    expect(merged.local).toEqual(base().local);
    expect(mergedBaseline(base(), current).local).toBeUndefined();
  });
});

describe("sessions on disk", () => {
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const session = (...path: string[]) => { mkdirSync(join(...path), { recursive: true }); writeFileSync(join(...path, "summary.json"), "{}"); };

  it("finds Grok's sessions in either layout the driver knows", () => {
    const home = temporary();
    session(home, "sessions", "%2FUsers%2Falice%2Fwork", id(1));
    session(home, "agent-host", "sessions", id(2));
    expect(grokLayout(home, [id(1), id(2)])).toEqual({ source: "list", sessions: "some", hitRate: 1, populated: { flat: "some", grouped: "some" } });
    expect(grokLayout(home, undefined)).toEqual({ source: "disk", sessions: "some", hitRate: 1, populated: { flat: "some", grouped: "some" } });
    expect(grokLayout(home, [])).toEqual({ source: "list", sessions: "none", populated: { flat: "some", grouped: "some" } });
  });

  it("falls below 1 when Grok lists or keeps a session somewhere else: the incident's signal", () => {
    const home = temporary();
    session(home, "sessions", "%2Fwork", id(1));
    expect(grokLayout(home, [id(1), id(2), id(3)]).hitRate).toBe(0.33);
    // Signed out, nothing listed: a session folder in a place neither layout covers still shows.
    session(home, "store-v3", "sessions", id(4));
    expect(grokLayout(home, undefined)).toEqual({ source: "disk", sessions: "some", hitRate: 0.5, populated: { flat: "none", grouped: "some" } });
    expect(grokLayout(temporary(), undefined)).toEqual({ source: "disk", sessions: "none", populated: { flat: "none", grouped: "none" } });
  });

  it("places agy's sessions in the CLI's folder or the desktop's", () => {
    const home = temporary();
    mkdirSync(join(home, ".gemini/antigravity-cli/conversations"), { recursive: true });
    writeFileSync(join(home, ".gemini/antigravity-cli/conversations", `${id(1)}.db`), "");
    mkdirSync(join(home, ".gemini/antigravity-cli/brain", id(2)), { recursive: true });
    mkdirSync(join(home, ".gemini/antigravity/brain", id(3)), { recursive: true });
    expect(agyLayout(home, [id(1), id(2), id(3)])).toEqual({ source: "list", sessions: "some", hitRate: 1, populated: { cli: "some", desktop: "some" } });
    expect(agyLayout(home, [id(1), id(4)]).hitRate).toBe(0.5);
  });

  it("counts Codex's rollouts by name, compressed or not", () => {
    const home = temporary();
    mkdirSync(join(home, "sessions/2026/12/23"), { recursive: true });
    mkdirSync(join(home, "archived_sessions"), { recursive: true });
    writeFileSync(join(home, "sessions/2026/12/23", `rollout-2026-12-23T10-00-00-${id(1)}.jsonl`), "private");
    writeFileSync(join(home, "sessions/2026/12/23", `rollout-2026-12-22T10-00-00-${id(2)}.jsonl.zst`), "private");
    writeFileSync(join(home, "archived_sessions", `rollout-2026-11-01T10-00-00-${id(3)}.jsonl.zst`), "private");
    writeFileSync(join(home, "sessions/2026/12/23", "notes.txt"), "private");
    const rollouts = codexRollouts(home);
    expect([rollouts.jsonl, rollouts.zst, [...rollouts.ids].sort()]).toEqual([1, 2, [id(1), id(2), id(3)]]);
  });

  it("reads only the type of a Claude transcript's lines", async () => {
    const home = temporary();
    mkdirSync(join(home, "projects/-Users-alice-work"), { recursive: true });
    writeFileSync(join(home, "projects/-Users-alice-work", `${id(1)}.jsonl`), [
      { type: "user", message: { content: "my password is hunter2" }, cwd: "/Users/alice/work" },
      { type: "assistant", message: { content: [] } },
      { type: "relocated", to: "/Users/alice/elsewhere" },
      { type: "/Users/alice/not-a-type" },
      { type: 7 },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n{\"type\":\"half-writ");
    const { transcripts, types } = await claudeRecordTypes(home);
    expect([transcripts, types]).toEqual([1, ["<malformed>", "assistant", "relocated", "user"]]);
    expect(claudeRecordShape(types)).toEqual({ read: ["assistant", "user"], unread: ["<malformed>", "relocated"] });
    expect(await claudeRecordTypes(temporary())).toEqual({ transcripts: 0, types: [] });
  });
});

describe("what a probe leaves behind", () => {
  function geminiHome() {
    const home = temporary();
    mkdirSync(join(home, ".gemini/tmp/old"), { recursive: true });
    mkdirSync(join(home, ".gemini/history/old"), { recursive: true });
    writeFileSync(join(home, ".gemini/projects.json"), JSON.stringify({ projects: { "/Users/alice/old": "old" }, other: 1 }));
    const watches: TraceWatch[] = [
      { kind: "keys", path: join(home, ".gemini/projects.json"), member: "projects", owned: "cwd" },
      { kind: "entries", path: join(home, ".gemini/tmp"), owned: "slug" },
      { kind: "entries", path: join(home, ".gemini/history"), owned: "slug" },
      { kind: "entries", path: join(home, ".gemini") },
    ];
    return { home, watches };
  }

  it("lists what was added while the probe ran, and nothing that was there", () => {
    const { home, watches } = geminiHome();
    const before = traceState(watches);
    expect(addedTraces(watches, before, traceState(watches))).toEqual([]);
    mkdirSync(join(home, ".gemini/tmp/alice"));
    writeFileSync(join(home, ".gemini/projects.json"), JSON.stringify({ projects: { "/Users/alice/old": "old", [home]: "alice" } }));
    expect(addedTraces(watches, before, traceState(watches)).map((trace) => trace.name)).toEqual([home, "alice"]);
  });

  it("removes only the additions that are the probe's own: its working directory's key and the folders named after it", () => {
    const { home, watches } = geminiHome();
    const before = traceState(watches);
    // The probe, started in `home`:
    mkdirSync(join(home, ".gemini/tmp/alice"));
    mkdirSync(join(home, ".gemini/history/alice"));
    // The user, in another terminal, at the same time:
    mkdirSync(join(home, ".gemini/tmp/their-project"));
    writeFileSync(join(home, ".gemini/new-settings.json"), "{}");
    writeFileSync(join(home, ".gemini/projects.json"), JSON.stringify({ projects: { "/Users/alice/old": "old", [home]: "alice", "/Users/alice/their-project": "their-project" }, other: 1 }));

    const added = addedTraces(watches, before, traceState(watches));
    const { removed, kept } = removeOwnTraces(added, { cwd: home, pids: [], since: 0 });
    expect(removed.map((trace) => trace.name).sort()).toEqual([home, "alice", "alice"].sort());
    expect(kept.map((trace) => trace.name).sort()).toEqual(["/Users/alice/their-project", "new-settings.json", "their-project"]);
    expect(JSON.parse(readFileSync(join(home, ".gemini/projects.json"), "utf8"))).toEqual({ projects: { "/Users/alice/old": "old", "/Users/alice/their-project": "their-project" }, other: 1 });
    expect(traceState(watches)).toEqual({ ...before, [`${join(home, ".gemini/projects.json")}#projects`]: ["/Users/alice/old", "/Users/alice/their-project"], [join(home, ".gemini/tmp")]: ["old", "their-project"], [join(home, ".gemini")]: ["history", "new-settings.json", "projects.json", "tmp"] });
  });

  it("removes nothing when the working directory was already registered", () => {
    const { home, watches } = geminiHome();
    writeFileSync(join(home, ".gemini/projects.json"), JSON.stringify({ projects: { [home]: "old" } }));
    const before = traceState(watches);
    mkdirSync(join(home, ".gemini/tmp/someone-elses"));
    const { removed, kept } = removeOwnTraces(addedTraces(watches, before, traceState(watches)), { cwd: home, pids: [], since: 0 });
    expect([removed, kept.map((trace) => trace.name)]).toEqual([[], ["someone-elses"]]);
    expect(traceState(watches)[join(home, ".gemini/tmp")]).toEqual(["old", "someone-elses"]);
  });

  it("keeps the file's own formatting when it takes its key out", () => {
    const { home, watches } = geminiHome();
    const file = join(home, ".gemini/projects.json");
    const before = traceState(watches);
    // As Gemini writes it: two spaces, no newline at the end.
    writeFileSync(file, JSON.stringify({ projects: { "/Users/alice/old": "old", [home]: "alice" } }, null, 2));
    expect(geminiProjectFolder(file, home)).toBe("alice");
    removeOwnTraces(addedTraces(watches, before, traceState(watches)), { cwd: home, pids: [], since: 0 });
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify({ projects: { "/Users/alice/old": "old" } }, null, 2));
    expect(geminiProjectFolder(file, home)).toBeUndefined();
    // A name that would lead out of tmp/ is not a folder of Gemini's.
    writeFileSync(file, JSON.stringify({ projects: { [home]: "../../outside" } }));
    expect(geminiProjectFolder(file, home)).toBeUndefined();
  });

  it("removes a per-process log only when it carries the pid of a process the probe started", () => {
    const home = temporary();
    const logs = join(home, ".copilot/logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "process-1798000000000-4321.log"), "the host's own copilot");
    const watches: TraceWatch[] = [{ kind: "entries", path: logs, owned: "pid" }];
    const before = traceState(watches);
    const since = Date.now();
    for (const name of ["process-1798009941904-98548.log", ".process-1798009941904-98548.log.lock", "process-1798009941905-985481.log", "process-1798009941906-777.log"]) writeFileSync(join(logs, name), "");
    const added = addedTraces(watches, before, traceState(watches));
    const run = { cwd: home, pids: [98548], since };
    expect(ownTraces(added, run).map((trace) => trace.name).sort()).toEqual([".process-1798009941904-98548.log.lock", "process-1798009941904-98548.log"]);
    // Reported, and nothing is removed until it is asked for.
    expect(traceState(watches)[logs]).toHaveLength(5);
    const { removed, kept } = removeOwnTraces(added, run);
    expect(removed).toHaveLength(2);
    expect(kept.map((trace) => trace.name).sort()).toEqual(["process-1798009941905-985481.log", "process-1798009941906-777.log"]);
    expect(traceState(watches)[logs]).toEqual(["process-1798000000000-4321.log", "process-1798009941905-985481.log", "process-1798009941906-777.log"]);
    // The same name from before the probe started is somebody else's.
    writeFileSync(join(logs, "old-98548.log"), "");
    expect(ownTraces([{ watch: watches[0]!, name: "old-98548.log" }], { ...run, since: Date.now() + 60_000 })).toEqual([]);
  });

  it("removes the chat file Gemini opens at start only while nothing was said in it", () => {
    const home = temporary();
    const chats = join(home, ".gemini/tmp/alice/chats");
    mkdirSync(chats, { recursive: true });
    const header = { sessionId: sessionId, projectHash: "h", startTime: "2026-12-23T07:11:44.000Z", lastUpdated: "2026-12-23T07:11:44.000Z", kind: "main" };
    const context = { id: "1", timestamp: "2026-12-23T07:11:44.000Z", type: "user", content: [{ text: "<session_context>\nThis is the Gemini CLI." }] };
    const chat = (name: string, ...lines: unknown[]) => { writeFileSync(join(chats, name), lines.map((line) => JSON.stringify(line)).join("\n") + "\n"); return join(chats, name); };
    const watches: TraceWatch[] = [{ kind: "entries", path: chats, owned: "idle-chat" }];
    const before = traceState(watches);
    const since = Date.now();
    const idle = chat("session-idle.jsonl", header, { $set: { messages: [context], lastUpdated: "x" } });
    const used = chat("session-used.jsonl", header, { $set: { messages: [context] } }, { $set: { messages: [context, { id: "2", type: "user", content: [{ text: "fix the login page" }] }] } });
    const typed = chat("session-typed.jsonl", header, { id: "2", type: "user", content: [{ text: "<session_context> is what I want to ask about" }] });
    writeFileSync(join(chats, "notes.txt"), "not a chat");
    expect([geminiChatIsIdle(idle), geminiChatIsIdle(used), geminiChatIsIdle(typed), geminiChatIsIdle(join(chats, "notes.txt")), geminiChatIsIdle(chat("session-header.jsonl", header))]).toEqual([true, false, false, false, true]);
    rmSync(join(chats, "session-header.jsonl"));

    const { removed, kept } = removeOwnTraces(addedTraces(watches, before, traceState(watches)), { cwd: home, pids: [], since });
    expect(removed.map((trace) => trace.name)).toEqual(["session-idle.jsonl"]);
    expect(kept.map((trace) => trace.name).sort()).toEqual(["notes.txt", "session-typed.jsonl", "session-used.jsonl"]);
    expect([existsSync(idle), existsSync(used), existsSync(typed)]).toEqual([false, true, true]);
  });

  it("removes a folder Gemini made in the probe's project folder only while it is empty", () => {
    const home = temporary();
    const folder = join(home, ".gemini/tmp/alice");
    mkdirSync(join(folder, "chats"), { recursive: true });
    const watches: TraceWatch[] = [{ kind: "entries", path: folder, owned: "empty-folder" }];
    const before = traceState(watches);
    const since = Date.now();
    mkdirSync(join(folder, "logs"));
    mkdirSync(join(folder, "shell_history"));
    writeFileSync(join(folder, "shell_history/zsh"), "ls");
    writeFileSync(join(folder, "logs.json"), "[]");
    const { removed, kept } = removeOwnTraces(addedTraces(watches, before, traceState(watches)), { cwd: home, pids: [], since });
    expect(removed.map((trace) => trace.name)).toEqual(["logs"]);
    expect(kept.map((trace) => trace.name).sort()).toEqual(["logs.json", "shell_history"]);
    expect(traceState(watches)[folder]).toEqual(["chats", "logs.json", "shell_history"]);
  });
});

it("starts Claude without the session's own Claude and Anthropic settings", () => {
  expect(withoutClaudeEnv({ PATH: "/bin", HOME: "/Users/alice", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", ANTHROPIC_BASE_URL: "http://x", ANTHROPIC_API_KEY: "k", claude_config_dir: "/x" })).toEqual({ PATH: "/bin", HOME: "/Users/alice" });
});
