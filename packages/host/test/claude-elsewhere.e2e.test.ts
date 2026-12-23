import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEvent } from "@linkshell/wire";
import { ClaudeDriver } from "../src/drivers/claude/driver.js";
import { connectHost } from "../src/rpc/client.js";
import { startHost, type RunningHost } from "../src/host.js";

// Sessions another Claude on the computer has open (a `claude` in a terminal,
// the desktop app), as Claude's own files show them: the transcript under
// projects/<encoded cwd>/ and the holder record sessions/<pid>.json. The
// "Claude" here is a process that only sleeps; the files are written by hand.

const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url));
chmodSync(FAKE_CLAUDE, 0o755);
chmodSync(FAKE_ACP, 0o755);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (t: string) => [{ type: "text" as const, text: t }];
const encode = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "lsh-claude-elsewhere-")));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const configDir = join(home, "claude-config");
  const workDir = join(home, "work", "my-app");
  mkdirSync(workDir, { recursive: true });
  const resumeLog = join(home, "resumes.log");
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: configDir, FAKE_ACP_CLAUDE_DIR: configDir, FAKE_ACP_CLAUDE_RESUME_LOG: resumeLog };
  const nativeId = randomUUID();
  const id = `claude:${nativeId}`;
  const transcriptIn = (cwd: string) => join(configDir, "projects", encode(cwd), `${nativeId}.jsonl`);
  /** A transcript line as a Claude on the computer writes it. */
  const line = (cwd: string, entry: Record<string, unknown>, at = Date.now()) =>
    `${JSON.stringify({ isSidechain: false, uuid: randomUUID(), timestamp: new Date(at).toISOString(), cwd, sessionId: nativeId, entrypoint: "cli", ...entry })}\n`;
  const user = (cwd: string, content: string, at?: number) => line(cwd, { type: "user", message: { role: "user", content } }, at);
  const reply = (cwd: string, said: string, at?: number) =>
    line(cwd, { type: "assistant", message: { id: `msg_${randomUUID().slice(0, 8)}`, role: "assistant", content: [{ type: "text", text: said }], stop_reason: "end_turn" } }, at);
  const resumes = () => (existsSync(resumeLog) ? readFileSync(resumeLog, "utf8").trim().split("\n").map((raw) => JSON.parse(raw) as { sessionId: string; cwd: string }) : []);
  return { home, configDir, workDir, env, nativeId, id, transcriptIn, line, user, reply, resumes };
}

/**
 * A process that outlives the shell that started it, as the Claude a holder
 * record names. It only waits, and ends on Ctrl-C as a Claude's turn does
 * (its own handler: a shell starts background commands with SIGINT ignored).
 */
function sleeper(): number {
  const script = "process.on('SIGINT', () => process.exit(0)); setTimeout(() => {}, 60000);";
  const pid = Number(execSync(`'${process.execPath}' -e "${script}" >/dev/null 2>&1 & echo $!`, { shell: "/bin/sh" }).toString().trim());
  cleanups.push(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  });
  return pid;
}
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    // (A killed child of a shell that has gone lingers as a zombie until it is reaped.)
    return !execSync(`ps -o stat= -p ${pid} || true`).toString().trim().startsWith("Z");
  } catch {
    return false;
  }
};
/** A process's start as Claude records it. */
const startOf = (pid: number) => execSync(`ps -o lstart= -p ${pid}`, { env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).toString().trim();

/** Claude's record that the process `pid` has the session open, and what it says it is doing. */
function holderRecord(s: ReturnType<typeof setup>, pid: number, entry: Record<string, unknown>): void {
  mkdirSync(join(s.configDir, "sessions"), { recursive: true });
  writeFileSync(
    join(s.configDir, "sessions", `${pid}.json`),
    JSON.stringify({ pid, sessionId: s.nativeId, cwd: s.workDir, kind: "interactive", entrypoint: "cli", procStart: startOf(pid), pidDomain: process.platform, statusUpdatedAt: Date.now(), ...entry }),
  );
}

async function boot(s: ReturnType<typeof setup>, busyWindowMs: number, logs: string[] = []) {
  const host = await startHost({
    home: s.home,
    version: "test",
    drivers: () => [new ClaudeDriver({ env: s.env, hostVersion: "test", claudeCommand: FAKE_CLAUDE, adapter: { command: FAKE_ACP, args: [] }, busyWindowMs, holderCheckMs: 100 })],
    log: (message) => logs.push(message),
  });
  cleanups.push(() => host.stop());
  return host;
}

async function phone(host: RunningHost, sessionId: string) {
  const client = await connectHost(host.paths.hostSocket);
  cleanups.push(() => client.close());
  const events: SessionEvent[] = [];
  client.on("session.event", (event) => events.push(event));
  await client.call("sessions.subscribe", { sessionId, fromSeq: 0 });
  /** Each message's text, its chunks put together. */
  const texts = (kind: "agent_message_chunk" | "user_message_chunk") => {
    const byMessage = new Map<string, string>();
    for (const { sessionId: of, update } of events) {
      if (of === sessionId && update.sessionUpdate === kind && update.content.type === "text") byMessage.set(update.messageId, (byMessage.get(update.messageId) ?? "") + update.content.text);
    }
    return [...byMessage.values()];
  };
  return { client, agentTexts: () => texts("agent_message_chunk"), userTexts: () => texts("user_message_chunk") };
}

describe.skipIf(process.platform === "win32")("a Claude session another Claude on the computer has open", () => {
  it("queues a phone message for as long as that Claude says it is busy or waiting, however long its transcript has been quiet", async () => {
    const s = setup();
    // A turn that started an hour ago and has written nothing since: a long command.
    const hourAgo = Date.now() - 3_600_000;
    const transcript = s.transcriptIn(s.workDir);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(
      transcript,
      s.user(s.workDir, "run the migration", hourAgo) +
        s.line(s.workDir, { type: "assistant", message: { id: "msg_run", role: "assistant", content: [{ type: "tool_use", id: "toolu_run", name: "Bash", input: { command: "./migrate.sh" } }], stop_reason: "tool_use" } }, hourAgo),
    );
    utimesSync(transcript, hourAgo / 1000, hourAgo / 1000);
    const pid = sleeper();
    holderRecord(s, pid, { status: "busy" });
    const logs: string[] = [];
    // (The quiet window is far shorter than the turn has been quiet: it mustn't count against that Claude's own word.)
    const host = await boot(s, 300, logs);
    const session = () => host.hub.getSession(s.id);
    expect(session().state).toBe("running");
    const p = await phone(host, s.id);

    expect(await p.client.call("sessions.prompt", { sessionId: s.id, clientMessageId: "a", content: text("from the phone") })).toEqual({ delivery: "queued" });
    await expect(p.client.call("sessions.takeover", { sessionId: s.id })).rejects.toMatchObject({ appCode: "busy" });
    // Many checks later it still waits, and nothing of this host's has opened the session.
    await pause(600);
    expect(session().queue?.map((entry) => entry.text)).toEqual(["from the phone"]);
    expect(session().driver).toBe("none");
    expect(s.resumes()).toEqual([]);

    // Stopped on a permission prompt in its own window: the phone shows it waiting, as a session of its own would.
    holderRecord(s, pid, { status: "waiting" });
    await waitFor(() => session().state === "waiting");
    await pause(400);
    expect(s.resumes()).toEqual([]);

    // A word a newer Claude might use: not "idle", so the session is still in use, and the log says what was read.
    holderRecord(s, pid, { status: "pondering" });
    await waitFor(() => session().state === "running");
    await pause(400);
    expect(s.resumes()).toEqual([]);
    expect(session().queue?.map((entry) => entry.text)).toEqual(["from the phone"]);
    await waitFor(() => logs.some((message) => message.includes("pondering")));

    // Its turn is over: the message goes out, once.
    holderRecord(s, pid, { status: "idle" });
    await waitFor(() => p.agentTexts().includes("echo: from the phone"));
    expect(s.resumes()).toEqual([expect.objectContaining({ sessionId: s.nativeId, cwd: s.workDir })]);
    expect(session().queue ?? []).toEqual([]);
    expect(p.userTexts().filter((said) => said === "from the phone")).toHaveLength(1);
  }, 30_000);

  it("is not held by a record whose pid now belongs to another process, which is never signalled", async () => {
    const s = setup();
    const transcript = s.transcriptIn(s.workDir);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, s.user(s.workDir, "first") + s.reply(s.workDir, "done"));
    // A Claude that crashed left its record; its pid has since gone to an unrelated process.
    const stranger = sleeper();
    holderRecord(s, stranger, { status: "busy", procStart: "Mon Jan  1 00:00:00 2024" });
    const host = await boot(s, 60_000);
    const session = () => host.hub.getSession(s.id);
    expect(session().state).toBe("idle");
    const p = await phone(host, s.id);

    // A Claude that does run a turn here, beside the stale record.
    const holder = sleeper();
    holderRecord(s, holder, { status: "busy" });
    appendFileSync(transcript, s.user(s.workDir, "a long job"));
    await waitFor(() => session().state === "running");
    expect(await p.client.call("sessions.prompt", { sessionId: s.id, clientMessageId: "a", content: text("urgent") })).toEqual({ delivery: "queued" });
    // "Send now" interrupts the Claude that runs the turn, and only it.
    await p.client.call("sessions.sendQueued", { sessionId: s.id });
    await waitFor(() => p.agentTexts().includes("echo: urgent"));
    expect(running(holder)).toBe(false);
    expect(running(stranger)).toBe(true);

    // With only the stale record left, nobody holds the session: stop has nothing to interrupt, and a message is simply sent.
    await waitFor(() => session().state === "idle");
    await p.client.call("sessions.cancel", { sessionId: s.id });
    expect(await p.client.call("sessions.prompt", { sessionId: s.id, clientMessageId: "b", content: text("again") })).toEqual({ delivery: "started" });
    await waitFor(() => p.agentTexts().includes("echo: again"));
    expect(running(stranger)).toBe(true);
  }, 30_000);

  it("follows a session Claude moved to another directory, and takes it over there", async () => {
    const s = setup();
    const worktree = join(s.workDir, ".claude", "worktrees", "feature");
    mkdirSync(worktree, { recursive: true });
    const old = s.transcriptIn(s.workDir);
    mkdirSync(dirname(old), { recursive: true });
    writeFileSync(old, s.user(s.workDir, "first") + s.reply(s.workDir, "done"));
    const host = await boot(s, 60_000);
    const session = () => host.hub.getSession(s.id);
    expect(session().cwd).toBe(s.workDir);
    const p = await phone(host, s.id);

    // Into a worktree: the session goes on in the new directory's folder, which says so itself;
    // the old folder keeps a copy, with the same record and (as seen on a real computer) the later time.
    const moved = s.transcriptIn(worktree);
    mkdirSync(dirname(moved), { recursive: true });
    const relocated = `${JSON.stringify({ type: "relocated", relocatedCwd: worktree, sessionId: s.nativeId })}\n`;
    copyFileSync(old, moved);
    appendFileSync(moved, relocated + s.user(worktree, "in the worktree") + s.reply(worktree, "worktree done"));
    appendFileSync(old, relocated);
    utimesSync(old, Date.now() / 1000 + 5, Date.now() / 1000 + 5);

    // What Claude writes in the new place reaches the phone, once, and the session is shown where it now works.
    await waitFor(() => p.agentTexts().includes("worktree done"));
    expect(p.userTexts()).toEqual(["first", "in the worktree"]);
    await waitFor(() => session().cwd === worktree);
    // A discovery (which lists the session by the directory it started in) leaves it there.
    await host.hub.refreshDiscovery();
    expect(session().cwd).toBe(worktree);

    // Continued from the phone: resumed in the new directory, and written to the copy Claude uses.
    expect(await p.client.call("sessions.prompt", { sessionId: s.id, clientMessageId: "a", content: text("from the phone") })).toEqual({ delivery: "started" });
    await waitFor(() => p.agentTexts().includes("echo: from the phone"));
    expect(s.resumes()).toEqual([expect.objectContaining({ sessionId: s.nativeId, cwd: worktree })]);
    expect(readFileSync(moved, "utf8")).toContain("from the phone");
    expect(readFileSync(old, "utf8")).not.toContain("from the phone");
    expect(p.userTexts()).toEqual(["first", "in the worktree", "from the phone"]);
  }, 30_000);

  it("opens a session that moved while nobody followed it from its new directory", async () => {
    const s = setup();
    const elsewhere = join(s.home, "work", "other-app");
    mkdirSync(elsewhere, { recursive: true });
    // /cd, an older Claude: the transcript itself went to the new folder, with no record of the move.
    const moved = s.transcriptIn(elsewhere);
    mkdirSync(dirname(moved), { recursive: true });
    writeFileSync(moved, s.user(s.workDir, "first") + s.reply(s.workDir, "done") + s.user(elsewhere, "after the move") + s.reply(elsewhere, "moved"));
    const host = await boot(s, 60_000);
    const p = await phone(host, s.id);
    expect(p.agentTexts()).toEqual(["done", "moved"]);
    expect(host.hub.getSession(s.id).cwd).toBe(elsewhere);
    await p.client.call("sessions.takeover", { sessionId: s.id });
    expect(s.resumes()).toEqual([expect.objectContaining({ cwd: elsewhere })]);
  }, 30_000);
});
