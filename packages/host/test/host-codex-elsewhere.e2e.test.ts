import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ABANDON, RpcPeer, asyncQuestionReply, type SessionEvent } from "@linkshell/wire";
import { connectHost } from "../src/rpc/client.js";
import { startHost, type RunningHost } from "../src/host.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";

// Codex lets one process have a thread loaded at a time. These are the
// threads loaded somewhere other than the host's own app-server: in Codex's
// background server (a plain `codex` in a terminal), which the host joins, and
// in a Codex that takes no other clients (the desktop app), which LinkShell
// observes read-only over official protocols, delivers follow-up prompts to
// via official `thread/queue/add` (unless manually interrupted), auto-promotes
// once the writer lock is released, and can fork cleanly via official `thread/fork`.

const FAKE_CODEX = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));

async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (t: string) => [{ type: "text" as const, text: t }];
const input = (t: string) => [{ type: "text", text: t, text_elements: [] }];
const slowText = Array.from({ length: 40 }, (_, i) => `w${i} `).join("");

/** A device: everything it receives, and what that adds up to. */
async function recorder(host: RunningHost) {
  const client = await connectHost(host.paths.hostSocket);
  const events: SessionEvent[] = [];
  client.on("session.event", (event) => events.push(event));
  const of = (sessionId: string) => events.filter((e) => e.sessionId === sessionId);
  return {
    client,
    of,
    kinds: (sessionId: string) => of(sessionId).map((e) => e.update.sessionUpdate),
    agentText: (sessionId: string) =>
      of(sessionId)
        .map((e) => (e.update.sessionUpdate === "agent_message_chunk" && e.update.content.type === "text" ? e.update.content.text : ""))
        .join(""),
    said: (sessionId: string) =>
      of(sessionId).flatMap((e) => (e.update.sessionUpdate === "user_message_chunk" && e.update.content.type === "text" ? [e.update.content.text] : [])),
    turnsStarted: (sessionId: string) => of(sessionId).filter((e) => e.update.sessionUpdate === "ls_turn" && e.update.state === "started"),
    turnsEnded: (sessionId: string) => of(sessionId).filter((e) => e.update.sessionUpdate === "ls_turn" && e.update.state === "ended"),
    tools: (sessionId: string) => of(sessionId).flatMap((e) => (e.update.sessionUpdate === "tool_call" || e.update.sessionUpdate === "tool_call_update" ? [e.update] : [])),
  };
}

/** A plain `codex` in a terminal: a client of the background server. It sees approval requests; `approves` makes it answer them. */
async function terminalCodex(socketPath: string, options: { approves?: boolean } = {}) {
  const socket = new WebSocket(`ws+unix://${socketPath}:/`, { perMessageDeflate: false });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const notes: { method: string; params: { item?: { text?: string }; turn?: { status?: string } } }[] = [];
  const peer = new RpcPeer({
    send: (t) => socket.send(t),
    onNotification: (method, params) => notes.push({ method, params: params as (typeof notes)[number]["params"] }),
    onRequest: () => (options.approves ? { decision: "accept" } : ABANDON),
  });
  socket.on("message", (data) => peer.receive(data.toString()));
  await peer.request("initialize", { clientInfo: { name: "codex-tui", title: null, version: "0" }, capabilities: null });
  return { peer, notes, close: () => socket.close() };
}

/** A Codex that takes no other clients (the desktop app): it writes a thread to the disk the Codex processes share, and holds it. */
function deskCodex(disk: string, id: string, cwd: string) {
  const seconds = () => Math.floor(Date.now() / 1000);
  const stored = {
    meta: { id, cwd, name: "On the desk", preview: "", model: "fake-model", createdAt: seconds(), updatedAt: seconds() },
    archived: false,
    turns: [] as { id: string; status: string; startedAt: number; completedAt: number | null; items: Record<string, unknown>[] }[],
  };
  const write = () => writeFileSync(join(disk, `${id}.json`), JSON.stringify(stored));
  const turn = () => stored.turns[stored.turns.length - 1]!;
  return {
    hold: (variant?: "live-local") =>
      writeFileSync(join(disk, `${id}.lock`), variant ? `${process.pid}:${variant}` : String(process.pid)),
    letGo: () => rmSync(join(disk, `${id}.lock`), { force: true }),
    startTurn(message: string) {
      const turnId = `turn-${stored.turns.length + 1}`;
      stored.turns.push({
        id: turnId,
        status: "inProgress",
        startedAt: seconds(),
        completedAt: null,
        items: [{ type: "userMessage", id: `${turnId}-user`, clientId: null, content: input(message) }],
      });
      write();
    },
    add(item: Record<string, unknown>) {
      turn().items.push(item);
      write();
    },
    finish(itemId: string, result: Record<string, unknown>) {
      Object.assign(turn().items.find((item) => item.id === itemId)!, result);
      write();
    },
    endTurn(status = "completed") {
      turn().status = status;
      turn().completedAt = seconds();
      write();
    },
    turnId: () => turn().id,
    /** A turn started with a message from another program. */
    start(clientId: string, content: Record<string, unknown>[]) {
      const turnId = `turn-${stored.turns.length + 1}`;
      stored.turns.push({ id: turnId, status: "inProgress", startedAt: seconds(), completedAt: null, items: [{ type: "userMessage", id: `${turnId}-user`, clientId, content }] });
      write();
    },
    queue: (): { clientUserMessageId: string; input: Record<string, unknown>[] }[] => {
      const path = join(disk, `${id}.queue.json`);
      if (!existsSync(path)) return [];
      // (Read while the other process is writing it, the file is empty for a moment.)
      for (;;) {
        const text = readFileSync(path, "utf8");
        if (text) return JSON.parse(text);
      }
    },
    /** As Codex does when the thread is idle: starts the first message waiting in its queue. */
    runQueued(reply: string) {
      const [next, ...rest] = this.queue();
      writeFileSync(join(disk, `${id}.queue.json`), JSON.stringify(rest));
      const turnId = `turn-${stored.turns.length + 1}`;
      stored.turns.push({
        id: turnId,
        status: "completed",
        startedAt: seconds(),
        completedAt: seconds(),
        items: [
          { type: "userMessage", id: `${turnId}-user`, clientId: next!.clientUserMessageId, content: next!.input },
          { type: "agentMessage", id: `${turnId}-reply`, text: reply },
        ],
      });
      write();
    },
  };
}

let home: string;
let disk: string;
let sharedSocket: string;
let shared: ChildProcess;
let host: RunningHost;
let phone: Awaited<ReturnType<typeof recorder>>;
const logs: string[] = [];

function startShared(): ChildProcess {
  return spawn(process.execPath, [FAKE_CODEX, "app-server", "--listen", `unix://${sharedSocket}`], {
    env: { ...process.env, FAKE_CODEX_DISK: disk },
    stdio: "ignore",
  });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "lsh-else-"));
  disk = join(home, "codex-disk");
  sharedSocket = join(home, "shared.sock");
  chmodSync(FAKE_CODEX, 0o755);
  shared = startShared();
  await waitFor(() => existsSync(sharedSocket));
  host = await startHost({
    home,
    version: "test",
    discoveryIntervalMs: 0,
    drivers: (paths) => [
      new CodexDriver({
        socketPath: paths.codexSocket,
        command: FAKE_CODEX,
        env: { ...process.env, FAKE_CODEX_DISK: disk },
        hostVersion: "test",
        sharedSocketPath: sharedSocket,
        observeIntervalMs: 20,
        releaseDelayMs: 150,
      }),
    ],
    log: (message) => logs.push(message),
  });
  phone = await recorder(host);
});

afterAll(async () => {
  phone?.client.close();
  await host?.stop();
  shared?.kill();
  rmSync(home, { recursive: true, force: true });
});

const prompt = (sessionId: string, clientMessageId: string, message: string) =>
  phone.client.call("sessions.prompt", { sessionId, clientMessageId, content: text(message) });

describe("a Codex thread held by a Codex that can't be joined (the desktop app)", () => {
  const id = "codex:desk-thread";
  let desk: ReturnType<typeof deskCodex>;

  it("observes async questions read-only while locked, refuses remote answers cleanly without queueing, and syncs desktop answers", async () => {
    const desktop = deskCodex(disk, "async-input-thread", "/desk/questions");
    desktop.hold();
    desktop.startTurn("Implement it");
    desktop.add({ type: "agentMessage", id: "ask", text: "Which features?", delivery: "async", questions: [
      { title: "Which features?", options: ["A", "B"] }, { title: "Anything else?", options: [] },
    ] });
    await host.hub.refreshDiscovery();
    const sessionId = "codex:async-input-thread";
    await phone.client.call("sessions.subscribe", { sessionId, fromSeq: 0 });
    const pending = host.hub.getSession(sessionId).asyncQuestions!;
    expect(pending).toHaveLength(2);
    expect(host.hub.getSession(sessionId)).toMatchObject({ state: "running", driver: "desktop", pendingPermissions: 0 });
    const reply = asyncQuestionReply([{ question: pending[0]!, answer: "My custom answer" }]);
    // Locked externally: answer fails honestly without writing to a dead queue or polluting timeline notices.
    await expect(phone.client.call("sessions.prompt", { sessionId, clientMessageId: "async-answer", content: text(reply), whenBusy: "queue" })).rejects.toMatchObject({
      appCode: "busy",
      message: expect.stringContaining("ChatGPT / Codex 桌面端运行"),
    });
    expect(desktop.queue()).toEqual([]);
    expect(host.hub.getSession(sessionId).asyncQuestions).toHaveLength(2);
    expect(phone.of(sessionId).filter((e) => e.update.sessionUpdate === "ls_notice")).toEqual([]);

    // Desktop answers both questions; LinkShell clears them in sync.
    desktop.add({ type: "userMessage", id: "desktop-answer-1", content: input(asyncQuestionReply([{ question: pending[0]!, answer: "A" }])) });
    await waitFor(() => host.hub.getSession(sessionId).asyncQuestions?.length === 1);
    expect(host.hub.getSession(sessionId).asyncQuestions).toEqual([pending[1]]);
    desktop.add({ type: "userMessage", id: "desktop-answer-2", content: input(asyncQuestionReply([{ question: pending[1]!, answer: "" }])) });
    await waitFor(() => host.hub.getSession(sessionId).asyncQuestions?.length === 0);
    expect(host.hub.getSession(sessionId).state).toBe("running");
    desktop.add({ type: "agentMessage", id: "ask-again", text: "Next?", delivery: "async", questions: [{ title: "Next?" }] });
    await waitFor(() => host.hub.getSession(sessionId).asyncQuestions?.length === 1);
    await phone.client.call("sessions.unsubscribe", { sessionId });
    await sleep(220);
    await phone.client.call("sessions.subscribe", { sessionId, fromSeq: 0 });
    expect(host.hub.getSession(sessionId).asyncQuestions).toHaveLength(1);
    desktop.endTurn();
    await waitFor(() => host.hub.getSession(sessionId).state === "idle");
    expect(host.hub.getSession(sessionId).asyncQuestions).toEqual([]);
    await phone.client.call("sessions.unsubscribe", { sessionId });
  });

  it("recognizes Codex 0.171 'already has a live local writer' lock errors as read-only observation", async () => {
    const modern = deskCodex(disk, "live-local-thread", "/desk/modern");
    modern.hold("live-local");
    modern.startTurn("hello from ChatGPT app");
    modern.add({ type: "agentMessage", id: "m1", text: "Working in ChatGPT." });
    modern.endTurn();
    await host.hub.refreshDiscovery();
    const sessionId = "codex:live-local-thread";
    await phone.client.call("sessions.subscribe", { sessionId, fromSeq: 0 });
    expect(host.hub.getSession(sessionId)).toMatchObject({ state: "idle", driver: "desktop" });
    expect(phone.agentText(sessionId)).toBe("Working in ChatGPT.");
    expect(phone.of(sessionId).filter((e) => e.update.sessionUpdate === "ls_notice")).toEqual([]);
    await phone.client.call("sessions.unsubscribe", { sessionId });
  });

  it("reports a desktop-owned running turn correctly through /status", async () => {
    const desktop = deskCodex(disk, "status-thread", "/desk/status");
    desktop.hold();
    desktop.startTurn("checking status");
    await host.hub.refreshDiscovery();
    const sessionId = "codex:status-thread";
    await phone.client.call("sessions.subscribe", { sessionId, fromSeq: 0 });
    await phone.client.call("sessions.prompt", { sessionId, clientMessageId: "desktop-status", content: [{ type: "text", text: "/status" }] });
    expect(phone.of(sessionId).some((event) => event.update.sessionUpdate === "ls_notice" && event.update.title === "/status" && event.update.detail?.includes("运行中"))).toBe(true);
    desktop.endTurn();
    await phone.client.call("sessions.unsubscribe", { sessionId });
  });

  it("imports desktop sub-agents and follows their files while the parent stays unchanged", async () => {
    const parent = deskCodex(disk, "agents-parent", "/desk/agents");
    const child = deskCodex(disk, "agents-child", "/desk/agents");
    parent.hold();
    child.hold();
    child.startTurn("review the changes");
    child.add({ type: "agentMessage", id: "child-a1", text: "Reviewing." });
    parent.startTurn("delegate the review");
    parent.add({ type: "subAgentActivity", id: "spawn-reviewer", kind: "started", agentThreadId: "agents-child", agentPath: "/root/reviewer" });
    await host.hub.refreshDiscovery();
    const sessionId = "codex:agents-parent";
    await phone.client.call("sessions.subscribe", { sessionId, fromSeq: 0 });
    const listed = () => host.hub.subagents(sessionId);
    expect(listed()).toMatchObject([{ toolCallId: "spawn-reviewer", task: "reviewer", running: true }]);
    expect(host.hub.subagent(sessionId, "spawn-reviewer").some((event) =>
      event.update.sessionUpdate === "agent_message_chunk" && event.update.parentToolCallId === "spawn-reviewer" && event.update.content.type === "text" && event.update.content.text === "Reviewing.")).toBe(true);

    // Let the parent's unchanged-file optimization settle, then change only the child.
    await sleep(100);
    child.add({ type: "agentMessage", id: "child-a2", text: "Review complete." });
    child.endTurn();
    await waitFor(() => phone.agentText(sessionId).includes("Review complete.") && !listed()[0]?.running);
    child.startTurn("check one more thing");
    await waitFor(() => listed()[0]?.running);
    child.add({ type: "agentMessage", id: "child-a3", text: "Checked again." });
    child.endTurn();
    await waitFor(() => phone.agentText(sessionId).includes("Checked again.") && !listed()[0]?.running);
    parent.add({ type: "subAgentActivity", id: "agent-finished", kind: "completed", agentThreadId: "agents-child", agentPath: "/root/reviewer" });
    parent.endTurn();
    await sleep(100);
    expect(listed()).toHaveLength(1);
    expect(phone.agentText(sessionId)).toBe("Reviewing.Review complete.Checked again.");
    await phone.client.call("sessions.unsubscribe", { sessionId });
  });

  it("opens with what that Codex has finished so far, shows driver=desktop, and emits zero persistent ls_notice spam", async () => {
    desk = deskCodex(disk, "desk-thread", "/desk/project");
    desk.hold();
    desk.startTurn("fix the build");
    desk.add({ type: "agentMessage", id: "a1", text: "Looking." });
    desk.add({ type: "commandExecution", id: "c1", command: "make", cwd: "/desk/project", status: "inProgress" });
    await host.hub.refreshDiscovery();

    await phone.client.call("sessions.subscribe", { sessionId: id, fromSeq: 0 });
    expect(phone.said(id)).toEqual(["fix the build"]);
    expect(phone.agentText(id)).toBe("Looking.");
    // The command still running there isn't shown half-done.
    expect(phone.tools(id)).toEqual([]);
    expect(host.hub.getSession(id)).toMatchObject({ state: "running", driver: "desktop" });
    await waitFor(() => phone.of(id).some((event) => event.update.sessionUpdate === "available_commands_update" && event.update.availableCommands.some((command) => command.name === "goal")));
    expect(await phone.client.call("sessions.goal", { sessionId: id, change: { action: "get" } })).toEqual({ goal: null });
    await expect(phone.client.call("sessions.goal", { sessionId: id, change: { action: "set", objective: "不要接管桌面会话" } })).rejects.toMatchObject({ appCode: "busy" });
    expect(phone.of(id).filter((e) => e.update.sessionUpdate === "ls_notice")).toEqual([]);
    expect(logs.filter((line) => line.includes("attach"))).toEqual([]);
  });

  it("follows what that Codex writes, each item once and only when it is complete", async () => {
    desk.finish("c1", { status: "completed", exitCode: 0, aggregatedOutput: "ok\n", durationMs: 5 });
    desk.add({ type: "agentMessage", id: "a2", text: "Built." });
    await waitFor(() => phone.agentText(id) === "Looking.Built.");
    expect(phone.tools(id)).toEqual([
      expect.objectContaining({ sessionUpdate: "tool_call", toolCallId: "c1", title: "make", status: "completed" }),
      expect.objectContaining({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", appendOutput: "ok\n" }),
    ]);
    // Looked at again and again, nothing comes twice.
    await sleep(100);
    expect(phone.kinds(id).filter((kind) => kind === "ls_message_done")).toHaveLength(2);
    expect(phone.tools(id)).toHaveLength(2);
  });

  it("queues ordinary prompts to Codex's official queue while locked (running or idle), refuses steer/stop/compact/interrupted honestly", async () => {
    // While running: ordinary prompts (default or whenBusy="queue") go to Codex's official queue (`thread/queue/add`).
    expect(await prompt(id, "d-run-1", "please check tests")).toEqual({ delivery: "queued" });
    expect(
      await phone.client.call("sessions.prompt", {
        sessionId: id,
        clientMessageId: "d-run-2",
        content: text("queue second item"),
        whenBusy: "queue",
      }),
    ).toEqual({ delivery: "queued" });
    expect(desk.queue().map((entry) => entry.clientUserMessageId)).toEqual(["d-run-1", "d-run-2"]);
    expect(host.hub.getSession(id).queue?.map((entry) => entry.clientMessageId)).toEqual(["d-run-1", "d-run-2"]);

    // Queue reorder and delete propagate directly to Codex's queue.
    await phone.client.call("sessions.reorderQueue", { sessionId: id, clientMessageIds: ["d-run-2", "d-run-1"] });
    await waitFor(() => desk.queue().map((entry) => entry.clientUserMessageId).join(",") === "d-run-2,d-run-1");
    await phone.client.call("sessions.unqueue", { sessionId: id, clientMessageId: "d-run-2" });
    await waitFor(() => desk.queue().map((entry) => entry.clientUserMessageId).join(",") === "d-run-1");

    // Explicit steer while desktop is running, cancel, /compact, and live permission edits remain refused honestly.
    const steerError = await phone.client
      .call("sessions.prompt", { sessionId: id, clientMessageId: "d-steer", content: text("steer now"), whenBusy: "steer" })
      .catch((error: unknown) => error);
    expect(steerError).toMatchObject({ appCode: "busy", message: expect.stringContaining("无法直接插话") });
    expect(desk.queue().map((entry) => entry.clientUserMessageId)).toEqual(["d-run-1"]);

    await expect(phone.client.call("sessions.cancel", { sessionId: id })).rejects.toMatchObject({
      appCode: "busy",
      message: expect.stringContaining("无法从外部强制停止"),
    });
    await expect(prompt(id, "d-compact", "/compact")).rejects.toMatchObject({
      appCode: "busy",
      message: expect.stringContaining("独占打开"),
    });
    await expect(phone.client.call("sessions.setConfig", { sessionId: id, optionId: "permissions", value: "full-access" })).rejects.toMatchObject({
      appCode: "not_supported",
    });

    // Desktop ends its running turn normally and drains the queued item from `queue_1.sqlite`.
    desk.endTurn();
    await waitFor(() => host.hub.getSession(id).state === "idle");
    expect(host.hub.getSession(id).driver).toBe("desktop");
    desk.runQueued("Tests passed.");
    await waitFor(() => phone.agentText(id) === "Looking.Built.Tests passed.");
    await waitFor(() => !host.hub.getSession(id).queue?.length);
    expect(phone.said(id)).toEqual(["fix the build", "please check tests"]);

    // When idle after a normally completed turn: prompts ALSO queue cleanly via `thread/queue/add` for Desktop's watcher.
    expect(await prompt(id, "d-idle", "follow up while idle")).toEqual({ delivery: "queued" });
    expect(desk.queue().map((entry) => entry.clientUserMessageId)).toEqual(["d-idle"]);
    expect(host.hub.getSession(id).queue?.map((entry) => entry.clientMessageId)).toEqual(["d-idle"]);
    desk.runQueued("Idle follow-up done.");
    await waitFor(() => phone.agentText(id) === "Looking.Built.Tests passed.Idle follow-up done.");
    await waitFor(() => !host.hub.getSession(id).queue?.length);
    expect(phone.of(id).filter((e) => e.update.sessionUpdate === "ls_notice")).toEqual([]);
  });

  it("refuses queueing when the desktop turn was manually interrupted so messages aren't trapped in a paused queue", async () => {
    const stopped = deskCodex(disk, "desk-interrupted-thread", "/desk/interrupted");
    stopped.hold();
    stopped.startTurn("do long refactor");
    stopped.add({ type: "agentMessage", id: "int-a1", text: "Starting..." });
    stopped.endTurn("interrupted");
    await host.hub.refreshDiscovery();

    const stoppedId = "codex:desk-interrupted-thread";
    await phone.client.call("sessions.subscribe", { sessionId: stoppedId, fromSeq: 0 });
    expect(host.hub.getSession(stoppedId)).toMatchObject({ state: "idle", driver: "desktop" });

    // Codex pauses external queue auto-dispatch after an interrupted turn; LinkShell refuses cleanly so the draft stays intact for Recheck / Fork.
    const err = await prompt(stoppedId, "int-msg-1", "continue please").catch((error: unknown) => error);
    expect(err).toMatchObject({ appCode: "busy", message: expect.stringContaining("手动中断") });
    expect(stopped.queue()).toEqual([]);
    expect(host.hub.getSession(stoppedId).queue).toBeUndefined();

    // Once Desktop runs and completes a turn normally again, queueing succeeds immediately.
    stopped.startTurn("resume from desktop");
    stopped.add({ type: "agentMessage", id: "int-a2", text: "Resumed." });
    stopped.endTurn("completed");
    expect(await prompt(stoppedId, "int-msg-2", "now queue works")).toEqual({ delivery: "queued" });
    expect(stopped.queue().map((entry) => entry.clientUserMessageId)).toEqual(["int-msg-2"]);

    // If Desktop releases its lock before polling the queued item, takeUp promotes and starts it immediately via thread/queue/start.
    stopped.letGo();
    await waitFor(() => host.hub.getSession(stoppedId).driver === "none");
    await waitFor(() => phone.agentText(stoppedId).includes("echo: now queue works"));
    await waitFor(() => !host.hub.getSession(stoppedId).queue?.length);
    await phone.client.call("sessions.unsubscribe", { sessionId: stoppedId });
  });

  it("forks a locked desktop thread immediately via official thread/fork into a controllable LinkShell session", async () => {
    const { session: forked } = await phone.client.call("sessions.fork", { sessionId: id, worktree: false });
    expect(forked.id).not.toBe(id);
    expect(forked.forkedFrom).toBe(id);
    expect(forked.driver).toBeUndefined();

    await phone.client.call("sessions.subscribe", { sessionId: forked.id, fromSeq: 0 });
    expect(phone.said(forked.id)).toEqual(["fix the build", "please check tests", "follow up while idle"]);
    expect(phone.agentText(forked.id)).toBe("Looking.Built.Tests passed.Idle follow-up done.");
    expect(await prompt(forked.id, "fork-msg-1", "continue in fork")).toEqual({ delivery: "started" });
    await waitFor(() => phone.turnsEnded(forked.id).length === 1);
    expect(phone.agentText(forked.id)).toBe("Looking.Built.Tests passed.Idle follow-up done.echo: continue in fork");

    // The new fork belongs to LinkShell even though the source belongs to desktop.
    await phone.client.call("sessions.unsubscribe", { sessionId: forked.id });
    await sleep(400);
    expect(existsSync(join(disk, `${forked.nativeId}.lock`))).toBe(true);
    await phone.client.call("sessions.archive", { sessionId: forked.id, archived: true });
    await waitFor(() => !existsSync(join(disk, `${forked.nativeId}.lock`)));
  });

  it("auto-promotes to full control as soon as the desktop app releases its lock, with nothing twice and nothing missing", async () => {
    // Written just before it closed, after the host last looked.
    desk.startTurn("one more thing");
    desk.add({ type: "agentMessage", id: "a3", text: "Done." });
    desk.endTurn();
    desk.letGo();

    // Auto-detection promotes while watched without requiring a failed send first.
    await waitFor(() => host.hub.getSession(id).driver === "none");
    expect(host.hub.getSession(id)).toMatchObject({ state: "idle", driver: "none" });

    expect(await prompt(id, "d3", "from LinkShell again")).toEqual({ delivery: "started" });
    await waitFor(() => phone.turnsEnded(id).length === 1);
    expect(phone.said(id)).toEqual(["fix the build", "please check tests", "follow up while idle", "one more thing", "from LinkShell again"]);
    expect(phone.agentText(id)).toBe("Looking.Built.Tests passed.Idle follow-up done.Done.echo: from LinkShell again");
    expect(phone.tools(id)).toHaveLength(2);
    expect(phone.of(id).filter((e) => e.update.sessionUpdate === "ls_notice")).toEqual([]);
    // What the client has is the log, in order.
    expect(phone.of(id).map((e) => e.seq)).toEqual(Array.from({ length: phone.of(id).length }, (_, i) => i + 1));

    // Nobody has it open: the host lets go of it, and another Codex can open it again.
    await phone.client.call("sessions.unsubscribe", { sessionId: id });
    await waitFor(() => !existsSync(join(disk, "desk-thread.lock")));
  });

  it("supports manual sessions.takeover recheck: reports busy while locked and promotes immediately once unlocked", async () => {
    const desk2 = deskCodex(disk, "desk-recheck-thread", "/desk/recheck");
    desk2.hold();
    desk2.startTurn("inspect lock");
    desk2.add({ type: "agentMessage", id: "a-rc-1", text: "Done." });
    desk2.endTurn();

    await host.hub.refreshDiscovery();
    const recheckId = "codex:desk-recheck-thread";
    await phone.client.call("sessions.subscribe", { sessionId: recheckId, fromSeq: 0 });
    expect(host.hub.getSession(recheckId).driver).toBe("desktop");

    // Still locked by the external desktop app -> manual recheck reports busy truthfully.
    await expect(phone.client.call("sessions.takeover", { sessionId: recheckId })).rejects.toMatchObject({
      appCode: "busy",
    });

    // External desktop releases lock -> manual recheck immediately promotes to driver="none".
    desk2.letGo();
    const result = await phone.client.call("sessions.takeover", { sessionId: recheckId });
    expect(result.driver).toBe("none");
    expect(host.hub.getSession(recheckId).driver).toBe("none");

    await phone.client.call("sessions.unsubscribe", { sessionId: recheckId });
    await waitFor(() => !existsSync(join(disk, "desk-recheck-thread.lock")));
  });
});

describe("a Codex thread the host loaded itself", () => {
  it("keeps control across idle disconnects until opted out, without unloading background work", async () => {
    const started = async (message: string, release = false) => {
      const { session } = await phone.client.call("sessions.create", { agent: "codex", cwd: "/own/project" });
      await phone.client.call("sessions.subscribe", { sessionId: session.id, fromSeq: 0 });
      await prompt(session.id, `own-${message}`, message);
      await waitFor(() => phone.turnsEnded(session.id).length === 1);
      if (release) await phone.client.call("sessions.setConfig", { sessionId: session.id, optionId: "keep_control", value: "off" });
      await phone.client.call("sessions.unsubscribe", { sessionId: session.id });
      return session;
    };
    const plain = await started("hello");
    const serving = await started("BACKGROUND start the dev server", true);
    await sleep(400);
    const terminal = await terminalCodex(sharedSocket);
    await expect(terminal.peer.request("thread/resume", { threadId: plain.nativeId })).rejects.toThrow(/active writer/);
    expect(existsSync(join(disk, `${serving.nativeId}.lock`))).toBe(true);

    await phone.client.call("sessions.subscribe", { sessionId: plain.id, fromSeq: host.hub.getSession(plain.id).lastSeq });
    expect(await prompt(plain.id, "own-again", "again")).toEqual({ delivery: "started" });
    await waitFor(() => phone.turnsEnded(plain.id).length === 2);
    expect(phone.said(plain.id)).toEqual(["hello", "again"]);
    expect(phone.agentText(plain.id)).toBe("echo: helloecho: again");
    await phone.client.call("sessions.setConfig", { sessionId: plain.id, optionId: "keep_control", value: "off" });
    await phone.client.call("sessions.unsubscribe", { sessionId: plain.id });
    await waitFor(() => !existsSync(join(disk, `${plain.nativeId}.lock`)));
    await terminal.peer.request("thread/resume", { threadId: plain.nativeId });
    terminal.close();
  });
});

describe("a Codex thread in Codex's background server (a plain codex in a terminal)", () => {
  let terminal: Awaited<ReturnType<typeof terminalCodex>>;
  let threadId: string;
  let id: string;

  it("is joined there while its turn runs: the history once, then what happens next", async () => {
    terminal = await terminalCodex(sharedSocket);
    threadId = (await terminal.peer.request<{ thread: { id: string } }>("thread/start", { cwd: "/term/project" })).thread.id;
    id = `codex:${threadId}`;
    await terminal.peer.request("turn/start", { threadId, input: input("SLOW count") });
    // Some of the reply has been written by the time the phone opens the session.
    await waitFor(() => terminal.notes.filter((note) => note.method === "item/agentMessage/delta").length > 5);
    await host.hub.refreshDiscovery();

    await phone.client.call("sessions.subscribe", { sessionId: id, fromSeq: 0 });
    expect(logs.filter((line) => line.includes("attach"))).toEqual([]);
    expect(host.hub.getSession(id).state).toBe("running");
    expect(phone.turnsStarted(id)).toHaveLength(1);
    await waitFor(() => phone.turnsEnded(id).length === 1);
    // The message it was in the middle of arrives whole, not from where the phone came in.
    expect(phone.agentText(id)).toBe(slowText);
    expect(phone.said(id)).toEqual(["SLOW count"]);
    expect(host.hub.getSession(id)).toMatchObject({ state: "idle", preview: slowText.trim() });
    expect(host.hub.getSession(id).driver).toBeUndefined();
  });

  it("takes a message from the phone, which the terminal sees too", async () => {
    expect(await prompt(id, "s1", "from the phone")).toEqual({ delivery: "started" });
    await waitFor(() => phone.turnsEnded(id).length === 2);
    expect(phone.agentText(id)).toBe(`${slowText}echo: from the phone`);
    expect(terminal.notes.some((note) => note.method === "item/completed" && note.params.item?.text === "echo: from the phone")).toBe(true);
    // `linkshell codex` on this session goes to the server the thread is in, not the host's own.
    expect(await phone.client.call("desktop.launch", { agent: "codex", sessionId: id, args: [] })).toEqual({
      command: FAKE_CODEX,
      args: ["--remote", `unix://${sharedSocket}`, "resume", threadId],
    });
  });

  it("stops, from the phone, a turn the terminal started", async () => {
    await terminal.peer.request("turn/start", { threadId, input: input("SLOW again") });
    await waitFor(() => phone.agentText(id).endsWith("w2 "));
    await phone.client.call("sessions.cancel", { sessionId: id });
    const ended = await waitFor(() => phone.turnsEnded(id)[2]);
    expect(ended.update).toMatchObject({ stopReason: "cancelled" });
    expect(terminal.notes.some((note) => note.method === "turn/completed" && note.params.turn?.status === "interrupted")).toBe(true);
    expect(phone.agentText(id)).not.toContain("w39 w0");
  });

  it("puts an approval asked there to the phone, and the phone's answer through", async () => {
    await terminal.peer.request("turn/start", { threadId, input: input("RUN the build") });
    const request = await waitFor(() => phone.of(id).find((e) => e.update.sessionUpdate === "ls_permission"));
    const requestId = (request.update as { requestId: string }).requestId;
    expect(host.hub.getSession(id)).toMatchObject({ state: "waiting", pendingPermissions: 1 });
    await phone.client.call("sessions.permission", { sessionId: id, requestId, optionId: "accept" });
    await waitFor(() => phone.turnsEnded(id).length === 4);
    expect(phone.tools(id).some((update) => update.sessionUpdate === "tool_call_update" && update.appendOutput === "hi\n")).toBe(true);
    expect(host.hub.getSession(id)).toMatchObject({ state: "idle", pendingPermissions: 0 });
  });

  it("is let go when no device has it open, and opens again where the terminal can join it, with nothing twice", async () => {
    await phone.client.call("sessions.unsubscribe", { sessionId: id });
    terminal.close();
    // The terminal quit and the host stopped following: the background server unloads it,
    // and any Codex could open it now.
    await waitFor(() => !existsSync(join(disk, `${threadId}.lock`)));

    const before = phone.of(id).length;
    await phone.client.call("sessions.subscribe", { sessionId: id, fromSeq: host.hub.getSession(id).lastSeq });
    expect(await prompt(id, "s2", "back again")).toEqual({ delivery: "started" });
    await waitFor(() => phone.turnsEnded(id).length === 5);
    // A thread that lived in the background server is opened there again, not
    // in the host's own app-server: a `codex resume` in a terminal joins it.
    expect(Number(readFileSync(join(disk, `${threadId}.lock`), "utf8"))).toBe(shared.pid);
    const back = await terminalCodex(sharedSocket);
    const resumed = await back.peer.request<{ thread: { turns: unknown[] } }>("thread/resume", { threadId });
    expect(resumed.thread.turns).toHaveLength(5);
    back.close();
    const added = phone.of(id).slice(before);
    expect(added.flatMap((e) => (e.update.sessionUpdate === "user_message_chunk" ? [e.update.content] : []))).toEqual([{ type: "text", text: "back again" }]);
    expect(phone.said(id)).toEqual(["SLOW count", "from the phone", "SLOW again", "RUN the build", "back again"]);
    expect(phone.of(id).map((e) => e.seq)).toEqual(Array.from({ length: phone.of(id).length }, (_, i) => i + 1));
    await phone.client.call("sessions.unsubscribe", { sessionId: id });
  });

  it("shows a command that is running when it joins, and its result when it ends", async () => {
    const approving = await terminalCodex(sharedSocket, { approves: true });
    const started = await approving.peer.request<{ thread: { id: string } }>("thread/start", { cwd: "/term/other" });
    const other = `codex:${started.thread.id}`;
    await approving.peer.request("turn/start", { threadId: started.thread.id, input: input("RUN LONG") });
    await waitFor(() => approving.notes.some((note) => note.method === "item/commandExecution/outputDelta"));
    await host.hub.refreshDiscovery();

    await phone.client.call("sessions.subscribe", { sessionId: other, fromSeq: 0 });
    expect(phone.tools(other)).toEqual([expect.objectContaining({ sessionUpdate: "tool_call", title: "echo hi", status: "in_progress" })]);
    await waitFor(() => phone.turnsEnded(other).length === 1);
    // What it printed before the phone came in is there too.
    expect(phone.tools(other).at(-1)).toMatchObject({ sessionUpdate: "tool_call_update", status: "completed", appendOutput: "hi\n" });
    expect(phone.agentText(other)).toBe("echo: RUN LONG");
    expect(phone.said(other)).toEqual(["RUN LONG"]);
    approving.close();
  });

  it("carries on in the host's own app-server when the background server goes away", async () => {
    const again = await terminalCodex(sharedSocket);
    const started = await again.peer.request<{ thread: { id: string } }>("thread/start", { cwd: "/term/last" });
    const last = `codex:${started.thread.id}`;
    await again.peer.request("turn/start", { threadId: started.thread.id, input: input("first") });
    await waitFor(() => again.notes.some((note) => note.method === "turn/completed"));
    await host.hub.refreshDiscovery();
    await phone.client.call("sessions.subscribe", { sessionId: last, fromSeq: 0 });
    expect(phone.agentText(last)).toBe("echo: first");

    again.close();
    shared.kill();
    await waitFor(() => logs.some((line) => line.includes("lost Codex's background server")));
    expect(await prompt(last, "l1", "still here")).toEqual({ delivery: "started" });
    await waitFor(() => phone.agentText(last) === "echo: firstecho: still here");
    expect(phone.said(last)).toEqual(["first", "still here"]);
  });
});
