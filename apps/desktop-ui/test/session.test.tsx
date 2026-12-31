import { Profiler, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createStore } from "zustand/vanilla";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  emptyView,
  type ClientActions,
  type ClientState,
  type SessionView,
  type TimelineItem,
} from "@linkshell/client-core";
import type {
  MethodResult,
  PendingPermissionSummary,
  SessionSummary,
} from "@linkshell/wire";
import {
  DESKTOP_LOCAL,
  composerDrafts,
  composerPendingSubmissions,
  diffReviewStore,
  draftKeyFor,
  engine,
  routerStore,
  type Computer,
  type Connection,
} from "../src/core";
import { DialogProvider } from "../src/primitives";
import {
  INSPECTOR_OPEN_FILE_EVENT,
  MarkdownView,
  NewSessionWorkspace,
  SessionHeaderActions,
  SessionWorkspace,
  sessionKeyOf,
  sessionUiStore,
} from "../src/features/session";
import { DiffBlock } from "../src/features/session/DiffBlock";
import { desktopHostImageCache } from "../src/features/session/MarkdownView";
import { SessionComposer } from "../src/features/session/SessionComposer";
import {
  desktopTimelineItems,
  resolveFileHrefTarget,
} from "../src/features/session/session-helpers";
import {
  inspectorTabsStore,
  resetInspectorTabsForTests,
} from "../src/features/inspector";
import { readStyles } from "./stylesheets";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// A message whose text holds this marker makes its Markdown renderer throw, standing in for any
// malformed row; everything else renders through the real component.
const THROWING_MARKDOWN = "__render_fault__";
vi.mock("../src/features/session/MarkdownView", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/features/session/MarkdownView")>();
  const Real = actual.MarkdownView;
  function MarkdownViewMaybeThrowing(props: Parameters<typeof Real>[0]) {
    if (props.text.includes(THROWING_MARKDOWN)) throw new Error("row render fault");
    return <Real {...props} />;
  }
  return { ...actual, MarkdownView: MarkdownViewMaybeThrowing };
});

function createMockConnection(overrides?: {
  state?: Partial<ClientState>;
  actions?: Partial<ClientActions>;
  rpcCall?: (method: string, params: unknown) => Promise<unknown>;
}) {
  const computer: Computer = {
    key: DESKTOP_LOCAL,
    gateway: DESKTOP_LOCAL,
    machine: {
      id: "machine-local-1",
      name: "MacBook Pro",
      platform: "darwin",
      online: true,
      via: "paired",
    },
  };

  const agentModelsSpy = vi.fn(
    async (
      _agent: string,
      _cwd?: string,
      model?: string,
    ): Promise<MethodResult<"agents.models">> => ({
      current: "gpt-5.3-codex",
      models: [
        {
          value: "gpt-5.3-codex",
          name: "GPT-5.3-Codex",
          description: "Balanced coding model",
        },
        {
          value: "gpt-5.4-pro",
          name: "GPT-5.4-Pro",
          description: "Deep reasoning model",
        },
      ],
      config: [
        {
          id: "mode",
          name: "Permission Mode",
          category: "mode",
          current: "auto",
          values: [
            { value: "auto", name: "Auto" },
            { value: "plan", name: "Plan Mode" },
          ],
        },
        {
          id: "effort",
          name: "Effort",
          category: "effort",
          current: model === "gpt-5.4-pro" ? "high" : "medium",
          values: [
            { value: "low", name: "low" },
            { value: "medium", name: "medium" },
            { value: "high", name: "high" },
          ],
        },
      ],
    }),
  );

  const createSessionSpy = vi.fn(
    async (input: Parameters<ClientActions["createSession"]>[0]): Promise<SessionSummary> => ({
      id: `${input.agent}:thread-101`,
      agent: input.agent,
      nativeId: "thread-101",
      cwd: input.cwd,
      state: "idle",
      pendingPermissions: 0,
      model: input.model,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      lastSeq: 0,
      archived: false,
    }),
  );

  const sendSpy = vi.fn<ClientActions["send"]>(async () => "started");
  const setConfigSpy = vi.fn<ClientActions["setConfig"]>(async () => {});
  const respondSpy = vi.fn<ClientActions["respond"]>(async () => {});
  const answerSpy = vi.fn<ClientActions["answer"]>(async () => {});
  const answerAsyncSpy = vi.fn<ClientActions["answerAsync"]>(async () => {});
  const cancelSpy = vi.fn<ClientActions["cancel"]>(async () => {});
  const sendQueuedNowSpy = vi.fn<ClientActions["sendQueuedNow"]>(async () => {});
  const takeQueuedSpy = vi.fn<ClientActions["takeQueued"]>(async () => [
    { type: "text", text: "queued text back" },
  ]);
  const unqueueSpy = vi.fn<ClientActions["unqueue"]>(async () => true);

  const store = createStore<ClientState & ClientActions>(() => ({
    status: "online",
    machine: {
      machineId: "machine-local-1",
      hostname: "MacBook Pro",
      platform: "darwin",
      hostVersion: "2.5.0",
      protocol: 4,
      home: "/Users/dev",
      agents: [
        {
          id: "codex",
          label: "Codex",
          tier: "multi_client",
          installed: true,
          version: "0.99.0",
          capabilities: { models: true, modes: true, interrupt: true, steer: true, side: true },
        },
        {
          id: "claude",
          label: "Claude Code",
          tier: "handoff",
          installed: true,
          version: "1.0.20",
          capabilities: { models: true, modes: true },
        },
      ],
    },
    sessions: {},
    sessionsLoaded: true,
    notices: {},
    interactions: {},
    projects: [
      {
        cwd: "/Users/dev/linkshell",
        name: "linkshell",
        lastActiveAt: 1_700_000_000_000,
        sessionCount: 4,
        branch: "main",
      },
    ],
    views: {},
    open: {},
    ready: {},
    loadingEarlier: {},
    subagents: {},
    workflows: {},
    tasks: {},
    subagentViews: {},
    outbox: {},
    queueing: {},
    promptProgress: {},
    sides: {},
    dismissNotice: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    unlock: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
    openSession: vi.fn(),
    closeSession: vi.fn(),
    send: sendSpy,
    retry: vi.fn(async () => {}),
    discard: vi.fn(),
    respond: respondSpy,
    answer: answerSpy,
    answerAsync: answerAsyncSpy,
    cancel: cancelSpy,
    takeover: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    setConfig: setConfigSpy,
    agentModels: agentModelsSpy,
    createSession: createSessionSpy,
    forkSession: vi.fn(async () => ({
      id: "codex:forked-1",
      agent: "codex",
      nativeId: "forked-1",
      cwd: "/Users/dev/linkshell",
      state: "idle",
      pendingPermissions: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastSeq: 0,
      archived: false,
    })),
    gitInfo: vi.fn(async () => ({
      root: "/Users/dev/linkshell",
      branch: "feat/desktop",
      head: "a1b2c3d",
      dirty: false,
    })),
    listWorktrees: vi.fn(async () => []),
    removeWorktree: vi.fn(async () => {}),
    unqueue: unqueueSpy,
    takeQueued: takeQueuedSpy,
    sendQueuedNow: sendQueuedNowSpy,
    reorderQueue: vi.fn(async () => {}),
    archive: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
    loadArchived: vi.fn(async () => {}),
    loadMoreSessions: vi.fn(async () => {}),
    loadEarlier: vi.fn(async () => false),
    loadTasks: vi.fn(async () => []),
    loadTaskOutput: vi.fn(async () => ({ text: "", start: 0, size: 0 })),
    stopTask: vi.fn(async () => {}),
    loadSubagents: vi.fn(async () => []),
    openSubagent: vi.fn(async () => true),
    closeSubagent: vi.fn(),
    loadImage: vi.fn(async () => "data:image/png;base64,AAAA"),
    loadSides: vi.fn(async () => []),
    askSide: vi.fn(async () => ({ id: "s1", question: "q", answer: "a", streaming: false, createdAt: 0 })),
    cancelSide: vi.fn(async () => {}),
    closeSide: vi.fn(async () => {}),
    ...overrides?.state,
    ...overrides?.actions,
  }));

  const linkCallSpy = vi.fn(async (method: string, params: unknown) => {
    if (overrides?.rpcCall) return overrides.rpcCall(method, params);
    if (method === "fs.projectFiles") {
      return {
        files: [
          { path: "/Users/dev/linkshell/src/App.tsx", relativePath: "src/App.tsx" },
        ],
        truncated: false,
      };
    }
    if (method === "fs.list") {
      return {
        path: "/Users/dev",
        home: "/Users/dev",
        entries: [{ name: "linkshell", path: "/Users/dev/linkshell", project: true }],
      };
    }
    return { ok: true };
  });

  const acquireSpy = vi.fn(() => () => {});

  const connection = {
    computer,
    store,
    link: {
      status: "online",
      call: linkCallSpy,
      reconnectNow: vi.fn(),
    },
    streams: {
      start: vi.fn(),
      stop: vi.fn(),
      connect: vi.fn(),
    },
    sessions: {
      acquire: acquireSpy,
      evict: vi.fn(),
      close: vi.fn(),
    },
  } as unknown as Connection;

  engine.state.setState({
    computers: [computer],
    localComputer: computer,
    connection,
    ready: true,
  });

  return {
    connection,
    store,
    spies: {
      agentModelsSpy,
      createSessionSpy,
      sendSpy,
      setConfigSpy,
      respondSpy,
      answerSpy,
      answerAsyncSpy,
      cancelSpy,
      sendQueuedNowSpy,
      takeQueuedSpy,
      unqueueSpy,
      linkCallSpy,
      acquireSpy,
    },
  };
}

async function flushAsync() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("Slice 2B-2: New Session, Streaming Timeline, Approvals/Questions & Codex-Grade Composer", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    composerDrafts.getState().resetCache();
    sessionUiStore.setState({ byKey: {} });
    diffReviewStore.setState({ bySession: {} });
    routerStore.getState().navigate({ kind: "home" }, { replace: true });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    engine.state.setState({ connection: undefined, computers: [], localComputer: undefined });
  });

  it("enforces `@layer components`, zero `!important`, `field-sizing: content`, `content-visibility: auto`, and scroll-state container queries in session.css", () => {
    const css = readStyles("session");
    expect(css).toContain("@layer components");
    expect(css).not.toContain("!important");
    expect(css).not.toContain("overflow: hidden");
    expect(css).not.toContain("border-inline-start: 3px solid var(--ls-waiting)");
    expect(css).not.toContain(".ls-approval-subtitle");
    expect(css).not.toContain("light-dark(");
    expect(css).not.toContain("--ls-rim-light");
    expect(css).not.toContain("--ls-rim-island");
    expect(css).toContain('.ls-jump-bottom-btn[data-visible="false"]');
    expect(css).toContain("field-sizing: content");
    expect(css).toContain("content-visibility: auto");
    expect(css).toContain("contain-intrinsic-size: auto 72px");
    expect(css).toContain("container-type: scroll-state");
    expect(css).toContain("scroll-state(scrollable: bottom)");
  });

  it("renders cleanly on cold boot when `connection` is undefined without `useSyncExternalStore` infinite-loop warnings", async () => {
    engine.state.setState({
      computers: [],
      localComputer: undefined,
      connection: undefined,
      ready: false,
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <NewSessionWorkspace computerKey={DESKTOP_LOCAL} />
          <SessionHeaderActions computerKey={DESKTOP_LOCAL} sessionId="codex:cold-1" />
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId="codex:cold-1" />
        </DialogProvider>,
      );
    });
    await flushAsync();

    expect(container.querySelector(".ls-new-session")).not.toBeNull();
    expect(container.querySelector(".ls-session-workspace")).not.toBeNull();
  });

  it("does not re-render the new-session page when another agent's pending interactions change", async () => {
    const { store } = createMockConnection();
    let commits = 0;
    await act(async () => {
      root.render(
        <DialogProvider>
          <Profiler id="new-session" onRender={() => (commits += 1)}>
            <NewSessionWorkspace computerKey={DESKTOP_LOCAL} initialCwd="/Users/dev/linkshell" />
          </Profiler>
        </DialogProvider>,
      );
    });
    await flushAsync();
    const settled = commits;
    // The page starts on Codex; a question from a Claude session is not its business.
    await act(async () => {
      store.setState({
        interactions: {
          claude: [{ requestId: "r-1" } as ClientState["interactions"][string][number]],
        },
      } as Partial<ClientState>);
    });
    expect(commits).toBe(settled);
  });

  it("satisfies the Windows/Desktop E2E New Session contract: model picker preview RPC, identical model labels, native contextmenu preserved, and empty-prompt session start with zero prompt RPCs", async () => {
    const { spies } = createMockConnection();

    await act(async () => {
      root.render(
        <DialogProvider>
          <NewSessionWorkspace
            computerKey={DESKTOP_LOCAL}
            initialCwd="/Users/dev/linkshell"
          />
        </DialogProvider>,
      );
    });
    await flushAsync();

    // 1. Queries `agents.models` on mount
    expect(spies.agentModelsSpy).toHaveBeenCalledWith(
      "codex",
      "/Users/dev/linkshell",
      undefined,
    );

    // 2. Model picker button `button[aria-label="选择模型"]` opens `.new-session-menu[data-state="open"]`
    const modelBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="选择模型"]',
    );
    expect(modelBtn).not.toBeNull();

    await act(async () => {
      modelBtn!.click();
    });

    const menuItems = [
      ...document.querySelectorAll<HTMLElement>(
        '.new-session-menu[data-state="open"] [role="menuitemradio"]',
      ),
    ];
    expect(menuItems).toHaveLength(2);
    const optionLabels = menuItems.map(
      (el) => el.querySelector(".new-session-option > span")?.textContent,
    );
    expect(optionLabels).toEqual(["GPT-5.3 Codex", "GPT-5.4 Pro"]);

    // 3. Selecting GPT-5.4-Pro triggers `agents.models` preview with `model: "gpt-5.4-pro"`
    await act(async () => {
      menuItems[1]!.click();
    });
    await flushAsync();

    expect(spies.agentModelsSpy).toHaveBeenLastCalledWith(
      "codex",
      "/Users/dev/linkshell",
      "gpt-5.4-pro",
    );

    // 4. Textarea `textarea[aria-label="任务描述"]` is empty and preserves native contextmenu
    const promptTextarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="任务描述"]',
    );
    expect(promptTextarea).not.toBeNull();
    expect(promptTextarea!.value).toBe("");

    const ctxEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    promptTextarea!.dispatchEvent(ctxEvent);
    expect(ctxEvent.defaultPrevented).toBe(false);

    // 5. `button[aria-label="开始会话"]` is enabled with empty prompt and omits `prompt` (zero send RPCs!)
    const startBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="开始会话"]',
    );
    expect(startBtn).not.toBeNull();
    expect(startBtn!.disabled).toBe(false);

    await act(async () => {
      startBtn!.click();
    });
    await flushAsync();

    expect(spies.createSessionSpy).toHaveBeenCalledTimes(1);
    const createCallArg = spies.createSessionSpy.mock.calls[0]![0];
    expect(createCallArg.agent).toBe("codex");
    expect(createCallArg.cwd).toBe("/Users/dev/linkshell");
    expect(createCallArg.model).toBe("gpt-5.4-pro");
    expect("prompt" in createCallArg).toBe(false);
    expect(spies.sendSpy).not.toHaveBeenCalled();

    // Navigates routerStore to the newly created session
    expect(routerStore.getState().activeRoute).toEqual({
      kind: "session",
      computerKey: DESKTOP_LOCAL,
      sessionId: "codex:thread-101",
    });
  });

  it("satisfies Session Composer model chip E2E selector, CJK IME guard, draft preservation on send failure, and busy queue/steer controls", async () => {
    const sessionId = "codex:thread-202";
    const sessionSummary: SessionSummary = {
      id: sessionId,
      agent: "codex",
      nativeId: "thread-202",
      cwd: "/Users/dev/linkshell",
      state: "running",
      pendingPermissions: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      lastSeq: 5,
      archived: false,
      queue: [
        {
          clientMessageId: "q-1",
          text: "Run typecheck afterwards",
          images: 0,
        },
      ],
    };

    const view: SessionView = {
      ...emptyView(sessionId),
      state: "running",
      turnActive: true,
      turnStartedAt: Date.now() - 5000,
      usage: {
        usedTokens: 42_000,
        contextWindow: 200_000,
      },
      config: [
        {
          id: "model",
          name: "Model",
          category: "model",
          current: "gpt-5.4-pro",
          values: [
            { value: "gpt-5.3-codex", name: "GPT-5.3-Codex" },
            { value: "gpt-5.4-pro", name: "GPT-5.4-Pro" },
          ],
        },
      ],
    };

    const { spies, store } = createMockConnection({
      state: {
        sessions: { [sessionId]: sessionSummary },
        views: { [sessionId]: view },
        ready: { [sessionId]: true },
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    expect(spies.acquireSpy).toHaveBeenCalledWith(sessionId);

    // 1. Composer model chip E2E selector `button.composer-chip[data-category="model"]`
    const chipBtn = container.querySelector<HTMLButtonElement>(
      'button.composer-chip[data-category="model"]',
    );
    expect(chipBtn).not.toBeNull();

    await act(async () => {
      chipBtn!.click();
    });

    const chipRows = [
      ...document.querySelectorAll<HTMLElement>(
        '.composer-chip-menu[data-state="open"] [role="menuitemradio"]',
      ),
    ];
    expect(chipRows).toHaveLength(2);
    expect(
      chipRows.map((r) => r.querySelector(".composer-chip-option > span")?.textContent),
    ).toEqual(["GPT-5.3 Codex", "GPT-5.4 Pro"]);
    expect(chipRows[1]!.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      chipRows[0]!.click();
    });
    await flushAsync();

    expect(spies.setConfigSpy).toHaveBeenCalledWith(sessionId, "model", "gpt-5.3-codex");
    expect(spies.sendSpy).not.toHaveBeenCalled();

    // 2. CJK IME composition guard: Enter while composing MUST NOT submit
    const draftKey = draftKeyFor(DESKTOP_LOCAL, sessionId);
    act(() => {
      composerDrafts.getState().update(draftKey, "修复登录状态");
    });
    await flushAsync();

    const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;
    expect(textarea.value).toBe("修复登录状态");

    await act(async () => {
      const imeEnter = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      textarea.dispatchEvent(imeEnter);
    });
    expect(spies.sendSpy).not.toHaveBeenCalled();

    // 3. Draft preservation when Host delivery returns `"failed"`
    spies.sendSpy.mockResolvedValueOnce("failed");
    await act(async () => {
      const realEnter = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      textarea.dispatchEvent(realEnter);
    });
    await flushAsync();

    expect(spies.sendSpy).toHaveBeenCalledTimes(1);
    // Draft MUST still be preserved!
    expect(composerDrafts.getState().read(draftKey)).toBe("修复登录状态");
    // Preserve the failed turn; when delivery supplied no timeline row, use the composer fallback.
    const failedId = spies.sendSpy.mock.calls[0]![2]?.clientMessageId;
    expect(failedId).toEqual(expect.any(String));
    expect(store.getState().discard).not.toHaveBeenCalledWith(failedId);
    expect(container.querySelector(".ls-composer-send-error")?.textContent).toMatch(/输入和附件已保留|text and attachments are kept/);

    // 4. Busy steer button (`now: true`) clears draft when delivery succeeds
    spies.sendSpy.mockResolvedValueOnce("steered");
    const steerBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "插话" || b.textContent?.trim() === "Steer",
    );
    expect(steerBtn).toBeDefined();

    await act(async () => {
      steerBtn!.click();
    });
    await flushAsync();

    expect(spies.sendSpy).toHaveBeenLastCalledWith(
      sessionId,
      [{ type: "text", text: "修复登录状态" }],
      { now: true, steer: true, clientMessageId: expect.any(String) },
    );
    expect(composerDrafts.getState().read(draftKey)).toBe("");

    // 5. Queued follow-up bar renders `Run typecheck afterwards` with `立即发送`
    expect(container.textContent).toContain("Run typecheck afterwards");
  });

  it("enforces ApprovalCard button order (`拒绝 -> 允许 -> 始终允许 -> 停止`), Question validation, neutral tool failure ink vs ErrorCard, `hidden=until-found`, and Diff review batch submission", async () => {
    const sessionId = "claude:session-303";
    const sessionSummary: SessionSummary = {
      id: sessionId,
      agent: "claude",
      nativeId: "session-303",
      cwd: "/Users/dev/linkshell",
      state: "waiting",
      pendingPermissions: 2,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      lastSeq: 12,
      archived: false,
    };

    // Intentionally scrambled permission options to verify canonical ordering (`拒绝 -> 允许 -> 总是允许 -> 拒绝并停止`)
    const bashApproval: PendingPermissionSummary = {
      requestId: "perm-bash-1",
      title: "Run rm -rf dist",
      detail: "rm -rf dist && pnpm build",
      options: [
        { optionId: "always", name: "Always Allow", kind: "allow_always" },
        { optionId: "cancel", name: "Stop", kind: "reject_always" },
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    };

    const questionRequest: PendingPermissionSummary = {
      requestId: "perm-q-2",
      title: "Please answer the following questions.",
      options: [{ optionId: "skip", name: "Skip", kind: "reject_once" }],
      questions: [
        {
          id: "auth_mode",
          header: "Auth",
          text: "Which auth flow should we wire?",
          kind: "choice",
          required: true,
          options: [
            { value: "oauth", label: "OAuth 2.0 PKCE (Recommended)", description: "Standard flow" },
            { value: "pat", label: "Personal Access Token" },
          ],
        },
      ],
    };

    const view: SessionView = {
      ...emptyView(sessionId),
      state: "waiting",
      items: [
        {
          kind: "agent",
          id: "msg-1",
          text: "Inspect [App.tsx](src/App.tsx#L14) and run:\n```ts\nconst x = 42;\n```",
          streaming: false,
          ts: 1_700_000_000_100,
        },
        {
          kind: "tool",
          id: "tool-fail-1",
          title: "Run tests",
          name: "Bash",
          toolKind: "execute",
          status: "failed",
          rawInput: { command: "pnpm test" },
          rawOutput: { exitCode: 1 },
          content: [],
          output: "1 failing spec",
          ts: 1_700_000_000_200,
        },
        {
          kind: "tool",
          id: "tool-diff-1",
          title: "Edit src/App.tsx",
          name: "Edit",
          toolKind: "edit",
          status: "completed",
          content: [
            {
              type: "diff",
              path: "src/App.tsx",
              oldText: "const oldVal = 1;\n",
              newText: "const oldVal = 1;\nconst addedVal = 2;\n",
            },
          ],
          output: "",
          ts: 1_700_000_000_300,
        },
        {
          kind: "error",
          id: "err-1",
          code: "rate_limit",
          message: "429 Too Many Requests",
          ts: 1_700_000_000_400,
        },
      ],
      permissions: [bashApproval, questionRequest],
    };

    const { spies } = createMockConnection({
      state: {
        sessions: { [sessionId]: sessionSummary },
        views: { [sessionId]: view },
        ready: { [sessionId]: true },
      },
    });

    const inspectorEvents: unknown[] = [];
    const onOpenFile = (e: Event) => inspectorEvents.push((e as CustomEvent).detail);
    window.addEventListener(INSPECTOR_OPEN_FILE_EVENT, onOpenFile);

    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <SessionHeaderActions computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
            <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
          </DialogProvider>,
        );
      });
      await flushAsync();

      // 1. ApprovalCard button order is strictly `拒绝 -> 允许 -> 总是允许 -> 拒绝并停止`, with zero redundant subtitle
      const approvalCards = container.querySelectorAll<HTMLElement>(".ls-approval-card");
      expect(approvalCards).toHaveLength(2);
      expect(container.querySelector(".ls-approval-subtitle")).toBeNull();
      const firstCardButtons = [
        ...approvalCards[0]!.querySelectorAll<HTMLButtonElement>(
          ".ls-approval-actions button",
        ),
      ];
      // The order is the invariant; the words follow the app's language (English in this run).
      expect(firstCardButtons.map((b) => b.textContent?.trim())).toEqual([
        "Decline",
        "Allow",
        "Always Allow",
        "Decline & Stop",
      ]);
      // Claude Code visual 1..N order: Allow (1) -> Always Allow (2) -> Decline (3) -> Decline & Stop (4)
      expect(firstCardButtons.map((b) => b.getAttribute("data-choice-num"))).toEqual([
        "3",
        "1",
        "2",
        "4",
      ]);

      await act(async () => {
        firstCardButtons[1]!.click(); // Click `允许`
      });
      expect(spies.respondSpy).toHaveBeenCalledWith(sessionId, "perm-bash-1", "allow");

      // 2. Codex/Claude-Code QuestionCard: numbered 1..N keycaps, sr-only native radios, neutral `推荐` pill, and keyboard `1`–`9` quick-select
      const secondCard = approvalCards[1]!;
      expect(secondCard.textContent).toContain("OAuth 2.0 PKCE");
      expect(secondCard.textContent).not.toContain("(Recommended)");
      expect(secondCard.querySelector(".ls-question-recommended-pill")).not.toBeNull();

      const keycaps = [
        ...secondCard.querySelectorAll<HTMLElement>(".ls-question-keycap"),
      ];
      expect(keycaps.map((el) => el.textContent?.trim())).toEqual(["1", "2"]);

      // Keyboard `2` quick-selects the 2nd option when focused inside the question card
      await act(async () => {
        secondCard.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "2",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      const optionRows = secondCard.querySelectorAll<HTMLElement>(".ls-question-option");
      expect(optionRows[1]?.getAttribute("data-checked")).toBe("true");

      // Clicking radio `0` (or its `<label>`) selects `oauth`
      const radios = secondCard.querySelectorAll<HTMLInputElement>('input[type="radio"]');
      expect(radios.length).toBeGreaterThanOrEqual(2);
      expect(radios[0]?.classList.contains("ls-sr-only")).toBe(true);
      await act(async () => {
        radios[0]!.click();
      });
      expect(optionRows[0]?.getAttribute("data-checked")).toBe("true");

      const submitBtn = [
        ...secondCard.querySelectorAll<HTMLButtonElement>(".ls-approval-actions button"),
      ].at(-1)!;
      expect(submitBtn.disabled).toBe(false);
      await act(async () => {
        submitBtn.click();
      });
      expect(spies.answerSpy).toHaveBeenCalledWith(sessionId, "perm-q-2", [
        { id: "auth_mode", values: ["oauth"], other: undefined },
      ]);

      // 3. Folded step summary uses neutral ink (`（1 次工具未成功）` in Chinese; these tests run in English), `data-agent-failed` absent, while ErrorCard has `.ls-error-card`
      const failureNote = container.querySelector(".ls-step-failure-note");
      expect(failureNote?.textContent).toBe(" (1 tool call didn't succeed)");
      expect(failureNote?.getAttribute("data-agent-failed")).toBeNull();
      expect(container.querySelectorAll(".ls-error-card")).toHaveLength(1);

      // Expand folded step run to inspect individual `ToolCallRow` (`hidden="until-found"`) and `DiffBlock`
      const stepBtn = container.querySelector<HTMLButtonElement>(".ls-step-summary-btn");
      expect(stepBtn).not.toBeNull();
      await act(async () => {
        stepBtn!.click();
      });

      const hiddenUntilFound = container.querySelector('[hidden="until-found"]');
      expect(hiddenUntilFound).not.toBeNull();

      // Dispatching `beforematch` expands the collapsed tool output
      await act(async () => {
        hiddenUntilFound!.dispatchEvent(new Event("beforematch", { bubbles: true }));
      });
      expect(hiddenUntilFound!.getAttribute("hidden")).toBeNull();

      // 4. Markdown code fence `<pre tabIndex={0}>` and file link -> Inspector `files` tab
      const codePre = container.querySelector<HTMLPreElement>(".ls-code-pre");
      expect(codePre).not.toBeNull();
      expect(codePre!.tabIndex).toBe(0);

      const fileLink = container.querySelector<HTMLAnchorElement>(".ls-markdown a");
      expect(fileLink).not.toBeNull();
      await act(async () => {
        fileLink!.click();
      });
      expect(routerStore.getState().inspectorTab).toBe("files");
      expect(inspectorEvents).toEqual([
        {
          computerKey: DESKTOP_LOCAL,
          sessionId,
          path: "/Users/dev/linkshell/src/App.tsx",
          line: 14,
        },
      ]);

      // 5. DiffStat shows `+1` and omits `-0`; SessionComposer omits duplicate diff status pill & branch pill; line review comment batches into SessionComposer
      const diffStat = container.querySelector(".ls-diff-stat");
      expect(diffStat?.textContent).toBe("+1");
      expect(container.querySelector(".ls-status-pill--diff")).toBeNull();
      expect(container.querySelector(".ls-composer-branch-pill")).toBeNull();

      const sessionKey = sessionKeyOf(DESKTOP_LOCAL, sessionId);
      act(() => {
        diffReviewStore.getState().addComment({
          sessionKey,
          path: "src/App.tsx",
          side: "new",
          startLine: 2,
          endLine: 2,
          excerpt: "const addedVal = 2;",
          comment: "Rename to `nextCount` for clarity",
        });
      });
      await flushAsync();

      const reviewBar = container.querySelector(".ls-composer-review-bar");
      expect(reviewBar).not.toBeNull();
      const sendReviewBtn = reviewBar!.querySelectorAll("button")[1]!;
      await act(async () => {
        sendReviewBtn.click();
      });
      await flushAsync();

      expect(spies.sendSpy).toHaveBeenCalledTimes(1);
      expect(spies.sendSpy.mock.calls[0]![1][0]).toMatchObject({
        type: "text",
        text: expect.stringContaining("Rename to `nextCount` for clarity"),
      });

      // 6. SessionHeaderActions stays clean (no duplicate Terminal/Inspector/Find buttons)
      //    and moves `findInSession` (`会话内查找`) into the `[•••]` Session overflow Menu right above `copyTitle`
      const headerActions = container.querySelector(".ls-session-header-actions")!;
      expect(headerActions).not.toBeNull();
      expect(
        headerActions.querySelector(
          'button[aria-label="会话内查找"], button[aria-label="Find in session"], button[aria-label="切换底部终端"], button[aria-label="切换右侧检查器"]',
        ),
      ).toBeNull();

      const overflowTrigger = headerActions.querySelector<HTMLButtonElement>(
        'button[aria-label="更多会话操作"], button[aria-label="Session actions"]',
      );
      expect(overflowTrigger).not.toBeNull();
      await act(async () => {
        overflowTrigger!.click();
      });

      const openMenuItems = [
        ...headerActions.querySelectorAll<HTMLButtonElement>(
          '.ls-menu-popover[data-state="open"] [role="menuitem"]',
        ),
      ];
      const findMenuIdx = openMenuItems.findIndex(
        (item) =>
          item.textContent?.includes("会话内查找") ||
          item.textContent?.includes("Find in session"),
      );
      expect(findMenuIdx).toBeGreaterThanOrEqual(0);
      expect(openMenuItems[findMenuIdx + 1]?.textContent).toMatch(/复制|Copy/i);

      await act(async () => {
        openMenuItems[findMenuIdx]!.click();
      });
      expect(container.querySelector(".ls-session-find-bar")).not.toBeNull();
    } finally {
      window.removeEventListener(INSPECTOR_OPEN_FILE_EVENT, onOpenFile);
    }
  });

  it("prevents useSessionConnection computer-switch ping-pong, opens subagent tabs in Right Side Panel, toggles inline ErrorTurnCard details, and declutters SessionHeaderActions topbar", async () => {
    resetInspectorTabsForTests();
    routerStore.setState({ inspectorOpen: false, inspectorTab: "new-tab" });

    const localRig = createMockConnection();
    const remoteComputer: Computer = {
      key: "wss://gateway.itool.tech#pack-host",
      gateway: "wss://gateway.itool.tech",
      machine: {
        id: "machine-remote-pack",
        name: "打包机",
        platform: "darwin",
        online: true,
        via: "paired",
      },
    };
    const remoteRig = createMockConnection();
    const remoteConn: Connection = {
      ...remoteRig.connection,
      computer: remoteComputer,
    };

    const selectSpy = vi.spyOn(engine, "select").mockImplementation((comp) => {
      engine.state.setState({
        connection: comp.key === remoteComputer.key ? remoteConn : localRig.connection,
      });
      return comp.key === remoteComputer.key ? remoteConn : localRig.connection;
    });

    engine.state.setState({
      computers: [localRig.connection.computer, remoteComputer],
      localComputer: localRig.connection.computer,
      connection: remoteConn,
    });

    // 1. Mount NewSessionWorkspace bound to `打包机`, then click `本机` (`engine.select(local)`):
    //    `useSessionConnection` MUST NOT snap `engine.state.connection` back to `打包机`!
    await act(async () => {
      root.render(
        <DialogProvider>
          <NewSessionWorkspace computerKey={remoteComputer.key} />
        </DialogProvider>,
      );
    });
    await flushAsync();
    selectSpy.mockClear();

    await act(async () => {
      engine.select(localRig.connection.computer);
    });
    await flushAsync();

    expect(engine.state.getState().connection?.computer.key).toBe(DESKTOP_LOCAL);
    expect(
      selectSpy.mock.calls.some((call) => call[0]?.key === remoteComputer.key),
    ).toBe(false);

    // 2. Render SessionWorkspace + SessionHeaderActions with a spawned subagent & ErrorTurnCard
    const session: SessionSummary = {
      id: "codex:s-wave2",
      agent: "codex",
      nativeId: "native-wave2",
      cwd: "/Users/dev/linkshell",
      title: "Wave 2 Session",
      state: "idle",
      driver: "remote",
      pendingPermissions: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_010_000,
      lastSeq: 10,
      archived: false,
    };
    const view: SessionView = {
      ...emptyView(session.id),
      ready: true,
      items: [
        {
          id: "sub-call-42",
          kind: "tool",
          title: "Spawn verifier",
          status: "in_progress",
          content: [],
          detail: {
            type: "subagent",
            action: "spawn",
            name: "verifier-worker",
            agentType: "codex",
            task: "Verify Windows & macOS parity",
            state: "running",
          },
          sub: {
            ...emptyView("sub-42"),
            items: [],
          },
        },
        {
          id: "err-1",
          kind: "error",
          code: "turn_failed",
          message: "Rate limit exceeded on upstream provider\nRetry after 12s",
        },
      ],
    };

    const sessionRig = createMockConnection({
      state: {
        sessions: { [session.id]: session },
        views: { [session.id]: view },
        ready: { [session.id]: true },
      },
    });
    engine.state.setState({
      computers: [sessionRig.connection.computer],
      localComputer: sessionRig.connection.computer,
      connection: sessionRig.connection,
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <div>
            <SessionHeaderActions
              computerKey={DESKTOP_LOCAL}
              sessionId={session.id}
            />
            <SessionWorkspace
              computerKey={DESKTOP_LOCAL}
              sessionId={session.id}
            />
          </div>
        </DialogProvider>,
      );
    });
    await flushAsync();

    // 3. SessionHeaderActions omits `.ls-session-branch-chip` and standalone `在编辑器中打开` in topbar,
    //    moving editor launchers & `复制分支名` cleanly into `[⋯ 更多]` menu!
    const headerActions = container.querySelector(".ls-session-header-actions")!;
    expect(headerActions.querySelector(".ls-session-branch-chip")).toBeNull();
    expect(headerActions.textContent).not.toContain("在编辑器中打开");
    expect(headerActions.textContent).not.toContain("交还桌面终端");

    const moreBtn = headerActions.querySelector<HTMLButtonElement>(
      'button[aria-label="更多会话操作"], button[aria-label="Session actions"]',
    )!;
    await act(async () => {
      moreBtn.click();
    });
    const menuText =
      headerActions.querySelector('.ls-menu-popover[data-state="open"]')
        ?.textContent ?? "";
    expect(menuText).toContain("Cursor");
    expect(menuText).toMatch(/复制分支名|Copy branch name/i);

    // 4. ErrorTurnCard uses quiet `.ls-error-card__toggle` (`查看详情` / `收起详情`)
    const errCard = container.querySelector(".ls-error-card")!;
    expect(errCard.querySelector(".ls-collapsible-log")).toBeNull();
    const toggleErrBtn = errCard.querySelector<HTMLButtonElement>(
      ".ls-error-card__toggle",
    )!;
    expect(toggleErrBtn).not.toBeNull();
    expect(errCard.querySelector("pre.ls-tool-pre")).toBeNull();
    await act(async () => {
      toggleErrBtn.click();
    });
    expect(errCard.querySelector("pre.ls-tool-pre")?.textContent).toContain(
      "Retry after 12s",
    );

    // 5. Clicking SubagentSpawnCard opens `subagent:sub-call-42` tab in Right Side Panel (`data-tab-open="true"`)
    const subCardHead = container.querySelector<HTMLElement>(
      ".ls-subagent-card__head",
    )!;
    expect(subCardHead).not.toBeNull();
    await act(async () => {
      subCardHead.click();
    });
    expect(routerStore.getState().inspectorOpen).toBe(true);
    const scopeKey = `${DESKTOP_LOCAL}::${session.id}`;
    expect(inspectorTabsStore.getState().byScope[scopeKey]?.activeId).toBe(
      "subagent:sub-call-42",
    );
    expect(
      container
        .querySelector(".ls-subagent-card")
        ?.getAttribute("data-tab-open"),
    ).toBe("true");

    // 6. Clicking `[• 1 个子智能体]` pill in SessionComposer also opens/focuses `subagent:sub-call-42`!
    await act(async () => {
      routerStore.getState().toggleInspector(false);
    });
    const subPill = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".ls-status-pill"),
    ).find((b) => /子智能体|subagent/i.test(b.textContent ?? ""))!;
    expect(subPill).not.toBeNull();
    await act(async () => {
      subPill.click();
    });
    expect(routerStore.getState().inspectorOpen).toBe(true);
    expect(inspectorTabsStore.getState().byScope[scopeKey]?.activeId).toBe(
      "subagent:sub-call-42",
    );

    selectSpy.mockRestore();
    resetInspectorTabsForTests();
  });

  it("omits redundant plan task pill above SessionComposer, renders single-line .ls-composer-popup-cmd for slash commands, and opens dedicated file tabs on file:///vscode:///bare Markdown citations (#86, #91, #93)", async () => {
    resetInspectorTabsForTests();
    routerStore.setState({ inspectorOpen: false, inspectorTab: "new-tab" });

    const sessionId = "claude:session-citations";
    const sessionSummary: SessionSummary = {
      id: sessionId,
      agent: "claude",
      nativeId: "session-citations",
      cwd: "/Users/dev/bidai-expo",
      state: "idle",
      pendingPermissions: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_010_000,
      lastSeq: 8,
      archived: false,
    };

    const view: SessionView = {
      ...emptyView(sessionId),
      ready: true,
      commands: [
        {
          name: "figma:figma-code-connect",
          hint: "<component>",
          description: "Connect Figma components to production source files",
        },
      ],
      items: [
        {
          kind: "plan",
          id: "plan-1",
          entries: [
            { content: "Inspect SDK error handler", status: "pending" },
            { content: "Patch host services", status: "pending" },
            { content: "Run test suite", status: "pending" },
          ],
          ts: 1_700_000_000_100,
        },
        {
          kind: "agent",
          id: "msg-cite-1",
          text: [
            "Updated [error-message.ts](file:///Users/dev/bidai-expo/packages/sdk/error-message.ts#L42C5),",
            "[host-services.ts](vscode://file/Users/dev/bidai-expo/src/host-services.ts:189:12),",
            "and bare [error-message.ts](error-message.ts).",
          ].join(" "),
          streaming: false,
          ts: 1_700_000_000_200,
        },
      ],
    };

    createMockConnection({
      state: {
        sessions: { [sessionId]: sessionSummary },
        views: { [sessionId]: view },
        ready: { [sessionId]: true },
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    // 1. Even with a 0/3 pending `plan` item in the timeline, `[ 0/3 任务 ]` pill is 100% gone above SessionComposer!
    expect(container.querySelector(".ls-composer-status-pills")).toBeNull();

    // 2. Typing `/fig` renders single-line `.ls-composer-popup-cmd` + `.ls-composer-popup-hint` + `.ls-composer-popup-meta`
    const draftKey = draftKeyFor(DESKTOP_LOCAL, sessionId);
    act(() => {
      composerDrafts.getState().update(draftKey, "/fig");
    });
    await flushAsync();

    const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;
    act(() => {
      textarea.focus();
      textarea.setSelectionRange(4, 4);
      textarea.dispatchEvent(new Event("select", { bubbles: true }));
    });
    await flushAsync();

    const popupCmd = container.querySelector<HTMLElement>(".ls-composer-popup-cmd");
    expect(popupCmd).not.toBeNull();
    expect(popupCmd?.getAttribute("title")).toBe("/figma:figma-code-connect");
    expect(popupCmd?.textContent).toContain("/figma:figma-code-connect");
    expect(container.querySelector(".ls-composer-popup-hint")?.textContent).toBe("<component>");
    expect(container.querySelector(".ls-composer-popup-meta")?.textContent).toContain(
      "Connect Figma components",
    );

    // 3. All 3 Markdown file citation formats (`file://#L42C5`, `vscode://file/...:189:12`, bare `error-message.ts`)
    //    render real clickable `<a class="ls-md-file-link">` anchors and open dedicated `kind: "file"` tabs even when Inspector starts closed!
    const fileLinks = [
      ...container.querySelectorAll<HTMLAnchorElement>(".ls-markdown a.ls-md-file-link"),
    ];
    expect(fileLinks).toHaveLength(3);

    // Click #1 (`file:///Users/dev/bidai-expo/packages/sdk/error-message.ts#L42C5`) while `inspectorOpen === false`
    expect(routerStore.getState().inspectorOpen).toBe(false);
    await act(async () => {
      fileLinks[0]!.click();
    });
    const scopeKey = `${DESKTOP_LOCAL}::${sessionId}`;
    expect(routerStore.getState().inspectorOpen).toBe(true);
    expect(inspectorTabsStore.getState().byScope[scopeKey]?.activeId).toBe(
      "file:/Users/dev/bidai-expo/packages/sdk/error-message.ts",
    );
    expect(
      inspectorTabsStore
        .getState()
        .byScope[scopeKey]?.tabs.find(
          (t) => t.id === "file:/Users/dev/bidai-expo/packages/sdk/error-message.ts",
        )?.lineSpec,
    ).toBe("/Users/dev/bidai-expo/packages/sdk/error-message.ts#L42");

    // Click #2 (`vscode://file/Users/dev/bidai-expo/src/host-services.ts:189:12`) -> opens a 2nd dedicated file tab!
    await act(async () => {
      fileLinks[1]!.click();
    });
    expect(inspectorTabsStore.getState().byScope[scopeKey]?.activeId).toBe(
      "file:/Users/dev/bidai-expo/src/host-services.ts",
    );
    expect(
      inspectorTabsStore
        .getState()
        .byScope[scopeKey]?.tabs.find(
          (t) => t.id === "file:/Users/dev/bidai-expo/src/host-services.ts",
        )?.lineSpec,
    ).toBe("/Users/dev/bidai-expo/src/host-services.ts#L189");

    // Click #3 (`[error-message.ts](error-message.ts)`) -> resolves relative to `cwd`
    await act(async () => {
      fileLinks[2]!.click();
    });
    expect(inspectorTabsStore.getState().byScope[scopeKey]?.activeId).toBe(
      "file:/Users/dev/bidai-expo/error-message.ts",
    );

    resetInspectorTabsForTests();
  });

  function runningSession(id: string, overrides?: Partial<SessionSummary>): SessionSummary {
    return {
      id,
      agent: "codex",
      nativeId: id.split(":")[1] ?? id,
      cwd: "/Users/dev/linkshell",
      state: "running",
      pendingPermissions: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      lastSeq: 3,
      archived: false,
      ...overrides,
    };
  }

  it("shows async questions once: on the session for newer hosts, on the agent's message only for older ones", async () => {
    const sessionId = "codex:async-1";
    const question = { id: "q-1", title: "Which database?", options: ["Postgres", "SQLite"] };
    const view: SessionView = {
      ...emptyView(sessionId),
      items: [
        { kind: "agent", id: "msg-q", text: "Working on it", questions: [question], streaming: false, ts: 1 },
      ],
    };
    const { store } = createMockConnection({
      state: {
        sessions: { [sessionId]: runningSession(sessionId, { asyncQuestions: [question] }) },
        views: { [sessionId]: view },
        ready: { [sessionId]: true },
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelectorAll(".ls-async-question-card")).toHaveLength(1);

    // An older host (no `asyncQuestions` on the summary): the message carries it, still once.
    await act(async () => {
      store.setState({ sessions: { [sessionId]: runningSession(sessionId) } });
    });
    await flushAsync();
    expect(container.querySelectorAll(".ls-async-question-card")).toHaveLength(1);
  });

  it("shows a loading state until the history snapshot is ready, then the empty state", async () => {
    const sessionId = "codex:loading-1";
    const { store } = createMockConnection({
      state: {
        sessions: { [sessionId]: runningSession(sessionId, { state: "idle" }) },
        views: { [sessionId]: emptyView(sessionId) },
      },
    });
    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();
    const empty = () => container.querySelector(".ls-timeline-empty")?.textContent ?? "";
    expect(empty()).toMatch(/正在加载会话记录|Loading conversation/);

    await act(async () => {
      store.setState({ ready: { [sessionId]: true }, promptProgress: { [sessionId]: { clientMessageId: "c", phase: "starting", afterSeq: 0 } } });
    });
    await flushAsync();
    expect(empty()).toMatch(/会话已就绪|Session ready/);
    expect(container.querySelector(".ls-live-label")?.textContent).toMatch(/正在启动智能体|Starting the agent/);
  });

  it("keeps the textarea usable offline, gates only sending with a message, and stops the turn on Esc (never while composing)", async () => {
    const sessionId = "codex:offline-1";
    const { spies, store } = createMockConnection({
      state: {
        status: "offline",
        sessions: { [sessionId]: runningSession(sessionId) },
        views: { [sessionId]: { ...emptyView(sessionId), turnActive: true, state: "running" } },
        ready: { [sessionId]: true },
      },
    });
    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;
    expect(textarea.disabled).toBe(false);
    act(() => {
      composerDrafts.getState().update(draftKeyFor(DESKTOP_LOCAL, sessionId), "继续");
    });
    await flushAsync();
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flushAsync();
    expect(spies.sendSpy).not.toHaveBeenCalled();
    expect(container.querySelector(".ls-composer-send-error")?.textContent).toMatch(/会话连接正在恢复|Reconnecting/);
    expect(composerDrafts.getState().read(draftKeyFor(DESKTOP_LOCAL, sessionId))).toBe("继续");

    await act(async () => {
      store.setState({ status: "online" });
    });
    await flushAsync();
    expect(container.querySelector(".ls-composer-send-error")).toBeNull();
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true }),
      );
    });
    expect(spies.cancelSpy).not.toHaveBeenCalled();
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(spies.cancelSpy).toHaveBeenCalledWith(sessionId);
  });

  it("uploads files the agent can't take inline into the session directory as resource links, once per file, with a long timeout", async () => {
    const sessionId = "codex:attach-1";
    const { spies } = createMockConnection({
      state: {
        sessions: { [sessionId]: runningSession(sessionId, { state: "idle" }) },
        views: { [sessionId]: emptyView(sessionId) },
        ready: { [sessionId]: true },
      },
      rpcCall: async (method, params) => {
        if (method === "fs.upload") {
          const { dir, name } = params as { dir: string; name: string };
          return { path: `${dir}/${name}`, size: 5 };
        }
        return { ok: true };
      },
    });
    spies.sendSpy.mockResolvedValueOnce("failed").mockResolvedValueOnce("started");

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const input = container.querySelector<HTMLInputElement>('.ls-composer-box input[type="file"]')!;
    const file = new File(["notes"], "notes.txt", { type: "text/plain" });
    // jsdom's File has no arrayBuffer(); Chromium's does.
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => new TextEncoder().encode("notes").buffer,
    });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flushAsync();
    expect(container.querySelector(".ls-attachment-pill")?.textContent).toContain("notes.txt");

    const sendButton = () =>
      [...container.querySelectorAll<HTMLButtonElement>(".ls-composer-send-btn")].at(-1)!;
    await act(async () => {
      sendButton().click();
    });
    await flushAsync();
    // The failed send keeps the attachment; sending again must not upload the same file twice.
    expect(container.querySelector(".ls-attachment-pill")).not.toBeNull();
    await act(async () => {
      sendButton().click();
    });
    await flushAsync();

    const uploads = spies.linkCallSpy.mock.calls.filter(([method]) => method === "fs.upload");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]![1]).toMatchObject({ dir: "/Users/dev/linkshell", name: "notes.txt" });
    expect((uploads[0] as unknown[])[2]).toBe(180_000);
    expect(spies.sendSpy).toHaveBeenCalledTimes(2);
    const firstClientMessageId = (spies.sendSpy.mock.calls[0]?.[2] as { clientMessageId?: string } | undefined)?.clientMessageId;
    const secondClientMessageId = (spies.sendSpy.mock.calls[1]?.[2] as { clientMessageId?: string } | undefined)?.clientMessageId;
    expect(firstClientMessageId).toEqual(expect.any(String));
    expect(secondClientMessageId).toBe(firstClientMessageId);
    expect(spies.sendSpy).toHaveBeenLastCalledWith(
      sessionId,
      [{ type: "resource_link", uri: "/Users/dev/linkshell/notes.txt", name: "notes.txt", mimeType: "text/plain" }],
      { now: false, clientMessageId: firstClientMessageId },
    );
    expect(container.querySelector(".ls-attachment-pill")).toBeNull();
  });

  it("follows the newest message again when the person sends after reading back", async () => {
    const sessionId = "codex:follow-1";
    const view: SessionView = {
      ...emptyView(sessionId),
      items: [{ kind: "agent", id: "msg-1", text: "Earlier answer", streaming: false, ts: 1 }],
    };
    const { spies } = createMockConnection({
      state: {
        sessions: { [sessionId]: runningSession(sessionId, { state: "idle" }) },
        views: { [sessionId]: view },
        ready: { [sessionId]: true },
      },
    });
    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const scroller = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    let top = 0;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 2000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 500 });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        top = Math.min(value, 1500);
      },
    });

    // The person scrolls up: the jump pill appears and new content no longer pulls the view down.
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -200, bubbles: true }));
      top = 300;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(container.querySelector(".ls-jump-bottom-btn")?.getAttribute("data-visible")).toBe("true");

    act(() => {
      composerDrafts.getState().update(draftKeyFor(DESKTOP_LOCAL, sessionId), "下一步");
    });
    await flushAsync();
    const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flushAsync();

    expect(spies.sendSpy).toHaveBeenCalledTimes(1);
    expect(top).toBe(1500);
    expect(container.querySelector(".ls-jump-bottom-btn")?.getAttribute("data-visible")).toBe("false");
  });

  it("keeps only the newest wrap-up's replies active, sends once, and shows app actions as chips", async () => {
    const sessionId = "claude:wrap-1";
    const wrapItem = (id: string) => ({
      kind: "tool" as const,
      id,
      title: "wrap_up",
      name: "mcp__ccd_session__wrap_up",
      status: "completed" as const,
      detail: { type: "mcp" as const, server: "ccd_session", tool: "wrap_up" },
      rawInput: {
        recap: "Done",
        actions: [{ label: "Ship it", message: "Please ship" }, { action: "commit" }],
      },
      content: [],
      output: "",
      ts: 1,
    });
    const view: SessionView = {
      ...emptyView(sessionId),
      items: [
        wrapItem("wrap-old"),
        { kind: "user", id: "u-1", blocks: [{ type: "text", text: "thanks" }], ts: 2 },
        wrapItem("wrap-new"),
      ],
    };
    const { spies } = createMockConnection({
      state: {
        sessions: { [sessionId]: runningSession(sessionId, { agent: "claude", state: "idle" }) },
        views: { [sessionId]: view },
        ready: { [sessionId]: true },
      },
    });
    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const replyButtons = [...container.querySelectorAll<HTMLButtonElement>(".ls-wrap-up-actions button")];
    expect(replyButtons).toHaveLength(1);
    expect(container.querySelectorAll(".ls-wrap-up-chip").length).toBe(3);
    await act(async () => {
      replyButtons[0]!.click();
    });
    await flushAsync();
    expect(spies.sendSpy).toHaveBeenCalledWith(sessionId, [{ type: "text", text: "Please ship" }]);
    expect(replyButtons[0]!.disabled).toBe(true);
  });

  it("resolves Windows file:// (2-slash & 3-slash), vscode://file, backslash relative paths, and extensionless scripts in resolveFileHrefTarget", () => {
    expect(resolveFileHrefTarget("file://C:/Users/dev/a.ts#L12")).toEqual({
      path: "C:/Users/dev/a.ts",
      line: 12,
      endLine: undefined,
    });
    expect(
      resolveFileHrefTarget("file:///C:/Users/dev/a.ts#L12-L20"),
    ).toEqual({
      path: "C:/Users/dev/a.ts",
      line: 12,
      endLine: 20,
    });
    expect(resolveFileHrefTarget("file:///C:\\Users\\dev\\a.ts:15:3")).toEqual({
      path: "C:\\Users\\dev\\a.ts",
      line: 15,
      endLine: undefined,
    });
    expect(
      resolveFileHrefTarget("vscode://file/C:/Users/dev/a.ts:8:2"),
    ).toEqual({
      path: "C:/Users/dev/a.ts",
      line: 8,
      endLine: undefined,
    });
    expect(
      resolveFileHrefTarget("vscode://file/c%3A/Users/dev/a.ts:9"),
    ).toEqual({
      path: "c:/Users/dev/a.ts",
      line: 9,
      endLine: undefined,
    });
    expect(resolveFileHrefTarget(".\\src\\main.ts", "C:\\repo")).toEqual({
      path: "C:\\repo\\src\\main.ts",
      line: undefined,
      endLine: undefined,
    });
    expect(resolveFileHrefTarget("src/a.ts", "C:\\repo")).toEqual({
      path: "C:\\repo\\src\\a.ts",
      line: undefined,
      endLine: undefined,
    });
    expect(resolveFileHrefTarget("scripts\\build")).toEqual({
      path: "scripts\\build",
      line: undefined,
      endLine: undefined,
    });
    expect(
      resolveFileHrefTarget("file:///D:/DEV/xian/_artifacts/attack-effects-v82.html#weapons-001"),
    ).toEqual({
      path: "D:/DEV/xian/_artifacts/attack-effects-v82.html",
      line: undefined,
      endLine: undefined,
    });
  });

  it("loads embedded Windows GIF images in MarkdownView via fs.read and opens lightbox on click", async () => {
    desktopHostImageCache.clear();
    const gifBase64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    const rpcCall = vi.fn(async (method: string, params: unknown) => {
      if (method === "fs.read") {
        expect(params).toMatchObject({ path: "D:/DEV/xian/_artifacts/slash.gif" });
        return {
          path: "D:/DEV/xian/_artifacts/slash.gif",
          size: 42,
          modifiedAt: Date.now(),
          kind: "image" as const,
          data: gifBase64,
          mimeType: "image/gif",
          truncated: false,
        };
      }
      return {};
    });
    const { connection } = createMockConnection({ rpcCall });
    const onOpenImage = vi.fn();

    await act(async () => {
      root.render(
        <MarkdownView
          text="特效预览：\n\n![剑气动图](file:///D:/DEV/xian/_artifacts/slash.gif)"
          computerKey={connection.computer.key}
          connection={connection}
          cwd="D:\\DEV\\xian"
          onOpenImage={onOpenImage}
        />,
      );
    });
    await flushAsync();

    const img = container.querySelector<HTMLImageElement>("img.ls-md-image");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe(`data:image/gif;base64,${gifBase64}`);
    expect(img?.getAttribute("alt")).toBe("剑气动图");

    await act(async () => {
      img!.click();
    });
    expect(onOpenImage).toHaveBeenCalledWith(`data:image/gif;base64,${gifBase64}`, "剑气动图");

    // Also verifies Windows backslash paths (`\_artifacts` must not lose `\` to CommonMark escaping)
    // and raw HTML `<img ...>` tags in Markdown.
    desktopHostImageCache.clear();
    rpcCall.mockClear();
    await act(async () => {
      root.render(
        <MarkdownView
          text={[
            "反斜杠路径：![剑气反斜杠](D:\\DEV\\xian\\_artifacts\\slash.gif)",
            "",
            '<img src="file:///D:/DEV/xian/_artifacts/slash.gif" alt="HTML动图" />',
          ].join("\n")}
          computerKey={connection.computer.key}
          connection={connection}
          cwd="D:\\DEV\\xian"
          onOpenImage={onOpenImage}
        />,
      );
    });
    await flushAsync();

    const imgs = [...container.querySelectorAll<HTMLImageElement>("img.ls-md-image")];
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.getAttribute("src")).toBe(`data:image/gif;base64,${gifBase64}`);
    expect(imgs[1]?.getAttribute("src")).toBe(`data:image/gif;base64,${gifBase64}`);
  });

  it("folds a completed turn's commentary and tools into one calm TurnWorkRow, expands into a nested rail on click, and auto-expands on search match", async () => {
    const view: SessionView = {
      ...emptyView("codex:work-fold-1"),
      turnBreaks: ["final-reply"],
      turnDurations: { "final-reply": 832_000 },
      items: [
        {
          kind: "user",
          id: "u1",
          blocks: [{ type: "text", text: "对比两区分布" }],
          ts: 1_000_000,
        },
        {
          kind: "agent",
          id: "c1",
          phase: "commentary",
          text: "我会分两步看：先查高活口径，再看回流时长。",
          ts: 1_001_000,
          streaming: false,
        },
        {
          kind: "tool",
          id: "cmd1",
          title: "Run query_eu.py",
          ts: 1_002_000,
          endedTs: 1_020_000,
          toolKind: "execute",
          status: "completed",
          content: [],
          output: "needle-secret-metric=2232",
          detail: { type: "command", command: "python3 query_eu.py" },
        },
        {
          kind: "tool",
          id: "cmd2",
          title: "Run query_me.py",
          ts: 1_021_000,
          endedTs: 1_050_000,
          toolKind: "execute",
          status: "completed",
          content: [],
          output: "done",
          detail: { type: "command", command: "python3 query_me.py" },
        },
        {
          kind: "agent",
          id: "final-reply",
          phase: "final_answer",
          text: "你的假设在排位局数上部分成立，在真实分上不太成立。",
          ts: 1_832_000,
          streaming: false,
        },
      ],
    };

    const summary: SessionSummary = {
      id: "codex:work-fold-1",
      agent: "codex",
      nativeId: "native-work-fold-1",
      cwd: "/Users/dev/linkshell",
      title: "两区分布对比",
      state: "idle",
      pendingPermissions: 0,
      lastSeq: 5,
      archived: false,
      createdAt: 1_000_000,
      updatedAt: 1_832_000,
    };

    createMockConnection({
      state: {
        sessions: [summary],
        views: { [summary.id]: view },
        ready: { [summary.id]: true },
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={summary.id} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    // Collapsed by default: one quiet "用时 13 分 52 秒" ("Took 13m 52s" in this English run) trigger sits directly above the final answer.
    const workBtn = container.querySelector<HTMLButtonElement>(".ls-turn-work-btn");
    expect(workBtn).not.toBeNull();
    expect(workBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(workBtn?.textContent).toContain("Took 13m 52s");
    expect(container.textContent).toContain("你的假设在排位局数上部分成立");
    expect(container.textContent).not.toContain("我会分两步看");
    expect(container.querySelector(".ls-timeline-nested-group")).toBeNull();
    // Bottom fade lives inside .ls-timeline-stage (outside scroller padding), never floating mid-text.
    expect(container.querySelector(".ls-timeline-stage > .ls-timeline-bottom-fade")).not.toBeNull();

    // Clicking expands the turn work directly into a single-layer nested rail (no double-nested StepSummaryRow).
    await act(async () => {
      workBtn!.click();
    });
    expect(workBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".ls-timeline-nested-group")).not.toBeNull();
    expect(container.textContent).toContain("我会分两步看");
    expect(container.querySelector(".ls-timeline-nested-group .ls-step-summary-btn")).toBeNull();
    expect(container.textContent).toContain("query_eu.py");
    expect(container.textContent).toContain("query_me.py");

    // Clicking again collapses it cleanly back to the single line.
    await act(async () => {
      workBtn!.click();
    });
    expect(workBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain("我会分两步看");

    // Searching for output hidden inside both the folded work block and inner steps auto-expands both levels.
    const key = sessionKeyOf(DESKTOP_LOCAL, summary.id);
    await act(async () => {
      sessionUiStore.getState().setSearchOpen(key, true);
      sessionUiStore.getState().setSearchQuery(key, "needle-secret-metric");
    });
    await flushAsync();
    expect(container.textContent).toContain("我会分两步看");
    expect(container.textContent).toContain("query_eu.py");
    expect(container.textContent).toContain("needle-secret-metric=2232");
  });

  it("renders truthful read-only lock banner + 1-click Fork and Continue for Codex desktop lock, while preserving Take Over for Claude", async () => {
    const forkSpy = vi.fn(async () => ({
      id: "codex:forked-from-lock",
      agent: "codex",
      nativeId: "forked-from-lock",
      cwd: "/Users/dev/linkshell",
      state: "idle" as const,
      pendingPermissions: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastSeq: 0,
      archived: false,
    }));
    const takeoverSpy = vi.fn(async () => {});
    const codexLocked: SessionSummary = {
      id: "codex:locked-1",
      agent: "codex",
      nativeId: "locked-1",
      cwd: "/Users/dev/linkshell",
      title: "Locked in ChatGPT",
      state: "idle",
      driver: "desktop",
      pendingPermissions: 0,
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now(),
      lastSeq: 2,
      archived: false,
      queue: [{ clientMessageId: "q-leftover", text: "stale queued item", images: 0 }],
    };
    const claudeHandoff: SessionSummary = {
      id: "claude:handoff-1",
      agent: "claude",
      nativeId: "handoff-1",
      cwd: "/Users/dev/linkshell",
      title: "Claude Terminal",
      state: "idle",
      driver: "desktop",
      pendingPermissions: 0,
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now(),
      lastSeq: 1,
      archived: false,
    };

    const sendSpy = vi.fn(
      async (
        _sessionId: string,
        _content: unknown,
        options?: { confirmBeforeShow?: boolean; onExternalLock?: (reason?: string) => void },
      ) => {
        options?.onExternalLock?.("此会话仍由电脑上的 ChatGPT / Codex 桌面端独占打开");
        return "failed" as const;
      },
    );

    const { connection } = createMockConnection({
      state: {
        machine: {
          machineId: "machine-local-1",
          hostname: "MacBook Pro",
          platform: "darwin",
          hostVersion: "0.10.140",
          protocol: 5,
          capabilities: {
            externalLockObservation: true,
          },
          agents: [
            {
              id: "codex",
              label: "Codex",
              tier: "multi_client",
              installed: true,
              capabilities: {
                interrupt: true,
                permissions: true,
                images: true,
                models: true,
                modes: true,
                steer: true,
                fork: true,
                forkTurn: true,
                side: true,
              },
            },
            {
              id: "claude",
              label: "Claude Code",
              tier: "handoff",
              installed: true,
              capabilities: {
                interrupt: true,
                permissions: true,
                images: true,
                models: true,
                modes: true,
                steer: false,
                fork: true,
                forkTurn: false,
                side: true,
              },
            },
          ],
        },
        sessions: { [codexLocked.id]: codexLocked, [claudeHandoff.id]: claudeHandoff },
        ready: { [codexLocked.id]: true, [claudeHandoff.id]: true },
        views: {
          [codexLocked.id]: { ...emptyView(codexLocked.id), driver: "desktop" },
          [claudeHandoff.id]: { ...emptyView(claudeHandoff.id), driver: "desktop" },
        },
      },
      actions: { forkSession: forkSpy, takeover: takeoverSpy, send: sendSpy },
    });

    // 1. Codex external lock (idle): stays editable by default (no preemptive banner), hides Send Now on queued item,
    //    and degrades to manual Recheck / Fork & Continue only after a send attempt is actually rejected by the lock,
    //    carrying the unsent draft into the forked session without auto-sending.
    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionComposer
            computerKey={connection.computer.key}
            connection={connection}
            session={codexLocked}
            view={connection.store.getState().views[codexLocked.id]!}
          />
        </DialogProvider>,
      );
    });
    await flushAsync();

    expect(container.querySelector("textarea")).not.toBeNull();
    expect(container.textContent).not.toContain("Fork & Continue");
    expect(container.textContent).not.toContain("Take Over Session");
    expect(container.textContent).not.toContain("Send Now");
    expect(container.textContent).toContain("stale queued item");
    expect(container.textContent).toContain("Sent to desktop queue");

    const lockedDraftKey = draftKeyFor(connection.computer.key, codexLocked.id);
    composerDrafts.getState().update(lockedDraftKey, "continue after lock check");
    await flushAsync();

    const sendBtn = container.querySelector<HTMLButtonElement>(".ls-composer-send-btn");
    expect(sendBtn).not.toBeNull();
    await act(async () => {
      sendBtn!.click();
    });
    await flushAsync();

    expect(sendSpy).toHaveBeenCalledWith(
      codexLocked.id,
      expect.any(Array),
      expect.objectContaining({ confirmBeforeShow: true, onExternalLock: expect.any(Function) }),
    );
    expect(composerDrafts.getState().read(lockedDraftKey)).toBe("continue after lock check");
    expect(container.textContent).toContain("此会话仍由电脑上的 ChatGPT / Codex 桌面端独占打开");
    expect(container.textContent).toContain("Fork & Continue");
    expect(container.textContent).toContain("Recheck");
    expect(container.textContent).not.toContain("Take Over Session");

    const forkBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.includes("Fork & Continue"));
    expect(forkBtn).toBeDefined();
    await act(async () => {
      forkBtn!.click();
    });
    await flushAsync();
    expect(forkSpy).toHaveBeenCalledWith(codexLocked.id);
    const forkedDraftKey = draftKeyFor(connection.computer.key, "codex:forked-from-lock");
    expect(composerDrafts.getState().read(forkedDraftKey)).toBe("continue after lock check");
    expect(composerDrafts.getState().read(lockedDraftKey)).toBe("");
    composerDrafts.getState().update(forkedDraftKey, "");

    // 2. Claude handoff: keeps Take Over Session button calling `takeover`.
    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionComposer
            computerKey={connection.computer.key}
            connection={connection}
            session={claudeHandoff}
            view={connection.store.getState().views[claudeHandoff.id]!}
          />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const takeoverBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.includes("Take Over Session"));
    expect(takeoverBtn).toBeDefined();
    await act(async () => {
      takeoverBtn!.click();
    });
    await flushAsync();
    expect(takeoverSpy).toHaveBeenCalledWith(claudeHandoff.id);

    // 3. Backward compatibility with legacy v5 Host (<= 0.10.139, without `externalLockObservation`):
    //    An idle Codex session with stale `driver: "desktop"` MUST keep the composer usable so un-upgraded hosts can recover.
    const { connection: legacyConn } = createMockConnection({
      state: {
        machine: {
          machineId: "machine-old-1",
          hostname: "Old Mac",
          platform: "darwin",
          hostVersion: "0.10.139",
          protocol: 5,
          capabilities: { durableQueue: true },
          agents: connection.store.getState().machine!.agents,
        },
        sessions: { [codexLocked.id]: codexLocked },
        ready: { [codexLocked.id]: true },
        views: { [codexLocked.id]: { ...emptyView(codexLocked.id), driver: "desktop" } },
      },
    });
    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionComposer
            computerKey={legacyConn.computer.key}
            connection={legacyConn}
            session={codexLocked}
            view={legacyConn.store.getState().views[codexLocked.id]!}
          />
        </DialogProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelector("textarea")).not.toBeNull();
    expect(container.textContent).not.toContain("Fork & Continue");
  });

  it("clears both the input draft and disconnect banner when a lag-failed send is confirmed after reconnect, and clears stale disconnect prompts once online", async () => {
    const sessionId = "codex:lag-recover-1";
    const draftKey = draftKeyFor(DESKTOP_LOCAL, sessionId);
    const baseSession = runningSession(sessionId, { state: "idle", lastSeq: 4 });
    const initialView: SessionView = {
      ...emptyView(sessionId),
      lastSeq: 4,
      items: [{ kind: "agent", id: "a-prev", text: "Ready.", streaming: false, ts: 1 }],
      index: { "a-prev": 0 },
    };

    const { connection, store, spies } = createMockConnection({
      state: {
        status: "online",
        sessions: { [sessionId]: baseSession },
        views: { [sessionId]: initialView },
        ready: { [sessionId]: true },
      },
    });

    // Simulate a network blip mid-send: the host received "继续", but the socket dropped before
    // the RPC response arrived, so `status` flips to `reconnecting`, `ready` clears, and `send`
    // returns `"failed"` with `failureCode: "closed"`.
    spies.sendSpy.mockImplementationOnce(async (_sid, blocks, opts) => {
      const id = opts?.clientMessageId ?? "lag-msg-1";
      const failedItem = {
        kind: "user" as const,
        id: `local-${id}`,
        blocks,
        ts: Date.now(),
        pending: false,
        failed: true,
        failureCode: "closed",
        failureReason: "连接已断开 (sessions.prompt)",
      };
      store.setState((state) => {
        const current = state.views[sessionId] ?? initialView;
        const items = [...current.items, failedItem];
        return {
          outbox: { ...state.outbox, [id]: { sessionId, content: blocks } },
          status: "reconnecting",
          ready: {},
          views: {
            ...state.views,
            [sessionId]: {
              ...current,
              items,
              index: { ...current.index, [failedItem.id]: items.length - 1 },
            },
          },
        };
      });
      return "failed";
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;
    act(() => {
      composerDrafts.getState().update(draftKey, "继续");
    });
    await flushAsync();

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flushAsync();

    const sentId = spies.sendSpy.mock.calls[0]?.[2]?.clientMessageId;
    expect(sentId).toEqual(expect.any(String));
    // The disconnected send stays actionable at the original message, not under the composer.
    expect(composerDrafts.getState().read(draftKey)).toBe("继续");
    expect(container.querySelector(".ls-composer-send-error")).toBeNull();
    expect(container.querySelector(`[data-turn-item-id="local-${sentId}"]`)?.textContent).toMatch(
      /连接断开了，连上后再试|connection dropped/i,
    );

    // Network recovers and host replays the confirmed `local-<sentId>` message + running turn.
    await act(async () => {
      store.setState((state) => {
        const current = state.views[sessionId]!;
        const confirmed = {
          kind: "user" as const,
          id: `local-${sentId}`,
          blocks: [{ type: "text" as const, text: "继续" }],
          ts: Date.now(),
        };
        const items = [current.items[0]!, confirmed];
        return {
          status: "online",
          ready: { [sessionId]: true },
          sessions: {
            ...state.sessions,
            [sessionId]: { ...baseSession, state: "running", lastSeq: 5 },
          },
          views: {
            ...state.views,
            [sessionId]: {
              ...current,
              lastSeq: 5,
              state: "running",
              turnActive: true,
              items,
              index: { "a-prev": 0, [confirmed.id]: 1 },
            },
          },
        };
      });
    });
    await flushAsync();

    // Both the confirmed input draft and the stale disconnect banner MUST clear automatically.
    expect(composerDrafts.getState().read(draftKey)).toBe("");
    expect(composerPendingSubmissions.getState().read(draftKey)).toBeUndefined();
    expect(container.querySelector(".ls-composer-send-error")).toBeNull();

    // Part 2: When a send genuinely dropped BEFORE reaching the host, reconnecting MUST clear the
    // stale disconnect banner while preserving the unsent draft for retry.
    spies.sendSpy.mockImplementationOnce(async (_sid, blocks, opts) => {
      const id = opts?.clientMessageId ?? "lag-msg-2";
      const failedItem = {
        kind: "user" as const,
        id: `local-${id}`,
        blocks,
        ts: Date.now(),
        pending: false,
        failed: true,
        failureCode: "closed",
        failureReason: "连接已断开 (sessions.prompt)",
      };
      store.setState((state) => {
        const current = state.views[sessionId]!;
        const items = [...current.items, failedItem];
        return {
          status: "reconnecting",
          ready: {},
          views: {
            ...state.views,
            [sessionId]: {
              ...current,
              items,
              index: { ...current.index, [failedItem.id]: items.length - 1 },
            },
          },
        };
      });
      return "failed";
    });

    act(() => {
      composerDrafts.getState().update(draftKey, "没发出去的消息");
    });
    await flushAsync();
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flushAsync();
    expect(container.querySelector(".ls-composer-send-error")?.textContent).toMatch(
      /连接断开了，连上后再试|connection dropped/i,
    );
    expect(composerDrafts.getState().read(draftKey)).toBe("没发出去的消息");

    // Reconnect without host confirmation: error disappears, unsent text stays!
    await act(async () => {
      store.setState({ status: "online", ready: { [sessionId]: true } });
    });
    await flushAsync();
    expect(container.querySelector(".ls-composer-send-error")).toBeNull();
    expect(composerDrafts.getState().read(draftKey)).toBe("没发出去的消息");
    expect(connection.store.getState().status).toBe("online");
  });

  it("preserves user edits when a prior failed send confirms later, clears queued confirmations, and keeps non-connection errors across reconnects until edited", async () => {
    const sessionId = "codex:lag-recover-2";
    const draftKey = draftKeyFor(DESKTOP_LOCAL, sessionId);
    const baseSession = runningSession(sessionId, { state: "running", lastSeq: 10 });
    const initialView: SessionView = {
      ...emptyView(sessionId),
      lastSeq: 10,
      state: "running",
      turnActive: true,
      items: [{ kind: "agent", id: "a-10", text: "Working...", streaming: true, ts: 1 }],
      index: { "a-10": 0 },
    };

    const { store, spies } = createMockConnection({
      state: {
        status: "online",
        sessions: { [sessionId]: baseSession },
        views: { [sessionId]: initialView },
        ready: { [sessionId]: true },
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;

    // 1. Queued follow-up fails with timeout while still online -> timeout banner stays visible
    //    until host confirms the message in `session.queue`, which clears BOTH draft and banner.
    spies.sendSpy.mockImplementationOnce(async (_sid, blocks, opts) => {
      const id = opts?.clientMessageId ?? "q-1";
      const failedItem = {
        kind: "user" as const,
        id: `local-${id}`,
        blocks,
        ts: Date.now(),
        pending: false,
        failed: true,
        failureCode: "timeout",
        failureReason: "请求超时（sessions.prompt，30000 ms）",
      };
      store.setState((state) => {
        const current = state.views[sessionId]!;
        const items = [...current.items, failedItem];
        return {
          views: {
            ...state.views,
            [sessionId]: {
              ...current,
              items,
              index: { ...current.index, [failedItem.id]: items.length - 1 },
            },
          },
        };
      });
      return "failed";
    });

    act(() => {
      composerDrafts.getState().update(draftKey, "排队继续");
    });
    await flushAsync();
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flushAsync();

    const queuedId = spies.sendSpy.mock.calls[0]?.[2]?.clientMessageId;
    expect(queuedId).toEqual(expect.any(String));
    expect(container.querySelector(".ls-composer-send-error")?.textContent).toMatch(
      /没有及时响应|didn't respond in time/i,
    );
    expect(composerDrafts.getState().read(draftKey)).toBe("排队继续");

    await act(async () => {
      store.setState((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...state.sessions[sessionId]!,
            queue: [{ clientMessageId: queuedId as string, text: "排队继续", images: 0 }],
          },
        },
      }));
    });
    await flushAsync();

    expect(composerDrafts.getState().read(draftKey)).toBe("");
    expect(container.querySelector(".ls-composer-send-error")).toBeNull();

    // 2. If the user already edited the draft after a failed send, late host confirmation MUST
    //    NOT wipe their edited text (only clears stale pendingSubmission & error).
    spies.sendSpy.mockResolvedValueOnce("failed");
    act(() => {
      composerDrafts.getState().update(draftKey, "继续");
    });
    await flushAsync();
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flushAsync();
    const editedId = spies.sendSpy.mock.calls[1]?.[2]?.clientMessageId;

    act(() => {
      composerDrafts.getState().update(draftKey, "继续，顺便跑下测试");
    });
    await flushAsync();

    // Host later confirms the original message (even via legacy native id without `local-` prefix).
    await act(async () => {
      store.setState((state) => {
        const current = state.views[sessionId]!;
        const confirmed = {
          kind: "user" as const,
          id: "native-u99",
          blocks: [{ type: "text" as const, text: "继续" }],
          ts: Date.now(),
        };
        const items = [...current.items, confirmed];
        return {
          views: {
            ...state.views,
            [sessionId]: {
              ...current,
              lastSeq: 11,
              items,
              index: { ...current.index, [confirmed.id]: items.length - 1 },
            },
          },
        };
      });
    });
    await flushAsync();

    expect(editedId).toEqual(expect.any(String));
    expect(composerDrafts.getState().read(draftKey)).toBe("继续，顺便跑下测试");
    expect(composerPendingSubmissions.getState().read(draftKey)).toBeUndefined();
    expect(container.querySelector(".ls-composer-send-error")).toBeNull();

    // 3. Non-connection validation error survives a disconnect/reconnect cycle, and clears when edited.
    act(() => {
      composerDrafts.getState().update(draftKey, "/model nonexistent-typo");
    });
    await flushAsync();
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flushAsync();
    expect(container.querySelector(".ls-composer-send-error")?.textContent?.trim()).toBeTruthy();

    await act(async () => {
      store.setState({ status: "reconnecting", ready: {} });
    });
    await flushAsync();
    await act(async () => {
      store.setState({ status: "online", ready: { [sessionId]: true } });
    });
    await flushAsync();
    expect(container.querySelector(".ls-composer-send-error")?.textContent?.trim()).toBeTruthy();

    // Editing the textarea clears the stale validation error.
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "改回普通消息");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushAsync();
    expect(container.querySelector(".ls-composer-send-error")).toBeNull();
  });

  it("auto-prefetches earlier history near the top, chains across low-height pages, and stops without spinning when stalled", async () => {
    const sessionId = "codex:s-earlier-auto";
    const baseView = emptyView(sessionId);
    const tailItem = {
      kind: "agent" as const,
      id: "a-tail",
      text: "latest message",
      streaming: false,
      ts: Date.now(),
    };
    const initialView = {
      ...baseView,
      startSeq: 200,
      lastSeq: 300,
      items: [tailItem],
      index: { [tailItem.id]: 0 },
    };

    let pageCall = 0;
    const loadEarlierSpy = vi.fn(async (sid: string) => {
      pageCall += 1;
      if (pageCall === 1) {
        // First page decreases startSeq (e.g. subagent-only events) without adding main-timeline height.
        store.setState((state) => ({
          views: {
            ...state.views,
            [sid]: { ...state.views[sid]!, startSeq: 100 },
          },
        }));
        return true;
      }
      if (pageCall === 2) {
        // Second page finishes history.
        store.setState((state) => ({
          views: {
            ...state.views,
            [sid]: { ...state.views[sid]!, startSeq: 0 },
          },
        }));
        return true;
      }
      return false;
    });

    const { store } = createMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "codex",
            nativeId: "s-earlier-auto",
            cwd: "/Users/dev/linkshell",
            state: "idle",
            pendingPermissions: 0,
            createdAt: Date.now() - 1000,
            updatedAt: Date.now(),
            lastSeq: 300,
            archived: false,
          },
        },
        views: { [sessionId]: initialView },
        ready: { [sessionId]: true },
      },
      actions: { loadEarlier: loadEarlierSpy },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const scroller = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    expect(scroller).toBeTruthy();
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 800 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 2400 });

    // Scrolling within 1 viewport of the top (e.g. scrollTop=500 < 800) starts loading automatically
    // and chains through the zero-height page until startSeq reaches 0 without manual clicks.
    await act(async () => {
      scroller.scrollTop = 500;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await flushAsync();
    await flushAsync();

    expect(loadEarlierSpy).toHaveBeenCalledTimes(2);
    expect(store.getState().views[sessionId]?.startSeq).toBe(0);
    expect(container.querySelector(".ls-timeline-earlier")).toBeNull();
  });

  it("anchors scroll position to the first content row rather than .ls-timeline-earlier when prepending history", async () => {
    const sessionId = "codex:s-earlier-anchor";
    const baseView = emptyView(sessionId);
    const firstMsg = {
      kind: "agent" as const,
      id: "a-first",
      text: "existing row",
      streaming: false,
      ts: Date.now(),
    };
    const initialView = {
      ...baseView,
      startSeq: 100,
      lastSeq: 120,
      items: [firstMsg],
      index: { [firstMsg.id]: 0 },
    };

    let prependedHeight = 0;
    const loadEarlierSpy = vi.fn(async (sid: string) => {
      prependedHeight = 900;
      const olderMsg = {
        kind: "user" as const,
        id: "u-old",
        blocks: [{ type: "text" as const, text: "older turn" }],
        ts: Date.now() - 5000,
      };
      store.setState((state) => {
        const current = state.views[sid]!;
        const items = [olderMsg, ...current.items];
        return {
          views: {
            ...state.views,
            [sid]: {
              ...current,
              startSeq: 50,
              items,
              index: Object.fromEntries(items.map((item, idx) => [item.id, idx])),
            },
          },
        };
      });
      return true;
    });

    const { store } = createMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "codex",
            nativeId: "s-earlier-anchor",
            cwd: "/Users/dev/linkshell",
            state: "idle",
            pendingPermissions: 0,
            createdAt: Date.now() - 1000,
            updatedAt: Date.now(),
            lastSeq: 120,
            archived: false,
          },
        },
        views: { [sessionId]: initialView },
        ready: { [sessionId]: true },
      },
      actions: { loadEarlier: loadEarlierSpy },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const scroller = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    const earlierEl = container.querySelector<HTMLDivElement>(".ls-timeline-earlier")!;
    const existingRow = container.querySelector<HTMLElement>('[data-turn-item-id="a-first"]')!;
    expect(earlierEl).toBeTruthy();
    expect(existingRow).toBeTruthy();

    let scrollTopValue = 1600;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 800 });
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => 2400 + prependedHeight,
    });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => scrollTopValue,
      set: (value: number) => {
        scrollTopValue = Math.max(0, value);
      },
    });
    scroller.getBoundingClientRect = () =>
      ({ top: 0, bottom: 800, left: 0, right: 800, width: 800, height: 800 }) as DOMRect;
    earlierEl.getBoundingClientRect = () =>
      ({
        top: 0 - scrollTopValue,
        bottom: 40 - scrollTopValue,
        left: 0,
        right: 740,
        width: 740,
        height: 40,
      }) as DOMRect;
    existingRow.getBoundingClientRect = () =>
      ({
        top: 56 + prependedHeight - scrollTopValue,
        bottom: 136 + prependedHeight - scrollTopValue,
        left: 0,
        right: 740,
        width: 740,
        height: 80,
      }) as DOMRect;

    // Scroll all the way to the top (scrollTop=0): `.ls-timeline-earlier` is visible at top,
    // yet anchor must lock onto `a-first` so prepending 900px shifts scrollTop to 900.
    await act(async () => {
      scrollTopValue = 0;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await flushAsync();
    await flushAsync();

    expect(loadEarlierSpy).toHaveBeenCalledTimes(1);
    expect(scrollTopValue).toBe(900);
  });

  it("pauses auto-loading after a stalled load instead of looping, while keeping manual retry working", async () => {
    const sessionId = "codex:s-earlier-stall";
    const baseView = emptyView(sessionId);
    const tailItem = {
      kind: "agent" as const,
      id: "a-stall",
      text: "only message",
      streaming: false,
      ts: Date.now(),
    };
    const initialView = {
      ...baseView,
      startSeq: 80,
      lastSeq: 100,
      items: [tailItem],
      index: { [tailItem.id]: 0 },
    };

    const loadEarlierSpy = vi.fn(async () => false);
    createMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "codex",
            nativeId: "s-earlier-stall",
            cwd: "/Users/dev/linkshell",
            state: "idle",
            pendingPermissions: 0,
            createdAt: Date.now() - 1000,
            updatedAt: Date.now(),
            lastSeq: 100,
            archived: false,
          },
        },
        views: { [sessionId]: initialView },
        ready: { [sessionId]: true },
      },
      actions: { loadEarlier: loadEarlierSpy },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const scroller = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 800 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 2400 });

    await act(async () => {
      scroller.scrollTop = 20;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await flushAsync();
    await flushAsync();

    // Failed load must not spin in a retry loop on repeated scroll events near the top.
    expect(loadEarlierSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await flushAsync();
    expect(loadEarlierSpy).toHaveBeenCalledTimes(1);

    // Manual fallback click still triggers immediately.
    const fallbackBtn = container.querySelector<HTMLButtonElement>(".ls-timeline-earlier button")!;
    expect(fallbackBtn).toBeTruthy();
    await act(async () => {
      fallbackBtn.click();
    });
    await flushAsync();
    expect(loadEarlierSpy).toHaveBeenCalledTimes(2);
  });

  it("deduplicates workflow worker placeholders, enriches subagent names/activity, and groups >5 parallel subagents into a collapsible stack", async () => {
    const sessionId = "claude:s-subagent-group";
    const now = Date.now();
    const workflowCallId = "wf-1";
    const wfWorkerId = "wf-worker-1";

    const workerPlaceholder: TimelineItem = {
      kind: "tool",
      id: wfWorkerId,
      title: "Sub-agent",
      status: "in_progress",
      content: [],
      detail: { type: "subagent", action: "spawn" },
      ts: now - 10_000,
    };

    const standaloneSubagents: TimelineItem[] = Array.from({ length: 7 }, (_, i) => ({
      kind: "tool",
      id: `sub-${i + 1}`,
      title: "Sub-agent",
      status: i === 2 ? "failed" : "in_progress",
      content: [],
      detail: {
        type: "subagent",
        action: "spawn",
        ...(i === 2 ? { state: "failed" as const } : {}),
      },
      sub:
        i === 0
          ? {
              ...emptyView(sessionId),
              items: [
                {
                  kind: "tool",
                  id: "inner-read-1",
                  title: "Read src/theme.ts",
                  toolKind: "read",
                  status: "in_progress",
                  content: [],
                  rawInput: { file_path: "src/theme.ts" },
                  ts: now - 500,
                },
              ],
            }
          : undefined,
      ts: now - 9_000 + i * 100,
    }));

    const items: TimelineItem[] = [workerPlaceholder, ...standaloneSubagents];
    const initialView: SessionView = {
      ...emptyView(sessionId),
      lastSeq: 50,
      items,
      index: Object.fromEntries(items.map((item, idx) => [item.id, idx])),
    };

    createMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "claude",
            nativeId: "s-subagent-group",
            cwd: "/Users/dev/linkshell",
            state: "running",
            pendingPermissions: 0,
            createdAt: now - 20_000,
            updatedAt: now,
            lastSeq: 50,
            archived: false,
          },
        },
        views: { [sessionId]: initialView },
        ready: { [sessionId]: true },
        workflows: {
          [sessionId]: {
            [workflowCallId]: {
              toolCallId: workflowCallId,
              task: "Night mode audit",
              startedAt: now - 15_000,
              lastSeq: 40,
              workflow: {
                name: "NightModeWorkflow",
                state: "running",
                started: 1,
                completed: 0,
                agents: [{ toolCallId: wfWorkerId, name: "wf-child", state: "running" }],
              },
            },
          },
        },
        subagents: {
          [sessionId]: [
            {
              toolCallId: wfWorkerId,
              parentToolCallId: workflowCallId,
              name: "wf-child",
              task: "Should be deduplicated",
              startedAt: now - 10_000,
              running: true,
            },
            ...standaloneSubagents.map((item, i) => ({
              toolCallId: item.id,
              name: `worker-${i + 1}`,
              task: `Migrate screen ${i + 1}`,
              startedAt: now - 9_000 + i * 100,
              running: i !== 2,
              failed: i === 2,
              state: i === 2 ? ("failed" as const) : ("running" as const),
            })),
          ],
        },
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    // Workflow worker placeholder must be stripped from main timeline.
    expect(container.querySelector(`[data-turn-item-id="${wfWorkerId}"]`)).toBeNull();

    // 7 consecutive standalone subagents collapse into one unified `.ls-subagent-group` showing 5 by default.
    const group = container.querySelector(".ls-subagent-group")!;
    expect(group).toBeTruthy();
    expect(group.querySelectorAll(".ls-subagent-card")).toHaveLength(5);
    // Failed worker-3 is prioritized into the visible 5.
    expect(group.querySelector('[data-turn-item-id="sub-3"]')?.textContent).toContain("worker-3");

    // Clicking "show more" reveals all 7, including enriched name + live activity from `sub-1`.
    const moreBtn = group.querySelector<HTMLButtonElement>(".ls-subagent-group__more")!;
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn.click();
    });
    await flushAsync();

    expect(group.querySelectorAll(".ls-subagent-card")).toHaveLength(7);
    const firstCard = group.querySelector('[data-turn-item-id="sub-1"]')!;
    expect(firstCard.textContent).toContain("worker-1");
    expect(firstCard.textContent).toContain("theme.ts");
  });

  it("lazy-mounts collapsed tool output, truncates oversized stdout with expand toggle, and renders compaction & time-gap dividers", async () => {
    const sessionId = "claude:s-lazy-output";
    const now = Date.now();
    const longOutput = Array.from({ length: 200 }, (_, i) => `log-line-${i + 1}`).join("\n");

    const items: TimelineItem[] = [
      {
        kind: "user",
        id: "u-1",
        blocks: [{ type: "text", text: "first prompt" }],
        ts: now - 40 * 60_000,
      },
      {
        kind: "agent",
        id: "a-1",
        text: "Tests finished.",
        streaming: false,
        ts: now - 38 * 60_000,
      },
      {
        kind: "tool",
        id: "t-compact",
        title: "Compact",
        status: "completed",
        content: [],
        detail: { type: "compaction", trigger: "auto" },
        ts: now - 35 * 60_000,
      },
      {
        kind: "user",
        id: "u-2",
        blocks: [{ type: "text", text: "later prompt" }],
        ts: now - 1 * 60_000,
      },
      {
        kind: "tool",
        id: "t-bash",
        title: "pnpm test",
        toolKind: "execute",
        status: "completed",
        rawInput: { command: "pnpm test" },
        content: [{ type: "content", content: { type: "text", text: longOutput } }],
        ts: now - 30_000,
      },
    ];

    const initialView: SessionView = {
      ...emptyView(sessionId),
      lastSeq: 10,
      items,
      index: Object.fromEntries(items.map((item, idx) => [item.id, idx])),
    };

    createMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "claude",
            nativeId: "s-lazy-output",
            cwd: "/Users/dev/linkshell",
            state: "idle",
            pendingPermissions: 0,
            createdAt: now - 40 * 60_000,
            updatedAt: now,
            lastSeq: 10,
            archived: false,
          },
        },
        views: { [sessionId]: initialView },
        ready: { [sessionId]: true },
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    // Compaction renders as a hairline separator, and >15m gap renders a clock separator.
    expect(container.querySelector('.ls-timeline-divider[role="separator"]')).toBeTruthy();
    expect(container.querySelector(".ls-timeline-time-sep")).toBeTruthy();

    // Collapsed bash tool does NOT eagerly mount its <pre> body.
    const toolRow = container.querySelector<HTMLElement>('[data-turn-item-id="t-bash"]')!;
    expect(toolRow.querySelector(".ls-tool-pre")).toBeNull();

    // Opening the tool mounts the tail 120 lines and offers a toggle to reveal all 200 lines.
    const trigger = toolRow.querySelector<HTMLButtonElement>(".ls-collapsible-log__trigger")!;
    await act(async () => {
      trigger.click();
    });
    await flushAsync();

    const preAfterOpen = toolRow.querySelectorAll<HTMLPreElement>(".ls-tool-pre");
    const outputPre = preAfterOpen[preAfterOpen.length - 1]!;
    expect(outputPre.textContent).toContain("log-line-200");
    expect(outputPre.textContent).not.toContain("log-line-1\n");

    const toggleOutputBtn = toolRow.querySelector<HTMLButtonElement>(".ls-tool-output-toggle")!;
    expect(toggleOutputBtn).toBeTruthy();
    await act(async () => {
      toggleOutputBtn.click();
    });
    await flushAsync();

    expect(toolRow.querySelectorAll<HTMLPreElement>(".ls-tool-pre")[preAfterOpen.length - 1]!.textContent).toContain("log-line-1\n");
  });

  it("preserves enriched subagent item object identity across consecutive frames in desktopTimelineItems", () => {
    const baseSubagent: TimelineItem = {
      kind: "tool",
      id: "sub-stable",
      title: "Subagent",
      status: "in_progress",
      content: [],
      detail: { type: "subagent", action: "spawn" },
      ts: 1000,
    };
    const listed = [
      {
        toolCallId: "sub-stable",
        name: "researcher",
        agentType: "Explore",
        task: "Inspect timeline performance",
        running: true,
        failed: false,
      },
    ];
    const first = desktopTimelineItems([baseSubagent], undefined, listed);
    const second = desktopTimelineItems([baseSubagent], undefined, listed);

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]).toBe(second[0]);
    expect(first[0]!.kind === "tool" && first[0]!.detail?.type === "subagent" ? first[0]!.detail.name : undefined).toBe(
      "researcher",
    );
  });

  it("virtualizes long timelines (>= 48 entries) with spacers and mounts off-window entries on requestScrollToItem", async () => {
    const sessionId = "claude:s-virtualized";
    const now = Date.now();
    const items: TimelineItem[] = [];
    for (let i = 0; i < 40; i++) {
      items.push({
        kind: "user",
        id: `u-${i}`,
        blocks: [{ type: "text", text: `User prompt #${i}` }],
        ts: now - (80 - i * 2) * 1000,
      });
      items.push({
        kind: "agent",
        id: `a-${i}`,
        text: `Agent answer #${i}`,
        streaming: false,
        ts: now - (79 - i * 2) * 1000,
      });
    }

    const view: SessionView = {
      ...emptyView(sessionId),
      lastSeq: 100,
      items,
      index: Object.fromEntries(items.map((item, idx) => [item.id, idx])),
    };

    createMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "claude",
            nativeId: "s-virtualized",
            cwd: "/Users/dev/linkshell",
            state: "idle",
            pendingPermissions: 0,
            createdAt: now - 100_000,
            updatedAt: now,
            lastSeq: 100,
            archived: false,
          },
        },
        views: { [sessionId]: view },
        ready: { [sessionId]: true },
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    // Simulate a real 800px viewport positioned at the bottom of an 80-item conversation.
    const scroller = container.querySelector<HTMLDivElement>(".ls-timeline-scroller")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 800 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 9600 });
    Object.defineProperty(scroller, "scrollTop", { configurable: true, value: 8800, writable: true });

    await act(async () => {
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
    await flushAsync();

    const mountedRows = container.querySelectorAll("[data-entry-key]");
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(80);
    expect(container.querySelector(".ls-timeline-spacer")).toBeTruthy();
    // Very first item is outside the bottom viewport window initially.
    expect(container.querySelector('[data-turn-item-id="u-0"]')).toBeNull();

    // Jumping to an off-window item (e.g. from Outline or ⌘F) pins and mounts it immediately.
    const sessionKey = sessionKeyOf(DESKTOP_LOCAL, sessionId);
    await act(async () => {
      sessionUiStore.getState().requestScrollToItem(sessionKey, "u-0");
    });
    await flushAsync();

    expect(container.querySelector('[data-turn-item-id="u-0"]')).toBeTruthy();
  });

  it("keeps the other rows and the message box when one timeline row throws while rendering", async () => {
    const sessionId = "claude:s-row-fault";
    const now = Date.now();
    const items: TimelineItem[] = [
      { kind: "user", id: "u-ok", blocks: [{ type: "text", text: "first question" }], ts: now - 3000 },
      { kind: "agent", id: "a-bad", text: `broken ${THROWING_MARKDOWN}`, streaming: false, ts: now - 2000 },
      { kind: "agent", id: "a-ok", text: "a fine answer", streaming: false, ts: now - 1000 },
    ];
    createMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "claude",
            nativeId: "s-row-fault",
            cwd: "/Users/dev/linkshell",
            state: "idle",
            pendingPermissions: 0,
            createdAt: now - 10_000,
            updatedAt: now,
            lastSeq: 3,
            archived: false,
          },
        },
        views: {
          [sessionId]: {
            ...emptyView(sessionId),
            lastSeq: 3,
            items,
            index: Object.fromEntries(items.map((item, idx) => [item.id, idx])),
          },
        },
        ready: { [sessionId]: true },
      },
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
          </DialogProvider>,
        );
      });
      await flushAsync();

      const badRow = container.querySelector('[data-turn-item-id="a-bad"]');
      // The fault stays inside its row, which keeps its entry key so it is still measured.
      expect(badRow?.getAttribute("data-entry-key")).toBe("a-bad");
      expect(badRow?.querySelector('[role="alert"]')?.textContent).toMatch(/这条内容无法显示|This item can't be shown/);
      expect(container.querySelector('[data-turn-item-id="u-ok"]')?.textContent).toContain("first question");
      expect(container.querySelector('[data-turn-item-id="a-ok"]')?.textContent).toContain("a fine answer");
      expect(container.querySelector(".ls-composer-box textarea")).toBeTruthy();
      expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("keeps a folded work summary's fault inside its own row", async () => {
    const sessionId = "claude:s-summary-fault";
    const now = Date.now();
    // Array methods still work; only the summary's `for…of` over the step's content throws.
    const badContent: ToolItem["content"] = [];
    (badContent as unknown as { [Symbol.iterator]: () => never })[Symbol.iterator] = () => {
      throw new Error("summary fault");
    };
    const items: TimelineItem[] = [
      { kind: "user", id: "u-1", blocks: [{ type: "text", text: "do the work" }], ts: now - 5000 },
      {
        kind: "tool",
        id: "t-1",
        toolCallId: "t-1",
        title: "Read a.ts",
        toolKind: "read",
        status: "completed",
        content: [],
        locations: [{ path: "/repo/a.ts" }],
        ts: now - 4000,
      } as unknown as ToolItem,
      {
        kind: "tool",
        id: "t-2",
        toolCallId: "t-2",
        title: "Read b.ts",
        toolKind: "read",
        status: "completed",
        content: badContent,
        locations: [{ path: "/repo/b.ts" }],
        ts: now - 3000,
      } as unknown as ToolItem,
      { kind: "agent", id: "a-1", text: "all done", streaming: false, ts: now - 2000 },
    ];
    createMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "claude",
            nativeId: "s-summary-fault",
            cwd: "/repo",
            state: "idle",
            pendingPermissions: 0,
            createdAt: now - 10_000,
            updatedAt: now,
            lastSeq: 4,
            archived: false,
          },
        },
        views: {
          [sessionId]: {
            ...emptyView(sessionId),
            lastSeq: 4,
            items,
            index: Object.fromEntries(items.map((item, idx) => [item.id, idx])),
          },
        },
        ready: { [sessionId]: true },
      },
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
          </DialogProvider>,
        );
      });
      await flushAsync();

      const summaryRow = container.querySelector('[data-row-kind="work"], [data-row-kind="tool"]');
      expect(summaryRow?.getAttribute("data-entry-key")).toBeTruthy();
      expect(summaryRow?.querySelector('[role="alert"]')?.textContent).toMatch(/这条内容无法显示|This item can't be shown/);
      expect(container.querySelector('[data-turn-item-id="u-1"]')?.textContent).toContain("do the work");
      expect(container.querySelector('[data-turn-item-id="a-1"]')?.textContent).toContain("all done");
      expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("drops a jump request whose row never renders instead of yanking the view when it turns up later", async () => {
    const sessionId = "claude:s-stale-jump";
    const now = Date.now();
    const items: TimelineItem[] = [
      { kind: "user", id: "u-1", blocks: [{ type: "text", text: "hello" }], ts: now - 2000 },
      { kind: "agent", id: "a-1", text: "hi", streaming: false, ts: now - 1000 },
    ];
    const viewOf = (list: TimelineItem[]): SessionView => ({
      ...emptyView(sessionId),
      lastSeq: list.length,
      items: list,
      index: Object.fromEntries(list.map((item, idx) => [item.id, idx])),
    });
    const { store } = createMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "claude",
            nativeId: "s-stale-jump",
            cwd: "/Users/dev/linkshell",
            state: "idle",
            pendingPermissions: 0,
            createdAt: now - 10_000,
            updatedAt: now,
            lastSeq: 2,
            archived: false,
          },
        },
        views: { [sessionId]: viewOf(items) },
        ready: { [sessionId]: true },
      },
    });
    const scrollIntoView = vi.fn();
    const proto = HTMLElement.prototype as { scrollIntoView?: unknown };
    const previous = proto.scrollIntoView;
    proto.scrollIntoView = scrollIntoView;
    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
          </DialogProvider>,
        );
      });
      await flushAsync();

      const sessionKey = sessionKeyOf(DESKTOP_LOCAL, sessionId);
      await act(async () => {
        sessionUiStore.getState().requestScrollToItem(sessionKey, "late");
      });
      await flushAsync();
      expect(scrollIntoView).not.toHaveBeenCalled();

      const late: TimelineItem = { kind: "agent", id: "late", text: "arrived later", streaming: false, ts: now };
      await act(async () => {
        store.setState({ views: { [sessionId]: viewOf([...items, late]) } });
      });
      await flushAsync();
      expect(container.querySelector('[data-turn-item-id="late"]')).toBeTruthy();
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      proto.scrollIntoView = previous;
    }
  });

  it("scopes in-session search expansion to matching tools without mounting unrelated collapsed tools", async () => {
    const sessionId = "claude:s-scoped-search";
    const now = Date.now();
    const items: TimelineItem[] = [
      {
        kind: "user",
        id: "u-1",
        blocks: [{ type: "text", text: "run checks" }],
        ts: now - 30_000,
      },
      {
        kind: "tool",
        id: "t-hit",
        title: "run target",
        toolKind: "execute",
        status: "completed",
        rawInput: { command: "echo target" },
        content: [{ type: "content", content: { type: "text", text: "needle-match-token" } }],
        ts: now - 25_000,
      },
      {
        kind: "agent",
        id: "a-1",
        text: "First check done.",
        streaming: false,
        ts: now - 20_000,
      },
      {
        kind: "tool",
        id: "t-miss",
        title: "run unrelated",
        toolKind: "execute",
        status: "completed",
        rawInput: { command: "echo other" },
        content: [{ type: "content", content: { type: "text", text: "completely-different-log" } }],
        ts: now - 15_000,
      },
    ];

    const view: SessionView = {
      ...emptyView(sessionId),
      lastSeq: 10,
      items,
      index: Object.fromEntries(items.map((item, idx) => [item.id, idx])),
    };

    createMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "claude",
            nativeId: "s-scoped-search",
            cwd: "/Users/dev/linkshell",
            state: "idle",
            pendingPermissions: 0,
            createdAt: now - 40_000,
            updatedAt: now,
            lastSeq: 10,
            archived: false,
          },
        },
        views: { [sessionId]: view },
        ready: { [sessionId]: true },
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    // Neither collapsed tool mounts its <pre> before search.
    expect(container.querySelector('[data-turn-item-id="t-hit"] .ls-tool-pre')).toBeNull();
    expect(container.querySelector('[data-turn-item-id="t-miss"] .ls-tool-pre')).toBeNull();

    const sessionKey = sessionKeyOf(DESKTOP_LOCAL, sessionId);
    await act(async () => {
      sessionUiStore.getState().setSearchOpen(sessionKey, true);
      sessionUiStore.getState().setSearchQuery(sessionKey, "needle-match-token");
    });
    await flushAsync();

    // Only the matching tool mounts and opens; the unrelated tool stays unmounted.
    const hitPres = Array.from(container.querySelectorAll('[data-turn-item-id="t-hit"] .ls-tool-pre'));
    expect(hitPres.length).toBeGreaterThan(0);
    expect(hitPres.map((node) => node.textContent).join("\n")).toContain("needle-match-token");
    expect(container.querySelector('[data-turn-item-id="t-miss"] .ls-tool-pre')).toBeNull();
  });

  it("caps oversized DiffBlock rendering at 250 lines with an expand toggle", async () => {
    const newText = Array.from({ length: 300 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n");
    await act(async () => {
      root.render(
        <DiffBlock
          change={{ type: "diff", path: "src/huge.ts", oldText: "", newText }}
          computerKey={DESKTOP_LOCAL}
          sessionId="claude:s-diff-cap"
        />,
      );
    });
    await flushAsync();

    expect(container.querySelectorAll("tr.ls-diff-row")).toHaveLength(250);
    const expandBtn = container.querySelector<HTMLButtonElement>(".ls-diff-expand-btn")!;
    expect(expandBtn).toBeTruthy();

    await act(async () => {
      expandBtn.click();
    });
    await flushAsync();

    expect(container.querySelectorAll("tr.ls-diff-row")).toHaveLength(300);
    expect(container.querySelector(".ls-diff-expand-btn")).toBeNull();
  });

  it("distinguishes pending approval tools from running tools (H4), supports Cmd/Ctrl+Enter on ApprovalCard, and provides actionable ErrorTurnCard recovery", async () => {
    const sessionId = "claude:s-craft-h4";
    const now = Date.now();
    const pendingPerm: PendingPermissionSummary = {
      requestId: "perm-pending-1",
      toolCallId: "tool-held-1",
      title: "Run deploy.sh",
      detail: "./scripts/deploy.sh",
      options: [
        { optionId: "deny", name: "Deny", kind: "reject_once" },
        { optionId: "allow", name: "Allow", kind: "allow_once" },
      ],
    };

    const view: SessionView = {
      ...emptyView(sessionId),
      state: "waiting",
      config: [
        {
          id: "model",
          name: "Model",
          category: "model",
          current: "claude-sonnet-4-6",
          values: [
            { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
            { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
          ],
        },
      ],
      items: [
        {
          kind: "user",
          id: "u-err-retry",
          blocks: [{ type: "text", text: "Deploy to staging" }],
          ts: now - 5000,
        },
        {
          kind: "tool",
          id: "tool-pending-1",
          title: "rm -rf dist",
          toolKind: "execute",
          status: "pending",
          rawInput: { command: "rm -rf dist" },
          content: [],
          output: "",
          ts: now - 4000,
        },
        {
          kind: "tool",
          id: "tool-held-1",
          title: "./scripts/deploy.sh",
          toolKind: "execute",
          status: "in_progress",
          rawInput: { command: "./scripts/deploy.sh" },
          content: [],
          output: "",
          ts: now - 3000,
        },
        {
          kind: "tool",
          id: "tool-running-1",
          title: "pnpm test",
          toolKind: "execute",
          status: "in_progress",
          rawInput: { command: "pnpm test" },
          content: [],
          output: "",
          ts: now - 2000,
        },
        {
          kind: "error",
          id: "err-tail-1",
          code: "overloaded",
          message: "API Error: Repeated 529 Overloaded errors.",
          ts: now - 1000,
        },
      ],
      permissions: [pendingPerm],
    };

    const { spies } = createMockConnection({
      state: {
        sessions: {
          [sessionId]: runningSession(sessionId, {
            agent: "claude",
            state: "idle",
            pendingPermissions: 1,
          }),
        },
        views: { [sessionId]: view },
        ready: { [sessionId]: true },
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    // 1. Both explicit `status: "pending"` and permission-held `in_progress` tools show waiting tone dot,
    //    NEVER a spinner, and use waiting phrasing instead of "Running".
    for (const id of ["tool-pending-1", "tool-held-1"]) {
      const row = container.querySelector<HTMLElement>(`[data-turn-item-id="${id}"]`)!;
      expect(row).not.toBeNull();
      const summary = row.querySelector<HTMLElement>(".ls-tool-row-summary")!;
      expect(summary.getAttribute("data-outcome")).toBe("pending");
      expect(summary.querySelector('.ls-status-dot[data-tone="waiting"]')).not.toBeNull();
      expect(summary.querySelector(".ls-icon--spin")).toBeNull();
      expect(summary.textContent).toMatch(/Awaiting approval|等待确认/);
      expect(summary.textContent).not.toMatch(/Running|正在运行/);
    }

    // 2. Truly running tool (`tool-running-1`) keeps running outcome and spinner.
    const runningRow = container.querySelector<HTMLElement>('[data-turn-item-id="tool-running-1"]')!;
    expect(runningRow.querySelector(".ls-tool-row-summary")?.getAttribute("data-outcome")).toBe("running");

    // 3. ApprovalCard supports Cmd+Enter / Ctrl+Enter to trigger Allow when focused.
    const approvalCard = container.querySelector<HTMLElement>(".ls-approval-card")!;
    expect(approvalCard).not.toBeNull();
    expect(approvalCard.querySelector('.ls-approval-status .ls-status-dot[data-tone="waiting"]')).not.toBeNull();
    await act(async () => {
      approvalCard.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flushAsync();
    expect(spies.respondSpy).toHaveBeenCalledWith(sessionId, "perm-pending-1", "allow");

    // 4. Actionable tail ErrorTurnCard provides working Retry & Switch model buttons.
    const errorCard = container.querySelector<HTMLElement>(".ls-error-card")!;
    const actionBtns = [...errorCard.querySelectorAll<HTMLButtonElement>(".ls-error-card__actions button")];
    expect(actionBtns.map((b) => b.textContent?.trim())).toEqual(["Retry", "Switch model"]);

    await act(async () => {
      actionBtns[0]!.click();
    });
    await flushAsync();
    expect(spies.sendSpy).toHaveBeenCalledWith(sessionId, [
      { type: "text", text: "Deploy to staging" },
    ]);
  });

  it("attaches Finder-copied files on paste in Electron without calling fs.upload on local host and replaces Finder icon PNG", async () => {
    const sessionId = "antigravity:finder-paste";
    const rpcCall = vi.fn(async (method: string) => {
      throw new Error(`unexpected rpc ${method}`);
    });
    const { spies } = createMockConnection({
      state: {
        sessions: {
          [sessionId]: runningSession(sessionId, {
            agent: "antigravity",
            state: "idle",
            cwd: "/repo",
          }),
        },
        views: { [sessionId]: emptyView() },
        ready: { [sessionId]: true },
      },
      rpcCall,
    });

    const invoke = vi.fn(async (method: string) => {
      if (method === "readClipboardFiles") {
        return {
          files: [
            {
              path: "/Users/me/Desktop/design.pdf",
              name: "design.pdf",
              size: 1234,
              mimeType: "application/pdf",
              isDir: false,
            },
          ],
        };
      }
      throw new Error(`unexpected desktop invoke ${method}`);
    });
    window.linkshellDesktop = {
      shell: "electron",
      platform: "darwin",
      invoke: invoke as never,
      postMessage: vi.fn(),
      getPathForFile: () => "",
    };

    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
          </DialogProvider>,
        );
      });
      await flushAsync();

      const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-box textarea")!;
      expect(textarea).not.toBeNull();

      // Case 1: macOS Finder copy leaves clipboardData.files empty and pastes bare filename text.
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: {
          files: [],
          getData: (type: string) => (type === "text/plain" ? "design.pdf" : ""),
        },
      });
      await act(async () => {
        textarea.dispatchEvent(pasteEvent);
        // Simulate browser inserting the bare filename text into the textarea right after paste.
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        setter?.call(textarea, "design.pdf");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await flushAsync();

      // Bare filename is stripped from textarea and replaced with an attachment pill.
      expect(textarea.value).toBe("");
      const pills = [...container.querySelectorAll<HTMLElement>(".ls-attachment-pill")];
      expect(pills.map((p) => p.textContent?.trim())).toEqual(["design.pdf"]);

      // Sending emits resource_link directly without calling fs.upload.
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      });
      await flushAsync();

      expect(rpcCall).not.toHaveBeenCalled();
      expect(spies.sendSpy).toHaveBeenCalledWith(
        sessionId,
        [
          {
            type: "resource_link",
            uri: "/Users/me/Desktop/design.pdf",
            name: "design.pdf",
            mimeType: "application/pdf",
          },
        ],
        expect.any(Object),
      );

      // Case 2: Finder puts a fake file-icon PNG in clipboardData.files (no disk path); real OS file wins.
      spies.sendSpy.mockClear();
      const fakeIcon = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "image.png", {
        type: "image/png",
      });
      const iconPasteEvent = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(iconPasteEvent, "clipboardData", {
        value: {
          files: [fakeIcon],
          getData: () => "",
        },
      });
      await act(async () => {
        textarea.dispatchEvent(iconPasteEvent);
      });
      await flushAsync();

      const secondPills = [...container.querySelectorAll<HTMLElement>(".ls-attachment-pill")];
      expect(secondPills.map((p) => p.textContent?.trim())).toEqual(["design.pdf"]);
    } finally {
      delete window.linkshellDesktop;
    }
  });

  it("renders non-image file, resource, and audio attachments in UserTurnRow (including file-only turns) and opens links in Inspector", async () => {
    const sessionId = "claude:turn-attachments";
    const now = Date.now();
    const view: SessionView = {
      ...emptyView(),
      items: [
        {
          kind: "user",
          id: "u-file-only",
          ts: now - 2000,
          blocks: [
            {
              type: "resource_link",
              uri: "/Users/me/Desktop/spec.pdf",
              name: "spec.pdf",
              mimeType: "application/pdf",
            },
            {
              type: "resource",
              resource: {
                uri: "attachment:notes.md",
                mimeType: "text/markdown",
                text: "inline content",
              },
            },
            {
              type: "audio",
              mimeType: "audio/mpeg",
              data: "SUQz",
            },
          ],
        },
      ],
    };

    createMockConnection({
      state: {
        sessions: {
          [sessionId]: runningSession(sessionId, {
            agent: "claude",
            state: "idle",
            cwd: "/Users/me/project",
          }),
        },
        views: { [sessionId]: view },
        ready: { [sessionId]: true },
      },
    });

    const openedEvents: Array<{ path: string }> = [];
    const onOpenFile = (event: Event) => {
      openedEvents.push((event as CustomEvent<{ path: string }>).detail);
    };
    window.addEventListener(INSPECTOR_OPEN_FILE_EVENT, onOpenFile);

    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
          </DialogProvider>,
        );
      });
      await flushAsync();

      const strip = container.querySelector<HTMLElement>('[data-testid="user-turn-attachments"]');
      expect(strip).not.toBeNull();
      const chips = [...strip!.querySelectorAll<HTMLElement>(".ls-turn-attachment-chip")];
      expect(chips).toHaveLength(3);
      expect(chips[0]!.textContent?.trim()).toBe("spec.pdf");
      expect(chips[1]!.textContent?.trim()).toBe("notes.md");
      expect(chips[2]!.textContent?.trim()).toMatch(/MP3/);

      await act(async () => {
        (chips[0] as HTMLButtonElement).click();
      });
      await flushAsync();

      expect(openedEvents).toEqual([
        expect.objectContaining({ path: "/Users/me/Desktop/spec.pdf" }),
      ]);
    } finally {
      window.removeEventListener(INSPECTOR_OPEN_FILE_EVENT, onOpenFile);
    }
  });

  it("renders non-image resource_link outputs on ToolCallRow and displays non-empty labels for attachment-only queued messages", async () => {
    const sessionId = "claude:tool-links-and-queue";
    const now = Date.now();
    const view: SessionView = {
      ...emptyView(),
      turnActive: true,
      items: [
        {
          kind: "tool",
          id: "tool-web-1",
          title: "Web search",
          toolKind: "search",
          status: "completed",
          content: [
            {
              type: "content",
              content: {
                type: "resource_link",
                uri: "https://example.com/docs",
                name: "ACP Prompt Spec",
              },
            },
          ],
          output: "",
          ts: now - 1000,
        },
      ],
    };

    createMockConnection({
      state: {
        sessions: {
          [sessionId]: runningSession(sessionId, {
            agent: "claude",
            state: "running",
            cwd: "/Users/me/project",
            queue: [
              { clientMessageId: "q-file-1", text: "", images: 0, attachments: 2 },
            ],
          }),
        },
        views: { [sessionId]: view },
        ready: { [sessionId]: true },
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    // 1. Queued attachment-only entry is never blank.
    const queueText = container.querySelector<HTMLElement>(".ls-composer-queue-text");
    expect(queueText?.textContent?.trim()).toMatch(/2 个附件|2 attachments/);

    // 2. ToolCallRow with only resource_link content is expandable and renders the link chip.
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-turn-item-id="tool-web-1"] button',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
    });
    await flushAsync();

    const toolChips = container.querySelectorAll<HTMLElement>('[data-testid="tool-call-attachments"] .ls-turn-attachment-chip');
    expect(toolChips).toHaveLength(1);
    expect(toolChips[0]!.textContent?.trim()).toBe("ACP Prompt Spec");
  });

  it("renders Antigravity carousel fenced blocks as interactive slide decks with images and code", async () => {
    const md = [
      "````carousel",
      "![First Slide](data:image/png;base64,iVBORw0KGgo=)",
      "<!-- slide -->",
      "Second slide text",
      "````",
    ].join("\n");

    await act(async () => {
      root.render(<MarkdownView text={md} />);
    });
    await flushAsync();

    const carousel = container.querySelector<HTMLElement>(".ls-carousel");
    expect(carousel).not.toBeNull();
    expect(carousel?.querySelector(".ls-carousel__counter")?.textContent?.trim()).toBe("1 / 2");
    expect(carousel?.querySelector("img")?.getAttribute("alt")).toBe("First Slide");

    const nextBtn = carousel?.querySelectorAll<HTMLButtonElement>(".ls-carousel__controls button")[1];
    expect(nextBtn).not.toBeNull();
    await act(async () => {
      nextBtn!.click();
    });
    expect(carousel?.querySelector(".ls-carousel__counter")?.textContent?.trim()).toBe("2 / 2");
    expect(carousel?.textContent).toContain("Second slide text");
  });
});
