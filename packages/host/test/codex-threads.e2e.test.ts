import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RpcPeer, type RpcId, type SessionEvent, type SessionNotice, type SessionSummary } from "@linkshell/wire";
import { connectHost } from "../src/rpc/client.js";
import { startHost, type RunningHost } from "../src/host.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";

const FAKE_CODEX = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));
/** Threads the fake app-server has on disk before the host starts: more than two pages of its list. */
const OLD_THREADS = 230;

async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Another Codex client on the same app-server (the TUI, the desktop app): what it is asked stays open until the test answers. */
async function otherClient(socketPath: string) {
  const socket = new WebSocket(`ws+unix://${socketPath}:/`, { perMessageDeflate: false });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const asked: { method: string; params: unknown; id: RpcId; answer: (result: unknown) => void }[] = [];
  const peer = new RpcPeer({
    send: (text) => socket.send(text),
    onRequest: (method, params, id) => new Promise((answer) => asked.push({ method, params, id, answer })),
  });
  socket.on("message", (data) => peer.receive(data.toString()));
  await peer.request("initialize", { clientInfo: { name: "tui", title: null, version: "0" }, capabilities: null });
  return { peer, asked, close: () => socket.close() };
}

const text = (t: string) => [{ type: "text" as const, text: t }];

let home: string;
let host: RunningHost;
let driver: CodexDriver;
let phone: Awaited<ReturnType<typeof connectHost>>;
const logs: string[] = [];
const events: SessionEvent[] = [];
const summaries: SessionSummary[] = [];
const notices: { sessionId: string; notice: SessionNotice }[] = [];
const of = (sessionId: string) => events.filter((event) => event.sessionId === sessionId);
const agentText = (sessionId: string) =>
  of(sessionId).map((event) => (event.update.sessionUpdate === "agent_message_chunk" && event.update.content.type === "text" ? event.update.content.text : "")).join("");
const everySession = () => host.hub.listSessions({ limit: 1000, includeArchived: true }).sessions;
const titled = (title: string) => everySession().find((session) => session.title === title);

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "lsh-codex-threads-"));
  chmodSync(FAKE_CODEX, 0o755);
  host = await startHost({
    home,
    version: "test",
    drivers: (paths) => [
      (driver = new CodexDriver({
        socketPath: paths.codexSocket,
        command: FAKE_CODEX,
        env: { ...process.env, FAKE_CODEX_SEED_THREADS: String(OLD_THREADS) },
        hostVersion: "test",
        sharedSocketPath: false,
      })),
    ],
    // (No re-listing: what reaches the host below comes from its one listing at start, or from Codex's notices.)
    discoveryIntervalMs: 0,
    log: (message) => logs.push(message),
  });
  phone = await connectHost(host.paths.hostSocket);
  phone.on("session.event", (event) => events.push(event));
  phone.on("session.summary", ({ session }) => summaries.push(session));
  phone.on("session.notice", (notice) => notices.push(notice));
});

afterAll(async () => {
  phone?.close();
  await host?.stop();
  rmSync(home, { recursive: true, force: true });
});

describe("Codex threads beyond the list's first page", () => {
  it("lists as many as it is asked for by following the cursor, each thread once and newest first", async () => {
    const all = await driver.listSessions(1000);
    expect(all).toHaveLength(OLD_THREADS);
    expect(new Set(all.map((session) => session.nativeId)).size).toBe(OLD_THREADS);
    expect(all.map((session) => session.title)).toEqual(Array.from({ length: OLD_THREADS }, (_, index) => `Old thread ${index + 1}`));
    // Part of a page, and a number that ends inside the second one.
    expect(await driver.listSessions(30)).toHaveLength(30);
    expect((await driver.listSessions(150)).map((session) => session.title).at(-1)).toBe("Old thread 150");
  });

  it("lets the host find sessions older than the ones it lists at start", async () => {
    // The host asked for its 100 newest; the rest arrive from the driver without being asked for.
    await waitFor(() => everySession().length === OLD_THREADS);
    const oldest = titled(`Old thread ${OLD_THREADS}`)!;
    expect(oldest).toMatchObject({ agent: "codex", cwd: "/seed/old", archived: false, state: "idle" });
    // Found, it opens like any other.
    const opened = await phone.call("sessions.subscribe", { sessionId: oldest.id, fromSeq: 0 });
    expect(opened.session.id).toBe(oldest.id);
    await waitFor(() => agentText(oldest.id).includes(`old answer ${OLD_THREADS}`));
    await phone.call("sessions.unsubscribe", { sessionId: oldest.id });
  });
});

describe("a list page that fails", () => {
  it("keeps the threads already listed, and is not taken for the end of the list", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lsh-codex-threads-fail-"));
    const said: string[] = [];
    let failing!: CodexDriver;
    const other = await startHost({
      home: dir,
      version: "test",
      drivers: (paths) => [
        (failing = new CodexDriver({
          socketPath: paths.codexSocket,
          command: FAKE_CODEX,
          env: { ...process.env, FAKE_CODEX_SEED_THREADS: String(OLD_THREADS), FAKE_CODEX_LIST_FAIL_AFTER: "100" },
          hostVersion: "test",
          sharedSocketPath: false,
        })),
      ],
      discoveryIntervalMs: 0,
      log: (message) => said.push(message),
    });
    try {
      // The host's own listing at start got its first page, and the driver said the rest could not be had.
      await waitFor(() => said.some((entry) => entry.includes("could not list older threads")));
      expect(other.hub.listSessions({ limit: 1000 }).sessions).toHaveLength(100);
      const listed = await failing.listSessions(250);
      expect(listed.map((session) => session.title)).toEqual(Array.from({ length: 100 }, (_, index) => `Old thread ${index + 1}`));
      expect(said.some((entry) => entry.includes("thread/list stopped after 100 threads"))).toBe(true);
    } finally {
      await other.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a Codex thread changed in another client", () => {
  it("shows as archived, and as restored, when that is done elsewhere, even for a thread no listing would reach", async () => {
    await waitFor(() => everySession().length === OLD_THREADS);
    const session = titled("Old thread 200")!;
    const tui = await otherClient(host.paths.codexSocket);
    try {
      // (A thread has to be loaded in the fake for it to archive it, as the client archiving it would have it.)
      await tui.peer.request("thread/resume", { threadId: session.nativeId });
      await tui.peer.request("thread/archive", { threadId: session.nativeId });
      // To the phone, not only into the host's records.
      const last = () => summaries.findLast((summary) => summary.id === session.id);
      await waitFor(() => last()?.archived === true);
      expect(host.hub.getSession(session.id)).toMatchObject({ archived: true, state: "idle" });
      await tui.peer.request("thread/unarchive", { threadId: session.nativeId });
      await waitFor(() => last()?.archived === false);
      expect(host.hub.getSession(session.id).archived).toBe(false);
    } finally {
      tui.close();
    }
  });

  it("is joined again for the next message after its server unloaded it", async () => {
    const { session } = await phone.call("sessions.create", { agent: "codex", cwd: "/w/unloaded", prompt: text("first") });
    await phone.call("sessions.subscribe", { sessionId: session.id, fromSeq: 0 });
    await waitFor(() => agentText(session.id).includes("echo: first") && host.hub.getSession(session.id).state === "idle");
    const tui = await otherClient(host.paths.codexSocket);
    try {
      await tui.peer.request("test/unload", { threadId: session.nativeId });
      await waitFor(() => logs.some((entry) => entry.includes(`${session.nativeId} was unloaded`)));
      // Nothing of the unloaded thread would reach a host that still thought it was subscribed.
      await phone.call("sessions.prompt", { sessionId: session.id, clientMessageId: "after-unload", content: text("second") });
      await waitFor(() => agentText(session.id).includes("echo: second"));
    } finally {
      tui.close();
    }
  });

  it("says so on the open session when its history was reverted elsewhere", async () => {
    const { session } = await phone.call("sessions.create", { agent: "codex", cwd: "/w/reverted", prompt: text("keep") });
    await phone.call("sessions.subscribe", { sessionId: session.id, fromSeq: 0 });
    await waitFor(() => agentText(session.id).includes("echo: keep") && host.hub.getSession(session.id).state === "idle");
    const before = host.hub.getSession(session.id).lastSeq;
    const tui = await otherClient(host.paths.codexSocket);
    try {
      await tui.peer.request("test/notify", { method: "thread/reverted", params: { threadId: session.nativeId } });
      const told = await waitFor(() => notices.find((entry) => entry.sessionId === session.id));
      expect(told.notice).toMatchObject({ severity: "warning", title: expect.stringContaining("回退") });
      expect(logs.some((entry) => entry.includes(`${session.nativeId} was reverted`))).toBe(true);
      // A passing notice: the session's history is not written to.
      expect(host.hub.getSession(session.id).lastSeq).toBe(before);
    } finally {
      tui.close();
    }
  });
});

describe("an MCP form this host can't show", () => {
  it("on a thread the Codex TUI has open too, is left for it to answer, and says so on the phone meanwhile", async () => {
    const { session } = await phone.call("sessions.create", { agent: "codex", cwd: "/w/verify", prompt: text("warm up") });
    await phone.call("sessions.subscribe", { sessionId: session.id, fromSeq: 0 });
    await waitFor(() => agentText(session.id).includes("echo: warm up") && host.hub.getSession(session.id).state === "idle");
    // `linkshell codex`: the TUI joins the thread on this host's app-server.
    await phone.call("desktop.launch", { agent: "codex", sessionId: session.id, args: [] });
    const tui = await otherClient(host.paths.codexSocket);
    try {
      await tui.peer.request("thread/resume", { threadId: session.nativeId });
      await phone.call("sessions.prompt", { sessionId: session.id, clientMessageId: "verify", content: text("MCP_UNKNOWN") });
      const card = await waitFor(() => of(session.id).map((event) => event.update).find((update) => update.sessionUpdate === "ls_permission"));
      expect(card).toMatchObject({ title: "需要在电脑上完成的 MCP 请求", detail: expect.stringContaining("vault") });
      // Only ways to refuse are offered here: accepting takes the form the phone can't show.
      expect(card.sessionUpdate === "ls_permission" && card.options.map((option) => option.kind)).toEqual(["reject_once", "reject_once"]);
      const request = await waitFor(() => tui.asked.find((entry) => entry.method === "mcpServer/elicitation/request"));
      // The host has not answered in the user's place: the request is still open, the turn still waiting.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const resolved = () => of(session.id).some((event) => event.update.sessionUpdate === "ls_permission_resolved");
      expect(resolved()).toBe(false);
      expect(agentText(session.id)).not.toContain("verified");
      expect(logs.some((entry) => entry.includes("can't be shown here") && entry.includes("openai/userVerification"))).toBe(true);

      request.answer({ action: "accept", content: { verified: true }, _meta: null });
      await waitFor(() => agentText(session.id).includes('verified {"action":"accept"'));
      expect(resolved()).toBe(true);
      await waitFor(() => host.hub.getSession(session.id).state === "idle");
    } finally {
      tui.close();
    }
  });

  it("on such a thread can still be refused from the phone, by the user", async () => {
    const { session } = await phone.call("sessions.create", { agent: "codex", cwd: "/w/refuse", prompt: text("warm up") });
    await phone.call("sessions.subscribe", { sessionId: session.id, fromSeq: 0 });
    await waitFor(() => agentText(session.id).includes("echo: warm up") && host.hub.getSession(session.id).state === "idle");
    await phone.call("desktop.launch", { agent: "codex", sessionId: session.id, args: [] });
    await phone.call("sessions.prompt", { sessionId: session.id, clientMessageId: "refuse", content: text("MCP_UNKNOWN") });
    const card = await waitFor(() => of(session.id).map((event) => event.update).find((update) => update.sessionUpdate === "ls_permission"));
    if (card.sessionUpdate !== "ls_permission") throw new Error("not a permission card");
    await phone.call("sessions.permission", { sessionId: session.id, requestId: card.requestId, optionId: "decline" });
    await waitFor(() => agentText(session.id).includes('verified {"action":"decline"'));
  });

  it("on a thread only this host has, is declined with a notice: nobody else could answer it", async () => {
    const { session } = await phone.call("sessions.create", { agent: "codex", cwd: "/w/alone", prompt: text("MCP_UNKNOWN") });
    await phone.call("sessions.subscribe", { sessionId: session.id, fromSeq: 0 });
    // The turn goes on by itself, refused, instead of waiting for an answer that can't come.
    await waitFor(() => agentText(session.id).includes('verified {"action":"decline"'));
    const updates = of(session.id).map((event) => event.update);
    expect(updates).toContainEqual(expect.objectContaining({ sessionUpdate: "ls_notice", level: "warning", title: expect.stringContaining("已自动拒绝"), detail: expect.stringContaining("vault") }));
    expect(updates.some((update) => update.sessionUpdate === "ls_permission")).toBe(false);
  });
});
