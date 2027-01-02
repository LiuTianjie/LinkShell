import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createStore } from "zustand/vanilla";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  emptyView,
  type ClientActions,
  type ClientState,
} from "@linkshell/client-core";
import type { MethodResult, SessionSummary } from "@linkshell/wire";
import {
  DESKTOP_LOCAL,
  composerAttachments,
  composerDrafts,
  composerPastedDrafts,
  composerPendingSubmissions,
  draftKeyFor,
  engine,
  newSessionDraftMeta,
  setComposerSendKey,
  type Computer,
  type Connection,
} from "../src/core";
import { requestQuoteSelection } from "../src/bridge";
import { DialogProvider, clearToasts, toastStore } from "../src/primitives";
import {
  NewSessionWorkspace,
  SessionHeaderActions,
  SessionWorkspace,
  sessionKeyOf,
  sessionUiStore,
} from "../src/features/session";
import { parseSentSlashCommand } from "../src/features/session/ComposerBox";
import {
  ComposerEffortPicker,
  ComposerModelPicker,
} from "../src/features/session/ComposerConfigPickers";
import { SessionComposer } from "../src/features/session/SessionComposer";
import {
  composeTextWithQuotes,
  composerQuotes,
} from "../src/features/session/composer-quotes";
import {
  FIND_ALL_HIGHLIGHT_NAME,
  FIND_CURRENT_HIGHLIGHT_NAME,
} from "../src/features/session/session-search";
import { formatExactTimestamp } from "../src/features/session/session-helpers";
import { readStyles } from "./stylesheets";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeMockConnection(overrides?: {
  state?: Partial<ClientState>;
  actions?: Partial<ClientActions>;
}) {
  const computer: Computer = {
    key: DESKTOP_LOCAL,
    gateway: DESKTOP_LOCAL,
    machine: {
      id: "machine-ux-1",
      name: "MacBook Pro",
      platform: "darwin",
      online: true,
      via: "paired",
    },
  };

  const sendSpy = vi.fn(async () => "sent");
  const agentModelsSpy = vi.fn(
    async (): Promise<MethodResult<"agents.models">> => ({
      current: "gpt-5.4",
      models: [{ value: "gpt-5.4", name: "GPT-5.4" }],
      config: [],
    }),
  );

  const session: SessionSummary = {
    id: "codex:ux-1",
    agent: "codex",
    nativeId: "ux-1",
    cwd: "/Users/dev/claude-remote",
    title: "Session UX Test",
    state: "idle",
    pendingPermissions: 0,
    createdAt: 1000,
    updatedAt: 2000,
    lastSeq: 1,
    archived: false,
  };

  const initialState: ClientState = {
    status: "online",
    statusDetail: undefined,
    machine: {
      machineId: "machine-ux-1",
      name: "MacBook Pro",
      platform: "darwin",
      home: "/Users/dev",
      agents: [
        { id: "codex", label: "Codex", installed: true, tier: "multi_client" },
        { id: "claude", label: "Claude", installed: true, tier: "handoff" },
      ],
    } as ClientState["machine"],
    projects: [
      { cwd: "/Users/dev/claude-remote", name: "claude-remote", lastActiveAt: 3000 },
      { cwd: "/Users/dev/bidai-expo", name: "bidai-expo", lastActiveAt: 2000 },
    ] as ClientState["projects"],
    sessions: { [session.id]: session },
    views: { [session.id]: emptyView(session.id) },
    open: {},
    ready: { [session.id]: true },
    loadingEarlier: {},
    outbox: {},
    queueing: {},
    promptProgress: {},
    interactions: {},
    subagents: {},
    subagentViews: {},
    notices: {},
    workflows: {},
    tasks: {},
    sides: {},
    ...overrides?.state,
  } as ClientState;

  const actions = {
    send: sendSpy,
    agentModels: agentModelsSpy,
    gitInfo: vi.fn(async () => ({ root: "/Users/dev/claude-remote", branch: "main", dirty: false })),
    createSession: vi.fn(async () => session),
    cancel: vi.fn(async () => {}),
    setConfig: vi.fn(async () => {}),
    takeover: vi.fn(async () => {}),
    forkSession: vi.fn(async () => session),
    ...overrides?.actions,
  } as unknown as ClientActions;

  const store = createStore<ClientState & ClientActions>(() => ({
    ...initialState,
    ...actions,
  }));

  const connection = {
    computer,
    store,
    link: { call: vi.fn(async () => ({})) },
    sessions: { acquire: vi.fn(() => () => {}) },
  } as unknown as Connection;

  engine.state.setState({
    computers: [computer],
    localComputer: computer,
    connection,
    ready: true,
    locked: false,
  });

  return { connection, session, sendSpy };
}

describe("session conversation & composer UX redesign", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const defaultDraftKey = draftKeyFor(DESKTOP_LOCAL, "codex:ux-1");
    composerDrafts.getState().update(defaultDraftKey, "");
    composerQuotes.getState().clear(defaultDraftKey);
    composerDrafts.getState().resetCache();
    composerPastedDrafts.getState().resetCache();
    composerAttachments.getState().resetCache();
    composerPendingSubmissions.getState().resetCache();
    composerQuotes.getState().resetCache();
    newSessionDraftMeta.getState().resetCache();
    sessionUiStore.setState({ byKey: {} });
    setComposerSendKey("enter");
    clearToasts();
    window.localStorage.clear();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    setComposerSendKey("enter");
    clearToasts();
    vi.restoreAllMocks();
  });

  it("serializes structured quotes into Markdown blockquotes and isolates them per draft key", () => {
    const keyA = draftKeyFor(DESKTOP_LOCAL, "codex:a");
    const keyB = draftKeyFor(DESKTOP_LOCAL, "codex:b");

    const q1 = composerQuotes.getState().add(keyA, "First line\nSecond line");
    const dup = composerQuotes.getState().add(keyA, "  First line\r\nSecond line  ");
    expect(q1).toBeDefined();
    expect(dup?.id).toBe(q1?.id);
    expect(composerQuotes.getState().read(keyA)).toHaveLength(1);
    expect(composerQuotes.getState().read(keyB)).toHaveLength(0);

    expect(composeTextWithQuotes(composerQuotes.getState().read(keyA), "Please explain")).toBe(
      "> First line\n> Second line\n\nPlease explain",
    );
    expect(composeTextWithQuotes(composerQuotes.getState().read(keyA), "   ")).toBe(
      "> First line\n> Second line",
    );

    composerQuotes.getState().remove(keyA, q1!.id);
    expect(composerQuotes.getState().read(keyA)).toHaveLength(0);
  });

  it("renders quote cards inside SessionComposer, supports expand & remove, and sends Markdown quotes on submit", async () => {
    const { connection, session, sendSpy } = makeMockConnection();
    const key = draftKeyFor(DESKTOP_LOCAL, session.id);

    composerQuotes.getState().add(key, "Line one\nLine two");

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionComposer connection={connection} session={session} />
        </DialogProvider>,
      );
    });

    const card = container.querySelector(".ls-composer-quote-card");
    expect(card).not.toBeNull();
    expect(card?.querySelector(".ls-composer-quote-card__text")?.textContent).toBe(
      "Line one\nLine two",
    );
    expect(card?.querySelector(".ls-composer-quote-card__meta")?.textContent).toContain("2");

    // Quote-only payload enables the send button even with an empty textarea.
    const sendBtn = container.querySelector<HTMLButtonElement>(".ls-composer-send-btn")!;
    expect(sendBtn.disabled).toBe(false);

    // Expanding moves Markdown into the textarea and removes the card.
    const expandBtn = card!.querySelector<HTMLButtonElement>(".ls-composer-quote-card__btn")!;
    await act(async () => {
      expandBtn.click();
    });
    expect(container.querySelector(".ls-composer-quote-card")).toBeNull();
    expect(composerDrafts.getState().read(key)).toBe("> Line one\n> Line two\n\n");

    // Attach another quote + reply text, then submit: sends Markdown quote + clears quote card.
    composerDrafts.getState().update(key, "What does this mean?");
    composerQuotes.getState().add(key, "Quoted snippet");

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionComposer connection={connection} session={session} />
        </DialogProvider>,
      );
    });
    expect(container.querySelectorAll(".ls-composer-quote-card")).toHaveLength(1);

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".ls-composer-send-btn")!.click();
    });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    const [, sentBlocks] = sendSpy.mock.calls[0] as unknown as [string, Array<{ type: string; text?: string }>];
    expect(sentBlocks).toEqual([{ type: "text", text: "> Quoted snippet\n\nWhat does this mean?" }]);
    expect(composerQuotes.getState().read(key)).toHaveLength(0);
    expect(composerDrafts.getState().read(key)).toBe("");
  });

  it("preserves attached quote cards when message delivery fails", async () => {
    const { connection, session } = makeMockConnection({
      actions: { send: vi.fn(async () => "failed") },
    });
    const key = draftKeyFor(DESKTOP_LOCAL, session.id);
    composerQuotes.getState().add(key, "Important excerpt");

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionComposer connection={connection} session={session} />
        </DialogProvider>,
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".ls-composer-send-btn")!.click();
    });

    expect(composerQuotes.getState().read(key)).toHaveLength(1);
    expect(container.querySelectorAll(".ls-composer-quote-card")).toHaveLength(1);
  });

  it("separates Agent switcher above a pure composer with workspace folder and recent projects cleanly aligned below", async () => {
    makeMockConnection();

    await act(async () => {
      root.render(
        <DialogProvider>
          <NewSessionWorkspace
            computerKey={DESKTOP_LOCAL}
            initialCwd="/Users/dev/claude-remote"
          />
        </DialogProvider>,
      );
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });

    const composerBox = container.querySelector(".ls-composer-box");
    expect(composerBox).not.toBeNull();
    // Pure composer surface: no cluttered top context header inside the composer card.
    expect(composerBox!.querySelector(".ls-composer-header")).toBeNull();

    // Agent switcher lives in the centered header above the composer.
    const headerCluster = container.querySelector(".ls-start-header");
    expect(headerCluster).not.toBeNull();
    expect(headerCluster!.querySelectorAll(".ls-start-agent-pill")).toHaveLength(2);
    expect(composerBox!.contains(headerCluster)).toBe(false);

    // Workspace folder bar + recent projects sit cleanly below the composer box.
    const workspaceFooter = container.querySelector(".ls-start-workspace-footer");
    expect(workspaceFooter).not.toBeNull();
    expect(composerBox!.contains(workspaceFooter)).toBe(false);
    expect(
      workspaceFooter!.querySelector(".ls-start-context-bar .ls-start-context-path")?.textContent,
    ).toBe("~/claude-remote");
    expect(
      workspaceFooter!.querySelector(".ls-start-context-name")?.textContent,
    ).toBe("claude-remote");

    const recent = workspaceFooter!.querySelector(".ls-start-recent");
    expect(recent).not.toBeNull();
    const recentChips = [...recent!.querySelectorAll<HTMLButtonElement>(".ls-start-recent-chip")];
    expect(recentChips).toHaveLength(2);
    await act(async () => {
      recentChips[1]!.click();
    });
    expect(workspaceFooter!.querySelector(".ls-start-context-path")?.textContent).toBe(
      "~/bidai-expo",
    );
    expect(workspaceFooter!.querySelector(".ls-start-context-name")?.textContent).toBe(
      "bidai-expo",
    );

    // E2E invariant: Start button stays enabled when prompt is empty.
    const startBtn = container.querySelector<HTMLButtonElement>('button[aria-label="开始会话"]')!;
    expect(startBtn.disabled).toBe(false);
  });

  it("keeps user messages right-aligned and removes orange focus-within border in session.css", () => {
    const css = readStyles("session");

    const userTurnBlock = css.match(/\.ls-turn-user\s*\{[^}]*\}/)?.[0] ?? "";
    expect(userTurnBlock).toContain("align-items: flex-end");

    const userMetaBlock = css.match(/\.ls-turn-user-meta\s*\{[^}]*\}/)?.[0] ?? "";
    expect(userMetaBlock).toContain("align-self: flex-end");

    const composerFocusBlock = css.match(/\.ls-composer-box:focus-within\s*\{[^}]*\}/)?.[0] ?? "";
    expect(composerFocusBlock).toContain("var(--ls-border-strong)");
    expect(composerFocusBlock).not.toContain("--ls-accent");

    expect(css).toContain(".ls-composer-quote-card");
    expect(css).toContain(".ls-turn-user-bubble .ls-markdown blockquote");
  });

  it("enforces Stage 2 geometry, anchor-scoped agent pill, sticky code headers, Custom Highlight styles, container queries, drop overlay, and touch visibility in session.css", () => {
    const css = readStyles("session");

    // 1. Composer chip uses 6px radius (not 999px pill) and stays unified flat transparent text buttons at rest
    const composerChipBlock = css.match(/\.ls-composer-chip,\s*\n\s*\.composer-chip\s*\{[^}]*\}/)?.[0] ?? "";
    expect(composerChipBlock).toContain("border-radius: var(--ls-radius-sm)");
    expect(composerChipBlock).toContain("background: transparent");
    expect(composerChipBlock).not.toContain("999px");
    expect(css).not.toContain(".ls-composer-chip--model");
    expect(css).not.toContain('.ls-composer-chip--effort[data-elevated="true"]');
    expect(css).not.toContain('.ls-composer-chip[data-tone="warning"]');

    // 2. Agent strip uses constant weight 500 + CSS Anchor Positioning sliding pill + reduced-motion guard
    const selectedPillBlock =
      css.match(/\.ls-new-session\.ls-start \.ls-start-agent-pill\[data-selected="true"\]\s*\{[^}]*\}/)?.[0] ?? "";
    expect(selectedPillBlock).toContain("font-weight: 500");
    expect(selectedPillBlock).not.toContain("font-weight: 600");
    expect(css).toContain("anchor-scope: --ls-agent-active");
    expect(css).toContain("anchor-name: --ls-agent-active");
    expect(css).toContain("position-anchor: --ls-agent-active");

    // 3. Touch visibility fallback
    expect(css).toContain("@media (hover: none)");
    expect(css).toContain(".ls-turn-user-actions");

    // 4. Lossless Custom Highlight API pseudo-elements
    expect(css).toContain("::highlight(ls-find-all)");
    expect(css).toContain("::highlight(ls-find-current)");

    // 5. Sticky code block header & content-visibility lift on code turns (scroller top padding 0 so scrolled code never leaks above header)
    expect(css).toContain('.ls-timeline-item[data-historical="true"][data-has-code="true"]');
    expect(css).toContain("content-visibility: visible");
    const scrollerBlock = css.match(/\.ls-timeline-scroller\s*\{[^}]*\}/)?.[0] ?? "";
    expect(scrollerBlock).toContain("padding-block: 0");
    const trackBlock = css.match(/\.ls-timeline-track\s*\{[^}]*\}/)?.[0] ?? "";
    expect(trackBlock).toContain("padding-block: 20px 52px");
    const codeHeaderBlock = css.match(/\.ls-code-header\s*\{[^}]*\}/)?.[0] ?? "";
    expect(codeHeaderBlock).toContain("position: sticky");
    expect(codeHeaderBlock).toContain("inset-block-start: 0");
    expect(codeHeaderBlock).toContain("background: var(--ls-code)");

    // 6. Container-query responsive composer toolbar, non-wrapping quote meta & full-canvas drop overlay
    expect(css).toContain("container-type: inline-size");
    expect(css).toContain("@container composer-box (max-width: 440px)");
    const quoteMetaBlock = css.match(/\.ls-composer-quote-card__meta\s*\{[^}]*\}/)?.[0] ?? "";
    expect(quoteMetaBlock).toContain("white-space: nowrap");
    expect(css).toContain(".ls-session-drop-overlay");
  });

  it("highlights in-session search matches via CSS.highlights without mutating DOM, tracks exact multi-occurrence i/N counts, and marks code turns with data-has-code", async () => {
    const registry = new Map<string, { ranges: AbstractRange[] }>();
    class MockHighlight {
      ranges: AbstractRange[];
      constructor(...ranges: AbstractRange[]) {
        this.ranges = ranges;
      }
    }
    const prevCss = (globalThis as { CSS?: unknown }).CSS;
    const prevHighlight = (globalThis as { Highlight?: unknown }).Highlight;
    (globalThis as { CSS?: unknown }).CSS = {
      ...(typeof prevCss === "object" && prevCss !== null ? prevCss : {}),
      highlights: registry,
    };
    (globalThis as { Highlight?: unknown }).Highlight = MockHighlight;

    try {
      const sessionId = "codex:ux-1";
      const now = 1_735_000_000_000;
      const view = {
        ...emptyView(sessionId),
        items: [
          {
            kind: "user" as const,
            id: "u-search-1",
            blocks: [{ type: "text" as const, text: "Check alpha once" }],
            ts: now,
          },
          {
            kind: "agent" as const,
            id: "a-search-1",
            text: "Alpha appears here:\n```ts\nconst alpha = 1;\n```\nAnd alpha again.",
            streaming: false,
            ts: now + 5_000,
          },
        ],
      };

      makeMockConnection({
        state: {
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

      // Text-only user turn does NOT set data-has-code; fenced-code agent turn DOES.
      expect(
        container.querySelector('[data-turn-item-id="u-search-1"]')?.getAttribute("data-has-code"),
      ).toBeNull();
      expect(
        container.querySelector('[data-turn-item-id="a-search-1"]')?.getAttribute("data-has-code"),
      ).toBe("true");

      // Open Find bar and search for "alpha" (4 occurrences across 2 items).
      const key = sessionKeyOf(DESKTOP_LOCAL, sessionId);
      await act(async () => {
        sessionUiStore.getState().setSearchOpen(key, true);
        sessionUiStore.getState().setSearchQuery(key, "alpha");
      });

      expect(container.querySelector(".ls-session-find-count")?.textContent).toBe("1 / 4");
      // Zero DOM `<mark>` mutation when `CSS.highlights` is active.
      expect(container.querySelector("mark.ls-search-mark")).toBeNull();
      expect(registry.get(FIND_CURRENT_HIGHLIGHT_NAME)?.ranges).toHaveLength(1);
      expect(registry.get(FIND_ALL_HIGHLIGHT_NAME)?.ranges).toHaveLength(3);

      // Stepping Next advances through individual occurrences (2 / 4 -> 3 / 4).
      const findInput = container.querySelector<HTMLInputElement>('.ls-session-find-bar input[type="search"]')!;
      await act(async () => {
        findInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(container.querySelector(".ls-session-find-count")?.textContent).toBe("2 / 4");

      await act(async () => {
        findInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(container.querySelector(".ls-session-find-count")?.textContent).toBe("3 / 4");

      // Closing Find clears both highlight registrations.
      await act(async () => {
        sessionUiStore.getState().setSearchOpen(key, false);
      });
      expect(registry.has(FIND_ALL_HIGHLIGHT_NAME)).toBe(false);
      expect(registry.has(FIND_CURRENT_HIGHLIGHT_NAME)).toBe(false);
    } finally {
      if (prevCss === undefined) delete (globalThis as { CSS?: unknown }).CSS;
      else (globalThis as { CSS?: unknown }).CSS = prevCss;
      if (prevHighlight === undefined) delete (globalThis as { Highlight?: unknown }).Highlight;
      else (globalThis as { Highlight?: unknown }).Highlight = prevHighlight;
    }
  });

  it("renders structured Skeleton blocks while loading, exact hover timestamps, user Quote/Reuse quick actions, status-aware jump-to-bottom pill, ⌘L quote event, and header toasts", async () => {
    const sessionId = "codex:ux-1";
    const tsUser = 1_735_000_000_000;
    const tsAgent = 1_735_000_065_000;

    // 1. Structured Skeleton loading while session is hydrating (ready = false)
    const { connection } = makeMockConnection({
      state: {
        views: { [sessionId]: emptyView(sessionId) },
        ready: { [sessionId]: false },
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionHeaderActions computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });

    const loadingEmpty = container.querySelector('.ls-timeline-empty[data-loading="true"]');
    expect(loadingEmpty).not.toBeNull();
    expect(loadingEmpty!.querySelectorAll(".ls-skeleton").length).toBeGreaterThanOrEqual(4);
    expect(loadingEmpty!.querySelector('[data-icon="spinner"]')).toBeNull();

    // 2. Populated timeline: exact hover timestamps + Quote / Reuse quick actions + status-aware Jump pill
    await act(async () => {
      connection.store.setState({
        ready: { [sessionId]: true },
        views: {
          [sessionId]: {
            ...emptyView(sessionId),
            turnActive: true,
            state: "running",
            items: [
              {
                kind: "user",
                id: "u-craft-1",
                blocks: [{ type: "text", text: "Refactor the parser carefully" }],
                ts: tsUser,
              },
              {
                kind: "agent",
                id: "a-craft-1",
                text: "Here is the refactored parser implementation.",
                streaming: false,
                ts: tsAgent,
              },
            ],
          },
        },
      });
    });

    // Exact YYYY-MM-DD HH:mm:ss timestamps on user & agent turns
    const userTime = container.querySelector<HTMLElement>(".ls-turn-user .ls-turn-timestamp");
    const agentTime = container.querySelector<HTMLElement>(".ls-turn-agent .ls-turn-timestamp");
    expect(userTime?.getAttribute("title")).toBe(formatExactTimestamp(tsUser));
    expect(agentTime?.getAttribute("title")).toBe(formatExactTimestamp(tsAgent));
    expect(userTime?.getAttribute("title")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    // Antigravity-style circular icon-only Jump-to-Bottom button (no text label, no highlighted border/dot)
    const jumpBtn = container.querySelector<HTMLButtonElement>(".ls-jump-bottom-btn")!;
    expect(jumpBtn).not.toBeNull();
    expect(jumpBtn.textContent?.trim()).toBe("");
    expect(jumpBtn.getAttribute("data-status")).toBeNull();
    expect(jumpBtn.querySelector(".ls-status-dot")).toBeNull();
    expect(jumpBtn.querySelector('[data-icon="arrow-down"]')).not.toBeNull();
    expect(jumpBtn.getAttribute("aria-label")).toBeTruthy();

    // User bubble quick actions: Quote attaches to composerQuotes; Re-edit prefills composer draft
    const draftKey = draftKeyFor(DESKTOP_LOCAL, sessionId);
    composerQuotes.getState().clear(draftKey);
    composerDrafts.getState().update(draftKey, "");
    const quoteBtn = container.querySelector<HTMLButtonElement>(
      '.ls-turn-user-actions button[aria-label="引用到回复"], .ls-turn-user-actions button[aria-label="Quote in reply"], .ls-turn-user-actions button[aria-label="返信に引用"]',
    )!;
    expect(quoteBtn).not.toBeNull();
    await act(async () => {
      quoteBtn.click();
    });
    expect(composerQuotes.getState().read(draftKey)).toHaveLength(1);
    expect(composerQuotes.getState().read(draftKey)[0]?.text).toBe("Refactor the parser carefully");

    const reuseBtn = container.querySelector<HTMLButtonElement>(
      '.ls-turn-user-actions button[aria-label="重新编辑"], .ls-turn-user-actions button[aria-label="Reuse in composer"], .ls-turn-user-actions button[aria-label="入力欄に再入力"]',
    )!;
    expect(reuseBtn).not.toBeNull();
    await act(async () => {
      reuseBtn.click();
    });
    expect(composerDrafts.getState().read(draftKey)).toBe("Refactor the parser carefully");

    // 3. QUOTE_SELECTION_EVENT (`⌘L`) claims timeline selection, attaches quote, and fires toast
    composerQuotes.getState().clear(draftKey);
    clearToasts();
    expect(requestQuoteSelection()).toBe(false);

    const agentParagraph = container.querySelector(".ls-turn-agent .ls-markdown p")!;
    const selRange = document.createRange();
    selRange.selectNodeContents(agentParagraph);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(selRange);

    let claimed = false;
    await act(async () => {
      claimed = requestQuoteSelection();
    });
    expect(claimed).toBe(true);
    expect(composerQuotes.getState().read(draftKey)[0]?.text).toContain("refactored parser");
    expect(toastStore.getState().toasts.length).toBeGreaterThanOrEqual(1);

    // 4. SessionHeaderActions fires toast confirmations on copy & Markdown export
    clearToasts();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const prevCreateObjectUrl = URL.createObjectURL;
    const prevRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-md");
    URL.revokeObjectURL = vi.fn();

    try {
      const moreBtn = container.querySelector<HTMLButtonElement>(
        '.ls-session-header-actions button[aria-label="更多会话操作"], .ls-session-header-actions button[aria-label="Session actions"]',
      )!;
      await act(async () => {
        moreBtn.click();
      });
      const menuItems = [
        ...document.querySelectorAll<HTMLButtonElement>(
          '.ls-menu-popover[data-state="open"] [role="menuitem"]',
        ),
      ];
      const exportItem = menuItems.find((item) => /Markdown/i.test(item.textContent ?? ""))!;
      expect(exportItem).toBeDefined();
      await act(async () => {
        exportItem.click();
      });
      expect(toastStore.getState().toasts.some((item) => /Markdown/i.test(item.message))).toBe(true);
    } finally {
      URL.createObjectURL = prevCreateObjectUrl;
      URL.revokeObjectURL = prevRevokeObjectUrl;
    }
  });

  it("supports composer prompt history recall (↑/↓), conflict-free ⌘Enter send mode, and full-canvas file drop overlay", async () => {
    const sessionId = "codex:ux-1";
    const { sendSpy } = makeMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "codex",
            nativeId: "ux-1",
            cwd: "/Users/dev/claude-remote",
            title: "Power Composer",
            state: "running",
            pendingPermissions: 0,
            createdAt: 1000,
            updatedAt: 2000,
            lastSeq: 3,
            archived: false,
          },
        },
        views: {
          [sessionId]: {
            ...emptyView(sessionId),
            state: "running",
            turnActive: true,
            items: [
              {
                kind: "user",
                id: "u-hist-1",
                blocks: [{ type: "text", text: "First historical prompt" }],
                ts: 1000,
              },
              {
                kind: "user",
                id: "u-hist-2",
                blocks: [{ type: "text", text: "Second historical prompt" }],
                ts: 2000,
              },
            ],
          },
        },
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

    const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;

    // 1. Prompt history recall (`↑` / `↓`) when empty at caret offset 0 (ignores IME)
    textarea.setSelectionRange(0, 0);
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", isComposing: true, bubbles: true, cancelable: true }),
      );
    });
    expect(textarea.value).toBe("");

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    expect(textarea.value).toBe("Second historical prompt");

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    expect(textarea.value).toBe("First historical prompt");

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(textarea.value).toBe("Second historical prompt");

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(textarea.value).toBe("");

    // Non-empty draft is never overwritten by ArrowUp
    await act(async () => {
      composerDrafts.getState().update(draftKeyFor(DESKTOP_LOCAL, sessionId), "Unsent work");
    });
    textarea.setSelectionRange(0, 0);
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    expect(textarea.value).toBe("Unsent work");

    // 2. Conflict-free `mod-enter` send key mode
    await act(async () => {
      setComposerSendKey("mod-enter");
      composerDrafts.getState().update(draftKeyFor(DESKTOP_LOCAL, sessionId), "Queued follow-up");
    });

    // Plain Enter does NOT send in mod-enter mode (inserts newline instead)
    const plainEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => {
      textarea.dispatchEvent(plainEnter);
    });
    expect(plainEnter.defaultPrevented).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();

    // Mod+Enter sends / queues (`now: false`)
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0]![2]).toMatchObject({ now: false });

    // Shift+Mod+Enter interrupts / steers immediately (`now: true`, `steer: true`)
    await act(async () => {
      composerDrafts.getState().update(draftKeyFor(DESKTOP_LOCAL, sessionId), "Urgent steer");
    });
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy.mock.calls[1]![2]).toMatchObject({ now: true, steer: true });

    // 3. Full-canvas file drop overlay shows on dragenter and attaches dropped file once
    const workspace = container.querySelector<HTMLDivElement>(".ls-session-workspace")!;
    const sampleFile = new File(["console.log('hi');"], "notes.txt", { type: "text/plain" });
    const dragEnterEvent = new Event("dragenter", { bubbles: true, cancelable: true });
    Object.defineProperty(dragEnterEvent, "dataTransfer", {
      value: { types: ["Files"], files: [sampleFile] },
    });
    await act(async () => {
      workspace.dispatchEvent(dragEnterEvent);
    });
    expect(container.querySelector(".ls-session-drop-overlay")).not.toBeNull();

    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: { types: ["Files"], files: [sampleFile] },
    });
    await act(async () => {
      workspace.dispatchEvent(dropEvent);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.querySelector(".ls-session-drop-overlay")).toBeNull();
    const attachmentPills = container.querySelectorAll(".ls-attachment-pill");
    expect(attachmentPills).toHaveLength(1);
    expect(attachmentPills[0]?.textContent).toContain("notes.txt");
  });

  it("renders selected slash commands (e.g. /swarm via Tab) as atomic inline tags with whole-block Backspace and x removal", async () => {
    const sessionId = "antigravity:slash-tag-1";
    const sendSpy = vi.fn(async () => "started" as const);
    const { connection } = makeMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "antigravity",
            nativeId: "slash-tag-1",
            cwd: "/Users/dev/claude-remote",
            title: "Antigravity Slash Tag Test",
            state: "idle",
            pendingPermissions: 0,
            createdAt: 1000,
            updatedAt: 2000,
            lastSeq: 1,
            archived: false,
          },
        },
        ready: { [sessionId]: true },
        views: {
          [sessionId]: {
            ...emptyView(sessionId),
            commands: [
              { name: "swarm", description: "Launch multi-agent swarm", hint: "<任务描述>" },
              { name: "boost", description: "Deep thinking mode", hint: "<task>" },
            ],
          },
        },
      },
      actions: {
        send: sendSpy as unknown as ClientActions["send"],
      },
    });
    engine.state.setState({
      connection,
      computers: [connection.computer],
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });

    const draftKey = draftKeyFor(DESKTOP_LOCAL, sessionId);
    const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;

    // 1. Type `/sw` -> popup opens -> press Tab -> lifts `/swarm` into an atomic mode tag
    await act(async () => {
      composerDrafts.getState().update(draftKey, "/sw");
    });
    expect(container.querySelector(".ls-composer-popup")).not.toBeNull();

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    const tag = container.querySelector<HTMLButtonElement>('[data-testid="composer-slash-tag"]');
    expect(tag).not.toBeNull();
    expect(tag?.getAttribute("data-command")).toBe("swarm");
    expect(tag?.getAttribute("data-mode")).toBe("true");
    expect(tag?.textContent).toBe("swarm");
    expect(container.querySelector(".ls-composer-cmd-tag__remove")).toBeNull();
    expect(textarea.value).toBe("");
    expect(textarea.placeholder).toBe("任务描述");
    expect(composerDrafts.getState().read(draftKey)).toBe("/swarm ");

    // 2. Typing body appends to `/swarm <body...>` while keeping the atomic token
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea, "优化桌面体验");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(composerDrafts.getState().read(draftKey)).toBe("/swarm 优化桌面体验");
    expect(container.querySelector('[data-testid="composer-slash-tag"]')).not.toBeNull();

    // 3. Pressing Backspace at caret 0 deletes the ENTIRE `/swarm` token atomically while keeping body text
    textarea.setSelectionRange(0, 0);
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="composer-slash-tag"]')).toBeNull();
    expect(textarea.value).toBe("优化桌面体验");
    expect(composerDrafts.getState().read(draftKey)).toBe("优化桌面体验");

    // 4. Re-select `/swarm`, add prompt, and verify clicking the borderless token removes it atomically
    await act(async () => {
      composerDrafts.getState().update(draftKey, "/swarm 重构模块");
    });
    const tokenBtn = container.querySelector<HTMLButtonElement>('[data-testid="composer-slash-tag"]')!;
    expect(tokenBtn).not.toBeNull();
    await act(async () => {
      tokenBtn.click();
    });
    expect(container.querySelector('[data-testid="composer-slash-tag"]')).toBeNull();
    expect(composerDrafts.getState().read(draftKey)).toBe("重构模块");

    // 5. Submitting with active `/swarm` tag sends `/swarm <prompt>` cleanly
    await act(async () => {
      composerDrafts.getState().update(draftKey, "/swarm 端到端验证");
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0]![1]).toEqual([{ type: "text", text: "/swarm 端到端验证" }]);
  });

  it("renders user message images outside and above the text bubble as compact square thumbnails, and omits empty bubble for image-only messages", async () => {
    const sessionId = "codex:user-images-above";
    const tinyPng =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const { connection } = makeMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "codex",
            nativeId: "user-images-above",
            cwd: "/Users/dev/claude-remote",
            title: "User Images Above Bubble",
            state: "idle",
            pendingPermissions: 0,
            createdAt: 1000,
            updatedAt: 2000,
            lastSeq: 2,
            archived: false,
          },
        },
        ready: { [sessionId]: true },
        views: {
          [sessionId]: {
            ...emptyView(sessionId),
            items: [
              {
                kind: "user",
                id: "u-img-text",
                ts: 1500,
                blocks: [
                  { type: "text", text: "看看这两张截图的键盘效果" },
                  { type: "image", mimeType: "image/png", data: tinyPng },
                  { type: "image", mimeType: "image/png", data: tinyPng },
                ],
              },
              {
                kind: "user",
                id: "u-img-only",
                ts: 1600,
                blocks: [{ type: "image", mimeType: "image/png", data: tinyPng }],
              },
            ],
          },
        },
      },
    });
    engine.state.setState({
      connection,
      computers: [connection.computer],
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });

    const userTurns = container.querySelectorAll<HTMLElement>(".ls-turn-user");
    expect(userTurns).toHaveLength(2);

    // 1. Text + 2 images: `.ls-user-images` sits OUTSIDE and BEFORE `.ls-turn-user-bubble`
    const firstTurn = userTurns[0]!;
    const firstImages = firstTurn.querySelector<HTMLElement>(".ls-user-images")!;
    const firstBubble = firstTurn.querySelector<HTMLElement>(".ls-turn-user-bubble")!;
    expect(firstImages).not.toBeNull();
    expect(firstBubble).not.toBeNull();
    expect(firstBubble.contains(firstImages)).toBe(false);
    expect(
      Boolean(
        firstImages.compareDocumentPosition(firstBubble) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(firstImages.querySelectorAll(".ls-user-image-thumb")).toHaveLength(2);

    // 2. Image-only user turn renders `.ls-user-images` without an empty text bubble
    const secondTurn = userTurns[1]!;
    expect(secondTurn.querySelector(".ls-user-images")).not.toBeNull();
    expect(secondTurn.querySelector(".ls-turn-user-bubble")).toBeNull();
  });

  it("renders sent slash commands in user bubbles with the same command token style as ComposerBox while ignoring file paths", async () => {
    expect(parseSentSlashCommand("/swarm 开始抽模块")).toEqual({
      name: "swarm",
      rest: "开始抽模块",
      isMode: true,
    });
    expect(parseSentSlashCommand("/review PR #42")).toEqual({
      name: "review",
      rest: "PR #42",
      isMode: false,
    });
    expect(parseSentSlashCommand("/compact")).toEqual({
      name: "compact",
      rest: "",
      isMode: false,
    });
    expect(parseSentSlashCommand("/Users/dev/app.ts check this")).toBeNull();
    expect(parseSentSlashCommand("/api/v1/healthz")).toBeNull();

    const sessionId = "codex:slash-parity-1";
    const { connection } = makeMockConnection({
      state: {
        sessions: {
          [sessionId]: {
            id: sessionId,
            agent: "codex",
            nativeId: "slash-parity-1",
            cwd: "/Users/dev/claude-remote",
            title: "Slash token parity",
            state: "idle",
            createdAt: 1000,
            updatedAt: 2000,
            lastSeq: 3,
            pendingPermissions: 0,
            archived: false,
          },
        },
        ready: { [sessionId]: true },
        views: {
          [sessionId]: {
            ...emptyView(sessionId),
            items: [
              {
                kind: "user",
                id: "u-swarm",
                ts: 1100,
                blocks: [{ type: "text", text: "/swarm 我觉得可以开始抽模块" }],
              },
              {
                kind: "user",
                id: "u-review",
                ts: 1200,
                blocks: [{ type: "text", text: "/review 请检查这段 diff" }],
              },
              {
                kind: "user",
                id: "u-path",
                ts: 1300,
                blocks: [{ type: "text", text: "/Users/dev/app.ts 这里报错了" }],
              },
            ],
          },
        },
      },
    });
    engine.state.setState({
      connection,
      computers: [connection.computer],
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionWorkspace computerKey={DESKTOP_LOCAL} sessionId={sessionId} />
        </DialogProvider>,
      );
    });

    const userTurns = container.querySelectorAll<HTMLElement>(".ls-turn-user");
    expect(userTurns).toHaveLength(3);

    const swarmTag = userTurns[0]!.querySelector<HTMLElement>('[data-testid="user-turn-slash-tag"]');
    expect(swarmTag).not.toBeNull();
    expect(swarmTag!.dataset.mode).toBe("true");
    expect(swarmTag!.textContent?.trim()).toBe("swarm");
    expect(userTurns[0]!.querySelector(".ls-markdown")?.textContent?.trim()).toBe(
      "我觉得可以开始抽模块",
    );

    const reviewTag = userTurns[1]!.querySelector<HTMLElement>('[data-testid="user-turn-slash-tag"]');
    expect(reviewTag).not.toBeNull();
    expect(reviewTag!.dataset.mode).toBeUndefined();
    expect(reviewTag!.textContent?.trim()).toBe("/review");
    expect(userTurns[1]!.querySelector(".ls-markdown")?.textContent?.trim()).toBe(
      "请检查这段 diff",
    );

    // POSIX path must NOT be parsed into a slash command token
    expect(userTurns[2]!.querySelector('[data-testid="user-turn-slash-tag"]')).toBeNull();
  });

  it("keeps Codex external-lock composer editable by default, degrades to manual Recheck / Fork on lock rejection, and restores composer with draft on Recheck", async () => {
    const sessionId = "codex:locked-recheck-1";
    const draftKey = draftKeyFor(DESKTOP_LOCAL, sessionId);
    const takeoverSpy = vi.fn(async () => {});
    const forkSpy = vi.fn(async () => ({
      id: "codex:forked-1",
      agent: "codex",
      nativeId: "forked-1",
      cwd: "/repo",
      state: "idle" as const,
      pendingPermissions: 0,
      createdAt: 1,
      updatedAt: 1,
      lastSeq: 0,
      archived: false,
    }));
    const sendSpy = vi.fn(
      async (
        _sid: string,
        _blocks: unknown,
        options?: { confirmBeforeShow?: boolean; onExternalLock?: (reason?: string) => void },
      ) => {
        options?.onExternalLock?.("此会话仍由电脑上的 ChatGPT / Codex 桌面端独占打开");
        return "failed" as const;
      },
    );
    const lockedSession: SessionSummary = {
      id: sessionId,
      agent: "codex",
      nativeId: "locked-recheck-1",
      cwd: "/repo",
      state: "idle",
      driver: "desktop",
      pendingPermissions: 0,
      createdAt: 1,
      updatedAt: 1,
      lastSeq: 1,
      archived: false,
    };
    const { connection } = makeMockConnection({
      state: {
        machine: {
          machineId: "local-m4",
          hostname: "M4",
          platform: "darwin",
          hostVersion: "0.10.171",
          protocol: 5,
          capabilities: { externalLockObservation: true },
          agents: [
            {
              id: "codex",
              label: "Codex",
              tier: "multi_client",
              installed: true,
              capabilities: { fork: true },
            },
          ],
        },
        sessions: { [sessionId]: lockedSession },
        ready: { [sessionId]: true },
        views: { [sessionId]: { ...emptyView(sessionId), driver: "desktop" } },
      },
      actions: {
        takeover: takeoverSpy as unknown as ClientActions["takeover"],
        forkSession: forkSpy as unknown as ClientActions["forkSession"],
        send: sendSpy as unknown as ClientActions["send"],
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionComposer
            computerKey={DESKTOP_LOCAL}
            connection={connection}
            session={lockedSession}
            view={connection.store.getState().views[sessionId]!}
          />
        </DialogProvider>,
      );
    });

    // Editable by default — no preemptive Recheck / Fork wall.
    expect(container.querySelector("textarea")).not.toBeNull();
    expect(container.textContent).not.toContain("重新检测");
    expect(container.textContent).not.toContain("Recheck");

    // Type draft and submit -> rejected by external lock -> keeps draft intact and degrades to Recheck / Fork banner.
    composerDrafts.getState().update(draftKey, "check writer lock");
    await act(async () => {});
    const sendBtn = container.querySelector<HTMLButtonElement>(".ls-composer-send-btn")!;
    await act(async () => {
      sendBtn.click();
    });
    expect(sendSpy).toHaveBeenCalledWith(
      sessionId,
      expect.any(Array),
      expect.objectContaining({ confirmBeforeShow: true, onExternalLock: expect.any(Function) }),
    );
    expect(composerDrafts.getState().read(draftKey)).toBe("check writer lock");

    const recheckBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.includes("重新检测") || b.textContent?.includes("Recheck"),
    );
    expect(recheckBtn).toBeDefined();
    await act(async () => {
      recheckBtn!.click();
    });
    expect(takeoverSpy).toHaveBeenCalledWith(sessionId);
    // Manual Recheck succeeded -> composer returns immediately with draft still intact for manual Send.
    expect(container.querySelector("textarea")).not.toBeNull();
    expect(composerDrafts.getState().read(draftKey)).toBe("check writer lock");
    composerDrafts.getState().update(draftKey, "");
  });

  it("clears composer text and image attachments immediately on Enter while upload is in flight without duplicating in queue bar", async () => {
    const sessionId = "codex:instant-img-send";
    const draftKey = draftKeyFor(DESKTOP_LOCAL, sessionId);
    let resolveUpload!: (value: { path: string; size: number }) => void;
    const uploadPromise = new Promise<{ path: string; size: number }>((resolve) => {
      resolveUpload = resolve;
    });

    const runningSession: SessionSummary = {
      id: sessionId,
      agent: "codex",
      nativeId: "instant-img-send",
      cwd: "/repo",
      state: "running",
      pendingPermissions: 0,
      createdAt: 1,
      updatedAt: 1,
      lastSeq: 1,
      archived: false,
    };

    let resolveSend!: (value: "queued") => void;
    const sendPromise = new Promise<"queued">((resolve) => {
      resolveSend = resolve;
    });
    const sendSpy = vi.fn(() => sendPromise);
    const { connection } = makeMockConnection({
      state: {
        machine: {
          machineId: "local-m4",
          hostname: "M4",
          platform: "darwin",
          hostVersion: "0.10.171",
          protocol: 5,
          agents: [
            {
              id: "codex",
              label: "Codex",
              tier: "multi_client",
              installed: true,
              capabilities: { images: false, steer: true },
            },
          ],
        },
        sessions: { [sessionId]: runningSession },
        ready: { [sessionId]: true },
        views: { [sessionId]: { ...emptyView(sessionId), state: "running", turnActive: true } },
      },
      actions: {
        send: sendSpy as unknown as ClientActions["send"],
      },
    });
    const origCall = connection.link.call;
    connection.link.call = vi.fn(async (method: string, params: unknown) => {
      if (method === "fs.upload") return uploadPromise;
      return origCall(method as never, params as never);
    }) as typeof connection.link.call;

    const prevCreateObjectUrl = URL.createObjectURL;
    const prevRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-img");
    URL.revokeObjectURL = vi.fn();

    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <SessionComposer
              computerKey={DESKTOP_LOCAL}
              connection={connection}
              session={runningSession}
              view={connection.store.getState().views[sessionId]!}
            />
          </DialogProvider>,
        );
      });

      // Attach a PNG image via file input
      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      expect(fileInput).not.toBeNull();
      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const pngFile = new File([pngBytes], "screenshot.png", { type: "image/png" });
      Object.defineProperty(pngFile, "arrayBuffer", {
        value: async () => pngBytes.buffer.slice(0),
        configurable: true,
      });
      await act(async () => {
        Object.defineProperty(fileInput, "files", { value: [pngFile], configurable: true });
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });

      act(() => {
        composerDrafts.getState().update(draftKey, "帮我看下这张截图");
      });

      const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;
      expect(textarea.value).toBe("帮我看下这张截图");
      expect(container.querySelectorAll(".ls-composer-attachments .ls-composer-attachment-chip").length + container.querySelectorAll(".ls-composer-attachments img").length).toBeGreaterThan(0);

      // Press Enter while fs.upload is still pending: composer MUST clear immediately!
      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await Promise.resolve();
      });

      // Composer is immediately cleared — never duplicated alongside the queue bar
      expect(composerDrafts.getState().read(draftKey)).toBe("");
      expect(textarea.value).toBe("");
      expect(container.querySelector(".ls-composer-attachments")).toBeNull();
      // Queue bar immediately shows the pending item once
      const queueRows = container.querySelectorAll(".ls-composer-queue-row");
      expect(queueRows).toHaveLength(1);
      expect(queueRows[0]!.textContent).toContain("帮我看下这张截图");

      // Resolve upload -> store.send is called while composer remains empty
      await act(async () => {
        resolveUpload({ path: "/repo/.linkshell/uploads/screenshot.png", size: pngBytes.length });
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(composerDrafts.getState().read(draftKey)).toBe("");

      // Resolve send RPC cleanly
      await act(async () => {
        resolveSend("queued");
        await Promise.resolve();
      });
      expect(composerDrafts.getState().read(draftKey)).toBe("");
    } finally {
      URL.createObjectURL = prevCreateObjectUrl;
      URL.revokeObjectURL = prevRevokeObjectUrl;
    }
  });

  it("preserves NewSessionWorkspace text, pasted/attached images, selected directory, and worktree toggle across unmounts", async () => {
    makeMockConnection({
      state: {
        machine: {
          machineId: "local-m4",
          hostname: "M4",
          platform: "darwin",
          home: "/Users/dev",
          hostVersion: "0.10.171",
          protocol: 5,
          agents: [
            {
              id: "codex",
              label: "Codex",
              tier: "multi_client",
              installed: true,
              capabilities: { images: true },
            },
          ],
        },
      },
    });

    const prevCreateObjectUrl = URL.createObjectURL;
    const prevRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:persist-img-1");
    URL.revokeObjectURL = vi.fn();

    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <NewSessionWorkspace computerKey={DESKTOP_LOCAL} />
          </DialogProvider>,
        );
      });

      const draftKey = draftKeyFor(DESKTOP_LOCAL, "new");
      const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;
      act(() => {
        composerDrafts.getState().update(draftKey, "帮我重构这个模块并附带截图");
      });

      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const pngFile = new File([pngBytes], "ui-bug.png", { type: "image/png" });
      await act(async () => {
        Object.defineProperty(fileInput, "files", { value: [pngFile], configurable: true });
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });

      // Pick a recent project folder & toggle Worktree on
      const recentBtn = [...container.querySelectorAll<HTMLButtonElement>(".ls-start-recent-chip")].find(
        (b) => b.textContent?.includes("bidai-expo"),
      );
      expect(recentBtn).toBeDefined();
      await act(async () => {
        recentBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const worktreeBtn = container.querySelector<HTMLButtonElement>(".ls-start-worktree-chip");
      expect(worktreeBtn).not.toBeNull();
      await act(async () => {
        worktreeBtn!.click();
      });
      expect(worktreeBtn!.getAttribute("aria-pressed")).toBe("true");
      expect(textarea.value).toBe("帮我重构这个模块并附带截图");
      expect(container.querySelectorAll(".ls-composer-attachments img")).toHaveLength(1);

      // Navigate away (unmount NewSessionWorkspace completely)
      await act(async () => {
        root.render(<div />);
      });
      // Preview URL MUST NOT be revoked while retained in composerAttachments store
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:persist-img-1");

      // Navigate back to NewSessionWorkspace
      await act(async () => {
        root.render(
          <DialogProvider>
            <NewSessionWorkspace computerKey={DESKTOP_LOCAL} />
          </DialogProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      const restoredTextarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;
      expect(restoredTextarea.value).toBe("帮我重构这个模块并附带截图");
      expect(container.querySelectorAll(".ls-composer-attachments img")).toHaveLength(1);
      expect(container.querySelector(".ls-start-context-name")?.textContent).toBe("bidai-expo");
      expect(
        container.querySelector<HTMLButtonElement>(".ls-start-worktree-chip")?.getAttribute("aria-pressed"),
      ).toBe("true");
    } finally {
      URL.createObjectURL = prevCreateObjectUrl;
      URL.revokeObjectURL = prevRevokeObjectUrl;
    }
  });

  it("supports real pointer dragging, keyboard arrows, and inline model switching in ComposerEffortPicker", () => {
    const onSelect = vi.fn();
    const onSelectModel = vi.fn();
    const option = {
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "effort" as const,
      current: "low",
      values: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Max" },
      ],
    };

    act(() => {
      root.render(
        <ComposerEffortPicker
          agent="codex"
          menuClassName="composer-chip-menu"
          option={option}
          locale="zh"
          modelSwitch={{
            heading: "选择模型",
            currentValue: "gpt-5.4",
            currentLabel: "GPT-5.4",
            defaultBadgeLabel: "默认",
            optionClassName: "composer-chip-option",
            entries: [
              { value: "gpt-5.3", label: "GPT-5.3" },
              { value: "gpt-5.4", label: "GPT-5.4" },
            ],
            onSelect: onSelectModel,
          }}
          onSelect={onSelect}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button[data-category="effort"]')!;
    act(() => {
      trigger.click();
    });

    const slider = document.querySelector<HTMLDivElement>(".ls-effort-slider")!;
    expect(slider).not.toBeNull();
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 244,
      width: 244,
      top: 0,
      bottom: 36,
      height: 36,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    const makePointer = (type: string, clientX: number) =>
      new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX }) as PointerEvent;

    act(() => {
      slider.dispatchEvent(makePointer("pointerdown", 24));
    });
    expect(slider.dataset.dragging).toBe("true");

    act(() => {
      slider.dispatchEvent(makePointer("pointermove", 226));
    });
    expect(document.querySelector(".ls-effort-card__value")?.textContent).toBe("超高");

    act(() => {
      slider.dispatchEvent(makePointer("pointerup", 226));
    });
    expect(slider.dataset.dragging).toBeUndefined();
    expect(onSelect).toHaveBeenCalledWith("xhigh");
    // Optimistic state holds the dragged stop with zero rubber-band snap-back while RPC is in flight
    expect(slider.getAttribute("aria-valuenow")).toBe("3");
    expect(document.querySelector(".ls-effort-card__value")?.textContent).toBe("超高");

    // Keyboard arrow support steps cleanly from the optimistic stop
    act(() => {
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(onSelect).toHaveBeenCalledWith("high");

    // Clicking the model name link switches into the inline Model List view inside the same popover
    const modelSwitchBtn = document.querySelector<HTMLButtonElement>(".ls-effort-card__model-btn")!;
    expect(modelSwitchBtn).not.toBeNull();
    act(() => {
      modelSwitchBtn.click();
    });
    const modelRows = document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
    expect(modelRows).toHaveLength(2);
    act(() => {
      modelRows[0]!.click();
    });
    expect(onSelectModel).toHaveBeenCalledWith("gpt-5.3");
  });

  it("unifies Model + Effort into one Codex-style control with MorphingLabel width transition and keeps E2E model menu hooks intact", () => {
    const onSelectModel = vi.fn();
    const onSelectEffort = vi.fn();
    const onSelectFast = vi.fn();
    const effortOption = {
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "effort" as const,
      current: "high",
      values: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Max" },
      ],
    };
    const fastToggle = {
      id: "service_tier",
      name: "Fast",
      category: "other" as const,
      current: "default",
      values: [
        { value: "default", name: "Standard" },
        { value: "fast", name: "Fast" },
      ],
    };

    act(() => {
      root.render(
        <ComposerModelPicker
          agent="codex"
          menuClassName="composer-chip-menu"
          optionClassName="composer-chip-option"
          triggerClassName="composer-chip ls-composer-chip"
          triggerAriaLabel="模型"
          dataCategory="model"
          heading="模型"
          currentValue="gpt-5.4"
          currentLabel="GPT-5.4"
          defaultBadgeLabel="默认"
          entries={[
            { value: "gpt-5.3", label: "GPT-5.3" },
            { value: "gpt-5.4", label: "GPT-5.4", isDefault: true },
          ]}
          effort={{
            option: effortOption,
            locale: "zh",
            fastToggle,
            onSelectFastValue: onSelectFast,
            onSelect: onSelectEffort,
          }}
          onSelect={onSelectModel}
        />,
      );
    });

    // Single combined chip carries both model name and morphing effort label
    const trigger = container.querySelector<HTMLButtonElement>(
      'button.composer-chip[data-category="model"]',
    )!;
    expect(trigger).not.toBeNull();
    expect(trigger.dataset.hasEffort).toBe("true");
    expect(trigger.textContent).toContain("GPT-5.4");
    expect(trigger.querySelector(".ls-composer-chip__effort")?.textContent).toBe("高");
    expect(container.querySelector('button[data-category="effort"]')).toBeNull();

    // Clicking opens ONE popover with BOTH model radio rows and draggable effort slider
    act(() => {
      trigger.click();
    });
    const popover = document.querySelector<HTMLElement>('.composer-chip-menu[data-state="open"]')!;
    expect(popover).not.toBeNull();
    const modelRows = popover.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
    expect(modelRows).toHaveLength(2);
    expect(modelRows[1]!.getAttribute("aria-checked")).toBe("true");

    const slider = popover.querySelector<HTMLDivElement>(".ls-effort-slider")!;
    expect(slider).not.toBeNull();
    expect(popover.querySelector(".ls-effort-section__value")?.textContent).toBe("高");

    // Stepping effort from 高 (1 char) -> 超高 (2 chars) updates both popover & trigger smoothly without closing
    act(() => {
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(onSelectEffort).toHaveBeenCalledWith("xhigh");
    expect(popover.querySelector(".ls-effort-section__value")?.textContent).toBe("超高");
    expect(trigger.querySelector(".ls-composer-chip__effort")?.textContent).toBe("超高");
    expect(document.querySelector('.composer-chip-menu[data-state="open"]')).not.toBeNull();

    // Selecting a model invokes onSelectModel and closes the popover (E2E contract)
    act(() => {
      modelRows[0]!.click();
    });
    expect(onSelectModel).toHaveBeenCalledWith("gpt-5.3");
    expect(document.querySelector('.composer-chip-menu[data-state="open"]')).toBeNull();

    // CSS guard: MorphingLabel animates inline-size smoothly with reduced-motion fallback
    const css = readStyles("session");
    expect(css).toContain(".ls-morph-label[data-ready=\"true\"]");
    expect(css).toContain("transition: inline-size var(--ls-dur-base) var(--ls-ease-snappy)");
  });

  it("groups multi-variant Antigravity models into family rows with vendor marks, variant submenu flyout, and usage quota card", () => {
    const onSelectModel = vi.fn();
    const now = Date.now();
    const entries = [
      { value: "MODEL_NEON_LOW", label: "Gemini Neon (Low)", badge: "New" },
      { value: "MODEL_NEON_MEDIUM", label: "Gemini Neon (Medium)", badge: "New" },
      { value: "MODEL_NEON_HIGH", label: "Gemini Neon (High)", badge: "New" },
      { value: "MODEL_NEON_XHIGH", label: "Gemini Neon (XHigh)", badge: "New" },
      { value: "MODEL_ORCH_NEON", label: "Orchestrator (Neon)", description: "New" },
      { value: "MODEL_ORCH_CARBON", label: "Orchestrator (Carbon)", description: "New" },
      { value: "MODEL_CLAUDE_OPUS_LOW", label: "Claude Opus 5.5 (Low)" },
      { value: "MODEL_CLAUDE_OPUS_MEDIUM", label: "Claude Opus 5.5 (Medium)" },
      { value: "MODEL_CLAUDE_OPUS_HIGH", label: "Claude Opus 5.5 (High)" },
    ];
    const quotas = [
      {
        label: "Gemini Models",
        windows: [
          { label: "Weekly limit", remainingFraction: 0.65, resetAt: now + 5 * 24 * 3_600_000 },
          { label: "5h limit", remainingFraction: 0.88, resetAt: now + 46 * 60_000 },
        ],
      },
      {
        label: "Claude and GPT models",
        windows: [
          { label: "Weekly limit", remainingFraction: 0.03, resetAt: now + 4 * 24 * 3_600_000 },
          { label: "5h limit", remainingFraction: 1, resetAt: now + 5 * 3_600_000 },
        ],
      },
    ];

    act(() => {
      root.render(
        <ComposerModelPicker
          agent="antigravity"
          locale="zh"
          menuClassName="composer-chip-menu"
          optionClassName="composer-chip-option"
          triggerClassName="composer-chip ls-composer-chip"
          triggerAriaLabel="模型"
          dataCategory="model"
          heading="模型"
          currentValue="MODEL_NEON_XHIGH"
          currentLabel="Gemini Neon (XHigh)"
          defaultBadgeLabel="默认"
          entries={entries}
          quotas={quotas}
          onSelect={onSelectModel}
        />,
      );
    });

    // Trigger shows Gemini sparkle mark + clean family name + inline localized effort ("极高")
    const trigger = container.querySelector<HTMLButtonElement>(
      'button.composer-chip[data-category="model"]',
    )!;
    expect(trigger.querySelector('[data-model-vendor="gemini"]')).not.toBeNull();
    expect(trigger.textContent).toContain("Gemini Neon");
    expect(trigger.querySelector(".ls-composer-chip__effort")?.textContent).toBe("极高");
    expect(trigger.textContent).not.toContain("(XHigh)");

    // Open menu: 9 flat entries collapse into 3 clean family rows
    act(() => {
      trigger.click();
    });
    const popover = document.querySelector<HTMLElement>('.composer-chip-menu[data-state="open"]')!;
    const familyRows = [...popover.querySelectorAll<HTMLButtonElement>(".ls-picker-row--model")];
    expect(familyRows).toHaveLength(3);
    expect(familyRows[0]!.querySelector('[data-model-vendor="gemini"]')).not.toBeNull();
    expect(familyRows[0]!.querySelector(".ls-picker-pill")?.textContent).toBe("新");
    expect(familyRows[0]!.querySelector(".ls-picker-row__variant")?.textContent).toBe("极高");
    expect(familyRows[1]!.querySelector('[data-model-vendor="orchestrator"]')).not.toBeNull();
    expect(familyRows[1]!.querySelector(".ls-picker-pill")?.textContent).toBe("新功能");
    expect(familyRows[2]!.querySelector('[data-model-vendor="claude"]')).not.toBeNull();
    expect(familyRows[2]!.querySelector(".ls-picker-row__variant")?.textContent).toBe("中");

    // Clicking Claude family row opens the right-side variant submenu; picking "高" selects MODEL_CLAUDE_OPUS_HIGH
    act(() => {
      familyRows[2]!.click();
    });
    const variantRows = [
      ...popover.querySelectorAll<HTMLButtonElement>(".ls-picker-flyout--variants [role='menuitemradio']"),
    ];
    expect(variantRows.map((b) => b.textContent)).toEqual(["低", "中", "高"]);

    // Opening "查看用量" displays the floating quota card with remaining % and low-quota warning
    const quotaBtn = popover.querySelector<HTMLButtonElement>(".ls-picker-quota-trigger")!;
    expect(quotaBtn.textContent).toContain("查看用量");
    act(() => {
      quotaBtn.click();
    });
    const quotaCard = popover.querySelector<HTMLElement>(".ls-quota-flyout")!;
    expect(quotaCard).not.toBeNull();
    expect(quotaCard.textContent).toContain("Gemini Models");
    expect(quotaCard.textContent).toContain("剩余 65%");
    expect(quotaCard.textContent).toContain("Claude and GPT models");
    expect(quotaCard.querySelector('.ls-quota-row__pct[data-tone="danger"]')?.textContent).toBe("剩余 3%");

    // Re-open Claude submenu and pick "高"
    act(() => {
      familyRows[2]!.click();
    });
    const claudeHigh = popover.querySelectorAll<HTMLButtonElement>(
      ".ls-picker-flyout--variants [role='menuitemradio']",
    )[2]!;
    act(() => {
      claudeHigh.click();
    });
    expect(onSelectModel).toHaveBeenCalledWith("MODEL_CLAUDE_OPUS_HIGH");
    expect(document.querySelector('.composer-chip-menu[data-state="open"]')).toBeNull();
  });

  it("shows inline cached and not-running refresh chips right at the model position with zero toasts or alerts", async () => {
    const now = Date.now();
    const cachedModelsPayload: MethodResult<"agents.models"> = {
      current: "MODEL_NEON_XHIGH",
      models: [
        { value: "MODEL_NEON_XHIGH", name: "Gemini Neon (XHigh)", badge: "New" },
        { value: "MODEL_NEON_HIGH", name: "Gemini Neon (High)", badge: "New" },
      ],
      quotas: [
        {
          label: "Gemini Models",
          windows: [{ label: "Weekly limit", remainingFraction: 0.65, resetAt: now + 3 * 86_400_000 }],
        },
      ],
      cached: true,
      cachedAt: now - 5 * 60_000,
      canLaunch: true,
    };
    const liveModelsPayload: MethodResult<"agents.models"> = {
      ...cachedModelsPayload,
      cached: undefined,
      cachedAt: undefined,
      canLaunch: undefined,
    };

    let resolveRefresh: ((value: MethodResult<"agents.models">) => void) | undefined;
    const agentModelsSpy = vi.fn(
      (_agent: string, _cwd?: string, _model?: string, refresh?: boolean) => {
        if (refresh) {
          return new Promise<MethodResult<"agents.models">>((resolve) => {
            resolveRefresh = resolve;
          });
        }
        return Promise.resolve<MethodResult<"agents.models">>({
          models: [],
          cached: true,
          canLaunch: true,
        });
      },
    );

    makeMockConnection({
      state: {
        machine: {
          machineId: "machine-agy-1",
          name: "MacBook Pro",
          platform: "darwin",
          home: "/Users/dev",
          agents: [
            { id: "antigravity", label: "Antigravity", installed: true, tier: "remote" },
          ],
        } as ClientState["machine"],
      },
      actions: {
        agentModels: agentModelsSpy,
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <NewSessionWorkspace computerKey={DESKTOP_LOCAL} initialCwd="/Users/dev/claude-remote" />
        </DialogProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    // 1. Cold start without cache: inline chip appears right at the model position (no toast, no alert).
    expect(toastStore.getState().toasts).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    const coldBtn = container.querySelector<HTMLButtonElement>(".ls-composer-chip--cached")!;
    expect(coldBtn).not.toBeNull();
    expect(coldBtn.textContent).toContain("Not running · Fetch");

    // 2. Clicking the inline chip triggers explicit `refresh: true` and shows inline fetching state.
    act(() => {
      coldBtn.click();
    });
    expect(agentModelsSpy).toHaveBeenLastCalledWith(
      "antigravity",
      "/Users/dev/claude-remote",
      undefined,
      true,
    );
    expect(container.querySelector(".ls-composer-chip--cached")?.textContent).toContain("Fetching models");

    // 3. Resolving with cached models + quotas renders the model picker AND inline `Cached` chip.
    await act(async () => {
      resolveRefresh?.(cachedModelsPayload);
      await Promise.resolve();
    });
    expect(toastStore.getState().toasts).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    const modelTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="选择模型"]')!;
    expect(modelTrigger).not.toBeNull();
    const cachedChip = container.querySelector<HTMLButtonElement>(".ls-composer-chip--cached")!;
    expect(cachedChip).not.toBeNull();
    expect(cachedChip.textContent).toContain("Cached");

    // 4. Opening the model picker displays inline cached refresh in header & cached age in quota flyout.
    act(() => {
      modelTrigger.click();
    });
    const popover = document.querySelector<HTMLElement>('.new-session-menu[data-state="open"]')!;
    expect(popover.querySelector(".ls-picker-header__refresh")?.textContent).toContain("Cached · Refresh");
    act(() => {
      popover.querySelector<HTMLButtonElement>(".ls-picker-quota-trigger")!.click();
    });
    expect(popover.querySelector(".ls-quota-flyout__meta")?.textContent).toContain("Cached · 5m ago");

    // 5. Clicking the inline `Cached` chip re-fetches with `refresh: true`; live response clears the chip.
    act(() => {
      cachedChip.click();
    });
    await act(async () => {
      resolveRefresh?.(liveModelsPayload);
      await Promise.resolve();
    });
    expect(container.querySelector(".ls-composer-chip--cached")).toBeNull();
    expect(toastStore.getState().toasts).toHaveLength(0);
  });

  it("shows inline cached refresh chip in SessionComposer for Antigravity sessions and clears it after live refresh", async () => {
    const now = Date.now();
    let callCount = 0;
    const agentModelsSpy = vi.fn(
      async (
        _agent: string,
        _cwd?: string,
        _model?: string,
        refresh?: boolean,
      ): Promise<MethodResult<"agents.models">> => {
        callCount += 1;
        if (refresh) {
          return {
            current: "MODEL_NEON_XHIGH",
            models: [
              { value: "MODEL_NEON_XHIGH", name: "Gemini Neon (XHigh)" },
              { value: "MODEL_NEON_HIGH", name: "Gemini Neon (High)" },
            ],
            quotas: [
              {
                label: "Gemini Models",
                windows: [{ label: "Weekly limit", remainingFraction: 0.9 }],
              },
            ],
          };
        }
        return {
          current: "MODEL_NEON_XHIGH",
          models: [
            { value: "MODEL_NEON_XHIGH", name: "Gemini Neon (XHigh)" },
            { value: "MODEL_NEON_HIGH", name: "Gemini Neon (High)" },
          ],
          quotas: [
            {
              label: "Gemini Models",
              windows: [{ label: "Weekly limit", remainingFraction: 0.65 }],
            },
          ],
          cached: true,
          cachedAt: now - 3 * 60_000,
          canLaunch: true,
        };
      },
    );

    const agySession: SessionSummary = {
      id: "antigravity:s1",
      agent: "antigravity",
      nativeId: "s1",
      cwd: "/Users/dev/claude-remote",
      title: "Antigravity Session",
      model: "Gemini Neon (XHigh)",
      state: "idle",
      pendingPermissions: 0,
      createdAt: 1000,
      updatedAt: 2000,
      lastSeq: 1,
      archived: false,
    };

    const { connection } = makeMockConnection({
      state: {
        sessions: { [agySession.id]: agySession },
        views: { [agySession.id]: emptyView(agySession.id) },
      },
      actions: {
        agentModels: agentModelsSpy,
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionComposer connection={connection} session={agySession} />
        </DialogProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(callCount).toBeGreaterThanOrEqual(1);
    expect(toastStore.getState().toasts).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')).toBeNull();

    const cachedChip = container.querySelector<HTMLButtonElement>(".ls-composer-chip--cached")!;
    expect(cachedChip).not.toBeNull();
    expect(cachedChip.textContent).toContain("Cached");

    await act(async () => {
      cachedChip.click();
      await Promise.resolve();
    });
    expect(agentModelsSpy).toHaveBeenLastCalledWith(
      "antigravity",
      "/Users/dev/claude-remote",
      undefined,
      true,
    );
    expect(container.querySelector(".ls-composer-chip--cached")).toBeNull();
    expect(toastStore.getState().toasts).toHaveLength(0);
  });
});
