import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentBlock, SessionConfigOption } from "@linkshell/wire";

const harness = vi.hoisted(() => {
  let uuidSeq = 0;
  return {
    resetUuid: () => {
      uuidSeq = 0;
    },
    nextUuid: () => `uuid-${++uuidSeq}`,
    send: vi.fn<
      (
        sessionId: string,
        content: ContentBlock[],
        options?: { now?: boolean; steer?: boolean; clientMessageId?: string },
      ) => Promise<"started" | "steered" | "queued" | "duplicate" | "failed">
    >(),
    setConfig: vi.fn<(sessionId: string, optionId: string, value: string) => Promise<void>>(),
    cancel: vi.fn<(sessionId: string) => Promise<void>>(),
    forkSession: vi.fn<(sessionId: string) => Promise<{ id: string }>>(),
    createSession: vi.fn<(params: { agent: string; cwd: string }) => Promise<{ id: string }>>(),
    rename: vi.fn<(sessionId: string, title: string) => Promise<void>>(),
    askSide: vi.fn<(sessionId: string, prompt: string) => Promise<{ sideId: string }>>(),
    routerPush: vi.fn(),
    alert: vi.fn(),
    session: {
      id: "claude:1",
      agent: "claude",
      cwd: "/repo",
    },
    config: [
      {
        id: "model",
        name: "Model",
        category: "model",
        current: "sonnet",
        values: [
          { value: "sonnet", name: "Sonnet" },
          { value: "opus", name: "Opus" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        current: "default",
        values: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
        ],
      },
    ] as SessionConfigOption[],
  };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useMemo: <T>(fn: () => T) => fn(),
    useRef: <T>(initial: T) => ({ current: initial }),
    useEffect: () => {},
  };
});

vi.mock("expo-crypto", () => ({
  randomUUID: () => harness.nextUuid(),
}));

vi.mock("expo-router", () => ({
  router: { push: harness.routerPush },
}));

vi.mock("react-native", () => ({
  Alert: { alert: harness.alert },
}));

vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItemSync: vi.fn(), removeItemSync: vi.fn() },
}));

vi.mock("@/lib/locale", () => ({
  useLocale: () => ({
    locale: "zh" as const,
    pick: (copy: { zh: string; en: string; ja: string }) => copy.zh,
  }),
}));

vi.mock("@/lib/client", () => ({
  useActions: () => ({
    send: harness.send,
    setConfig: harness.setConfig,
    cancel: harness.cancel,
    forkSession: harness.forkSession,
    createSession: harness.createSession,
    rename: harness.rename,
    askSide: harness.askSide,
  }),
  useClient: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      sessions: { [harness.session.id]: harness.session },
      views: { [harness.session.id]: { commands: [], config: harness.config, usage: { usedTokens: 100, contextWindow: 1000 } } },
      machine: {
        agents: [{ id: "claude", capabilities: { side: true } }],
      },
    }),
}));

const { useSessionCommands } = await import("../src/lib/use-session-commands");

describe("useSessionCommands (A.4 slash validation & U1 submission idempotency)", () => {
  beforeEach(() => {
    harness.resetUuid();
    harness.send.mockReset();
    harness.setConfig.mockReset();
    harness.cancel.mockReset();
    harness.forkSession.mockReset();
    harness.createSession.mockReset();
    harness.rename.mockReset();
    harness.askSide.mockReset();
    harness.routerPush.mockReset();
    harness.alert.mockReset();
  });

  it("rejects invalid slash command arguments locally and never falls through to actions.send", async () => {
    const { send } = useSessionCommands("claude:1");

    await expect(send([{ type: "text", text: "/model nonexistent" }])).rejects.toThrow(/无效取值/);
    await expect(send([{ type: "text", text: "/fork unexpected" }])).rejects.toThrow(/不需要参数/);
    await expect(send([{ type: "text", text: "/new unexpected" }])).rejects.toThrow(/不需要参数/);
    expect(harness.send).not.toHaveBeenCalled();

    // Valid config update & follow-up prompt on `/plan`.
    harness.setConfig.mockResolvedValue(undefined);
    harness.send.mockResolvedValue("started");
    expect(await send([{ type: "text", text: "/model opus" }])).toBe("handled");
    expect(harness.setConfig).toHaveBeenCalledWith("claude:1", "model", "opus");

    expect(await send([{ type: "text", text: "/plan refactor auth" }])).toBe("started");
    expect(harness.setConfig).toHaveBeenCalledWith("claude:1", "mode", "plan");
    expect(harness.send).toHaveBeenCalledWith(
      "claude:1",
      [{ type: "text", text: "refactor auth" }],
      expect.objectContaining({ clientMessageId: "uuid-1" }),
    );
  });

  it("reuses clientMessageId on unedited retry after failure and mints a fresh ID on edit or after success (U1)", async () => {
    const { send } = useSessionCommands("claude:1");
    const prompt: ContentBlock[] = [{ type: "text", text: "ship the fix" }];

    // First attempt fails -> keeps pending submission id `uuid-1`.
    harness.send.mockResolvedValueOnce("failed");
    expect(await send(prompt)).toBe("failed");
    expect(harness.send).toHaveBeenNthCalledWith(1, "claude:1", prompt, { clientMessageId: "uuid-1" });

    // Unedited retry -> MUST reuse `uuid-1` for Host deduplication.
    harness.send.mockResolvedValueOnce("failed");
    expect(await send(prompt)).toBe("failed");
    expect(harness.send).toHaveBeenNthCalledWith(2, "claude:1", prompt, { clientMessageId: "uuid-1" });

    // Edited retry -> MUST mint fresh `uuid-2`.
    const edited: ContentBlock[] = [{ type: "text", text: "ship the fix with tests" }];
    harness.send.mockResolvedValueOnce("started");
    expect(await send(edited)).toBe("started");
    expect(harness.send).toHaveBeenNthCalledWith(3, "claude:1", edited, { clientMessageId: "uuid-2" });

    // Next distinct turn with the exact same text after prior success -> MUST mint fresh `uuid-3`.
    harness.send.mockResolvedValueOnce("started");
    expect(await send(edited)).toBe("started");
    expect(harness.send).toHaveBeenNthCalledWith(4, "claude:1", edited, { clientMessageId: "uuid-3" });
  });
});
