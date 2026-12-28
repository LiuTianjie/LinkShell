import type { TerminalInfo } from "@linkshell/wire";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type { Connection } from "../src/core";
import {
  getTerminalStageController,
  resetTerminalStagesForTests,
} from "../src/features/inspector/terminal-runtime";

const PROMPT = "\x1b[?2004h";
const RUNNING = "\x1b[?2004l";

function rig() {
  const listeners = new Map<string, (payload: unknown) => void>();
  const terminals: TerminalInfo[] = [];
  let seq = 0;
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "terminals.create") {
      const terminal = {
        id: `t${terminals.length + 1}`,
        title: "zsh",
        cwd: "/work",
        cols: 80,
        rows: 24,
        exitCode: null,
        sessionId: params.sessionId,
      } as unknown as TerminalInfo;
      terminals.push(terminal);
      return { terminal };
    }
    if (method === "terminals.list") return { terminals: terminals.map((t) => ({ ...t })) };
    if (method === "terminals.attach") {
      const terminal = terminals.find((t) => t.id === params.terminalId);
      return { terminal, reset: false, replay: "", seq: 0 };
    }
    return {};
  });
  const connection = {
    computer: { key: "pc", machine: { platform: "darwin" } },
    store: createStore(() => ({ status: "online", machine: { platform: "darwin" } })),
    link: {
      call,
      on: (name: string, fn: (payload: unknown) => void) => {
        listeners.set(name, fn);
        return () => listeners.delete(name);
      },
    },
  } as unknown as Connection;
  const controller = getTerminalStageController("pc");
  controller.bindConnection(connection);
  return {
    controller,
    terminals,
    output: (terminalId: string, data: string) =>
      listeners.get("terminal.output")!({ terminalId, seq: ++seq, data }),
    run: async (command: string, sessionId = "s1") => {
      const done = controller.runCommand({ cwd: "/work", sessionId, command });
      await vi.advanceTimersByTimeAsync(2500);
      return (await done)?.id;
    },
    inputs: () =>
      call.mock.calls.filter(([m]) => m === "terminals.input").map(([, p]) => [p.terminalId, p.data]),
  };
}

describe("the terminal a code block runs in", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });
  afterEach(() => {
    resetTerminalStagesForTests();
    vi.useRealTimers();
  });

  it("is the session's previous one once that is back at its prompt, cleared first", async () => {
    const r = rig();
    expect(await r.run("date")).toBe("t1");
    r.output("t1", `${RUNNING}today\r\n${PROMPT}% half-typed`);
    expect(await r.run("pwd")).toBe("t1");
    expect(r.inputs()).toEqual([["t1", "\x03pwd\r"]]);
    expect(await r.run("pwd", "s2")).toBe("t2");
  });

  it("is a new one while a command runs, and ^C never reaches that command", async () => {
    const r = rig();
    await r.run("ping");
    r.output("t1", `${PROMPT}${RUNNING}`);
    expect(await r.run("date")).toBe("t2");
    expect(r.inputs()).toEqual([]);
  });

  it("is a new one when another program waits for input, or the shell shows no prompt mode", async () => {
    const r = rig();
    await r.run("python3");
    r.output("t1", `${PROMPT}>>> `);
    r.terminals[0]!.title = "python3";
    expect(await r.run("date")).toBe("t2");
    r.output("t2", "bash-3.2$ ");
    expect(await r.run("date")).toBe("t3");
    expect(r.inputs()).toEqual([]);
  });

  it("does not take the prompt between two commands for a free one", async () => {
    const r = rig();
    await r.run("a\rb");
    r.output("t1", PROMPT);
    const done = r.controller.runCommand({ cwd: "/work", sessionId: "s1", command: "date" });
    await vi.advanceTimersByTimeAsync(200);
    r.output("t1", RUNNING);
    await vi.advanceTimersByTimeAsync(2500);
    expect((await done)?.id).toBe("t2");
    expect(r.inputs()).toEqual([]);
  });

  it("does not run two blocks clicked together at the same prompt", async () => {
    const r = rig();
    await r.run("date");
    r.output("t1", PROMPT);
    await vi.advanceTimersByTimeAsync(500);
    const first = r.controller.runCommand({ cwd: "/work", sessionId: "s1", command: "ping" });
    const second = r.controller.runCommand({ cwd: "/work", sessionId: "s1", command: "pwd" });
    expect((await first)?.id).toBe("t1");
    r.output("t1", RUNNING);
    await vi.advanceTimersByTimeAsync(2500);
    expect((await second)?.id).toBe("t2");
    expect(r.inputs()).toEqual([["t1", "\x03ping\r"]]);
  });

  it("is a new one after the previous was closed", async () => {
    const r = rig();
    await r.run("date");
    r.output("t1", PROMPT);
    await r.controller.closeTerminal("t1");
    expect(await r.run("pwd")).toBe("t2");
  });
});
