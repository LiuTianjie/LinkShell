import { describe, expect, it } from "vitest";
import type { SessionSummary } from "@linkshell/wire";
import { turnActivity } from "../src/lib/turn-activity";

const session: SessionSummary = { id: "codex:one", nativeId: "one", agent: "codex", cwd: "/work", state: "idle", pendingPermissions: 0, createdAt: 1, updatedAt: 1, lastSeq: 0, archived: false };
const input = { session, online: true, ready: true, hasPermission: false, queued: 0 };

describe("conversation activity feedback", () => {
  it("separates delivery from execution and hides after completion", () => {
    const progress = { clientMessageId: "one", phase: "sending" as const, afterSeq: 0 };
    expect(turnActivity({ ...input, progress })).toMatchObject({ label: "正在发送…", animated: true });
    expect(turnActivity({ ...input, progress: { ...progress, phase: "starting" } })?.label).toContain("等待 Agent 开始");
    expect(turnActivity({ ...input, session: { ...session, state: "running", activity: { kind: "thinking" } } })?.label).toBe("思考中…");
    expect(turnActivity(input)).toBeUndefined();
  });

  it("words the phone's own states in the app's language", () => {
    const progress = { clientMessageId: "one", phase: "sending" as const, afterSeq: 0 };
    expect(turnActivity({ ...input, progress, locale: "en" })?.label).toBe("Sending…");
    expect(turnActivity({ ...input, progress, locale: "ja" })?.label).toBe("送信中…");
    expect(turnActivity({ ...input, online: false, locale: "en" })?.label).toBe("Disconnected, waiting to reconnect…");
  });

  it("keeps long-running tools and observed sessions visibly active without text chunks", () => {
    expect(turnActivity({ ...input, session: { ...session, state: "running" } })).toMatchObject({ label: "正在运行…", animated: true });
    expect(turnActivity({ ...input, session: { ...session, state: "running", activity: { kind: "tool", title: "pnpm test", toolKind: "execute" } } })?.label).toContain("pnpm test");
  });

  it("doesn't name a running call twice when its own row is in the conversation", () => {
    const view = {
      turnActive: true, permissions: [], turnStartedAt: 1,
      items: [{ kind: "tool" as const, id: "c", ts: 1, toolCallId: "c", title: "pnpm test", toolKind: "execute" as const, status: "in_progress" as const, content: [], locations: [], rawInput: { command: "pnpm test" } }],
    };
    const shown = turnActivity({ ...input, session: { ...session, state: "running" }, view: view as never });
    expect(shown).toMatchObject({ label: "本轮进行中", animated: true, startedAt: 1 });
  });

  it("stops the work animation for disconnection, approval, queueing and errors", () => {
    const running = { ...input, session: { ...session, state: "running" as const } };
    expect(turnActivity({ ...running, online: false })).toMatchObject({ tone: "muted", animated: false });
    expect(turnActivity({ ...running, hasPermission: true })).toBeUndefined();
    expect(turnActivity({ ...running, session: { ...running.session, state: "waiting" } })).toMatchObject({ tone: "waiting", animated: false });
    expect(turnActivity({ ...input, queued: 2 })).toMatchObject({ label: "已排队，等待 Agent 接收…", animated: false });
    expect(turnActivity({ ...input, session: { ...session, state: "error" } })).toMatchObject({ tone: "error", animated: false });
  });

  it("does not present cached execution as current while reconnect is restoring history", () => {
    const running = { ...input, session: { ...session, state: "running" as const } };
    expect(turnActivity({ ...running, online: false, connecting: true })).toMatchObject({ label: "正在恢复连接…", animated: true, tone: "muted" });
    expect(turnActivity({ ...running, online: false, connecting: false })).toMatchObject({ label: "连接已断开，等待重连…", animated: false });
    expect(turnActivity({ ...input, ready: false, session: { ...session, state: "running" } })?.label).toBe("正在同步会话…");
  });

  it("keeps idle cached sessions calm during the brief launch/resume settle window while surfacing optimistic sends", () => {
    expect(turnActivity({ ...input, online: false, connecting: true, ready: false, settling: true })).toBeUndefined();
    const progress = { clientMessageId: "optimistic-1", phase: "sending" as const, afterSeq: 0 };
    expect(turnActivity({ ...input, online: false, connecting: true, ready: false, settling: true, progress })).toMatchObject({
      label: "正在发送…",
      animated: true,
      tone: "active",
    });
  });
  it("says what the session waits for in the shared words", () => {
    const waiting = { ...session, state: "waiting" as const };
    expect(turnActivity({ ...input, session: waiting })?.label).toBe("等你处理");
    expect(turnActivity({ ...input, session: { ...waiting, permission: { requestId: "p", title: "Run?", options: [{ optionId: "y", name: "Yes", kind: "allow_once" }] } } })?.label).toBe("等你确认");
    expect(turnActivity({ ...input, locale: "en", session: { ...waiting, asyncQuestions: [{ id: "q", title: "Which?", options: [] }] } as never })?.label).toBe("Awaiting answer");
  });

  it("names the running turn's mode while it runs (a /boost turn from an older log)", () => {
    const view = {
      turnActive: true, permissions: [], turnStartedAt: 1,
      items: [{ kind: "user" as const, id: "agy:user:2478", ts: 1, blocks: [{ type: "text" as const, text: "/boost 把问题彻查一遍" }] }],
    };
    const running = { ...input, session: { ...session, state: "running" as const }, view: view as never };
    expect(turnActivity(running)?.label).toBe("深度思考 · 思考中…");
    expect(turnActivity({ ...running, locale: "en" })?.label).toBe("Boost · Thinking…");
    expect(turnActivity({ ...running, view: { ...view, turnActive: false } as never })?.label).not.toContain("深度思考");
  });
});
