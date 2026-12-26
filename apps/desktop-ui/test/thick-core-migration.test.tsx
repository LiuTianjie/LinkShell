import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import {
  FileChangedWhileReadingError,
  MCP_APP_PROTOCOL,
  appendFileChunk,
  createClientStore,
  formatConfigOptionLabel,
  type ClientActions,
  type ClientSnapshot,
  type ClientState,
  type ClientStore,
  type HostLink,
  type HostStreams,
  type OutboxItem,
  type SessionView,
} from "@linkshell/client-core";
import {
  RpcError,
  type ContentBlock,
  type SessionConfigOption,
  type SessionSummary,
  type WorktreeEntry,
} from "@linkshell/wire";
import { DESKTOP_NATIVE_SCREEN_EVENT, DESKTOP_LOCAL } from "../src/bridge/desktop-bridge";
import { formatOptionValueName, modelName } from "../src/core/agent-models";
import { attentionEvents, attentionPhase, attentionPhases } from "../src/core/attention";
import * as composerDraft from "../src/core/composer-draft";
import type { Computer, Connection, SessionSubscriptions } from "../src/core/connections";
import { engine } from "../src/core/engine";
import { I18nProvider, setDesktopLocalePreference } from "../src/core/i18n";
import { AppBridge } from "../src/core/mcp-bridge";
import { routerStore } from "../src/core/router-store";
import { nativeSessionPolicy, SCREEN_IDLE, SCREEN_TAKEN } from "../src/core/screen-client";
import {
  confirmAndDeleteSession,
  describeActionError as describeCoreActionError,
  type SessionActionDialogs,
} from "../src/core/session-actions";
import {
  STORAGE_KEYS,
  resetDesktopStorageForTests,
  saveLocal,
} from "../src/core/storage";
import {
  clearDesktopStorePersistence,
  createDesktopStorePersistence,
  createIndexedDbSnapshotStorage,
  resetDesktopStorePersistenceForTests,
} from "../src/core/store-persistence";
import { ChangesPanel } from "../src/features/inspector/ChangesPanel";
import { FileViewerTabPanel } from "../src/features/inspector/FileViewerTabPanel";
import {
  getTerminalStageController,
  resetTerminalStagesForTests,
} from "../src/features/inspector/terminal-runtime";
import { NativeMetalStage } from "../src/features/remote/NativeMetalStage";
import { NewSessionWorkspace } from "../src/features/session/NewSessionWorkspace";
import { SessionComposer } from "../src/features/session/SessionComposer";
import { TimelineView } from "../src/features/session/TimelineView";
import {
  buildPromptContentBlocks,
  configOptionDisplayLabel,
  configValueDisplayName,
  describeActionError,
  prepareComposerAttachment,
  restoreComposerDraftFromBlocks,
} from "../src/features/session/session-helpers";
import { WorkspaceTopBar } from "../src/features/shell/WorkspaceTopBar";
import { DialogProvider } from "../src/primitives";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function flushAsync(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeComputer(key = DESKTOP_LOCAL, name = "Studio-Mac"): Computer {
  return {
    key,
    gateway: key === DESKTOP_LOCAL ? DESKTOP_LOCAL : "wss://gateway.itool.tech",
    machine: {
      id: "mach-1",
      name,
      platform: "darwin",
      online: true,
      via: "account",
    },
  };
}

function makeSession(id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agent: "codex",
    cwd: "/Users/dev/project",
    title: `Session ${id}`,
    state: "idle",
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  } as SessionSummary;
}

function makeView(sessionId: string, patch: Partial<SessionView> = {}): SessionView {
  return {
    sessionId,
    items: [],
    permissions: [],
    commands: [],
    config: [],
    ...patch,
  } as unknown as SessionView;
}

function createFakeIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>();
  const fakeIdb = {
    open(name: string) {
      const request: {
        result?: unknown;
        onupgradeneeded?: () => void;
        onsuccess?: () => void;
        onerror?: () => void;
      } = {};
      queueMicrotask(() => {
        const dbData = stores.get(name) ?? new Map<string, unknown>();
        stores.set(name, dbData);
        const storeNames = new Set<string>();
        const db = {
          objectStoreNames: {
            contains: (storeName: string) => storeNames.has(storeName),
          },
          createObjectStore: (storeName: string) => {
            storeNames.add(storeName);
            return {};
          },
          close: () => {},
          transaction: (_storeName: string, _mode: string) => {
            const tx: {
              oncomplete?: () => void;
              onerror?: () => void;
              onabort?: () => void;
              objectStore: () => {
                get: (key: string) => { result?: unknown; onsuccess?: () => void; onerror?: () => void };
                put: (value: unknown, key: string) => void;
                delete: (key: string) => void;
              };
            } = {
              objectStore: () => ({
                get: (key: string) => {
                  const getReq: { result?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
                  queueMicrotask(() => {
                    getReq.result = dbData.get(key);
                    getReq.onsuccess?.();
                  });
                  return getReq;
                },
                put: (value: unknown, key: string) => {
                  dbData.set(key, value);
                  queueMicrotask(() => tx.oncomplete?.());
                },
                delete: (key: string) => {
                  dbData.delete(key);
                  queueMicrotask(() => tx.oncomplete?.());
                },
              }),
            };
            return tx;
          },
        };
        request.result = db;
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
  return { fakeIdb, stores };
}

describe("Deliverable 1: Durable outbox & snapshot persistence (store-persistence.ts)", () => {
  beforeEach(() => {
    resetDesktopStorageForTests();
    resetDesktopStorePersistenceForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetDesktopStorePersistenceForTests();
  });

  it("removes dead readPersistedOutbox / savePersistedOutbox exports from composer-draft.ts", () => {
    expect("readPersistedOutbox" in composerDraft).toBe(false);
    expect("savePersistedOutbox" in composerDraft).toBe(false);
  });

  it("migrates legacy { id, blocks } outbox entries and persists canonical OutboxItems", () => {
    const computerKey = "ws://127.0.0.1:7878";
    saveLocal(STORAGE_KEYS.outbox(computerKey), [
      {
        id: "legacy-msg-1",
        sessionId: "sess-1",
        blocks: [{ type: "text", text: "legacy pending" }],
        createdAt: 1000,
      },
    ]);

    const persistence = createDesktopStorePersistence(computerKey);
    const loaded = persistence.outboxStorage?.load(persistence.outboxKey!);
    expect(loaded).toEqual([
      {
        clientMessageId: "legacy-msg-1",
        sessionId: "sess-1",
        content: [{ type: "text", text: "legacy pending" }],
        createdAt: 1000,
      },
    ]);

    const nextItems: OutboxItem[] = [
      {
        clientMessageId: "msg-2",
        sessionId: "sess-1",
        content: [{ type: "text", text: "durable item" }],
        createdAt: 2000, localAfterId: "previous-turn", localAfterSeq: 12,
      },
    ];
    persistence.outboxStorage?.save(persistence.outboxKey!, nextItems);
    expect(persistence.outboxStorage?.load(persistence.outboxKey!)).toEqual(nextItems);
  });

  it("persists snapshots via IndexedDB and clears them cleanly", async () => {
    const { fakeIdb, stores } = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fakeIdb);

    const snapshot: ClientSnapshot = {
      savedAt: 12345,
      sessions: [makeSession("sess-snap")],
      projects: [],
      views: [],
    };
    const storage = createIndexedDbSnapshotStorage("test.snapshots.db");
    storage.save("comp-a", snapshot);
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Clear in-memory mirror so load must read from IndexedDB.
    resetDesktopStorePersistenceForTests();
    const freshStorage = createIndexedDbSnapshotStorage("test.snapshots.db");
    const restored = await freshStorage.load("comp-a");
    expect(restored).toEqual(snapshot);
    expect(stores.get("test.snapshots.db")?.has("comp-a")).toBe(true);

    freshStorage.clear("comp-a");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stores.get("test.snapshots.db")?.has("comp-a")).toBe(false);
    expect(await freshStorage.load("comp-a")).toBeUndefined();
  });

  it("plugs cleanly into createClientStore and hydrates persisted outbox + clears persistence", async () => {
    const computerKey = "comp-durable";
    const persistence = createDesktopStorePersistence(computerKey);
    persistence.outboxStorage?.save(computerKey, [
      {
        clientMessageId: "hydrated-1",
        sessionId: "sess-h",
        content: [{ type: "text", text: "retry me" }],
        createdAt: 42,
      },
    ]);

    const link = {
      status: "offline",
      call: vi.fn(async () => ({})),
      on: vi.fn(() => () => {}),
      onStatus: vi.fn(() => () => {}),
      onSummary: vi.fn(() => () => {}),
      onEvent: vi.fn(() => () => {}),
      onRestored: vi.fn(() => () => {}),
      onNotification: vi.fn(() => () => {}),
      onOnline: vi.fn(() => () => {}),
      reconnectNow: vi.fn(),
    } as unknown as HostLink;

    const store = createClientStore(link, persistence);
    expect(store.getState().outbox["hydrated-1"]).toEqual({
      sessionId: "sess-h",
      content: [{ type: "text", text: "retry me" }],
    });

    await clearDesktopStorePersistence(computerKey);
    expect(persistence.outboxStorage?.load(computerKey)).toEqual([]);
  });
});

describe("Deliverable 2, 3 & 4: Composer U1 idempotency, attachments, queued restore & slash commands", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setDesktopLocalePreference("zh");
    resetDesktopStorageForTests();
    composerDraft.composerDrafts.setState({ byKey: {} });
    composerDraft.composerAttachments.getState().resetCache();
    composerDraft.composerPendingSubmissions.setState({ byKey: {} });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  function makeComposerConnection(options?: {
    sendImpl?: ClientActions["send"];
    createSessionImpl?: ClientActions["createSession"];
    takeQueuedImpl?: ClientActions["takeQueued"];
    setConfigImpl?: ClientActions["setConfig"];
    renameImpl?: ClientActions["rename"];
    forkSessionImpl?: ClientActions["forkSession"];
    configOptions?: SessionConfigOption[];
    queue?: SessionSummary["queue"];
    protocol?: number;
  }) {
    const sessionId = "codex:sess-1";
    const sendSpy = vi.fn(options?.sendImpl ?? (async () => "sent" as const));
    const discardSpy = vi.fn();
    const createSessionSpy = vi.fn(
      options?.createSessionImpl ?? (async () => makeSession("codex:created")),
    );
    const takeQueuedSpy = vi.fn(options?.takeQueuedImpl ?? (async () => undefined));
    const setConfigSpy = vi.fn(options?.setConfigImpl ?? (async () => undefined));
    const renameSpy = vi.fn(options?.renameImpl ?? (async () => undefined));
    const forkSessionSpy = vi.fn(
      options?.forkSessionImpl ?? (async () => makeSession("codex:forked")),
    );
    const callSpy = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "fs.upload") {
        return { path: `${String(params.dir)}/${String(params.name)}`, size: 10 };
      }
      if (method === "fs.list") {
        return { entries: [] };
      }
      if (method === "git.info") {
        return { branch: "main" };
      }
      return {};
    });

    const summary = makeSession(sessionId, {
      queue: options?.queue,
    });
    const configOptions: SessionConfigOption[] = options?.configOptions ?? [
      {
        id: "model",
        name: "Model",
        category: "model",
        current: "gpt-5.4",
        values: [
          { value: "gpt-5.4", name: "GPT-5.4" },
          { value: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning",
        category: "effort",
        current: "medium",
        values: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        current: "code",
        values: [
          { value: "code", name: "Code" },
          { value: "plan", name: "Plan" },
        ],
      },
      {
        id: "fast",
        name: "Fast Mode",
        category: "fast",
        current: "off",
        values: [
          { value: "off", name: "Off" },
          { value: "on", name: "On" },
        ],
      },
    ];
    const view = makeView(sessionId, { config: configOptions });

    const store = createStore<ClientState & ClientActions>(() => ({
      status: "online",
      machine: {
        machineId: "mach-1",
        hostname: "Studio-Mac",
        platform: "darwin",
        hostVersion: "2.0.0",
        protocol: options?.protocol ?? 5,
        home: "/Users/dev",
        agents: [
          {
            id: "codex",
            label: "Codex",
            installed: true,
            capabilities: {
              images: true,
              embeddedContext: true,
              side: true,
            },
            configOptions,
          },
        ],
      },
      sessions: { [sessionId]: summary },
      views: { [sessionId]: view },
      ready: { [sessionId]: true },
      outbox: {},
      queueing: {},
      interactions: {},
      projects: [],
      subagents: {},
      tasks: {},
      sides: {},
      send: sendSpy,
      discard: discardSpy,
      createSession: createSessionSpy,
      takeQueued: takeQueuedSpy,
      setConfig: setConfigSpy,
      rename: renameSpy,
      forkSession: forkSessionSpy,
      cancel: vi.fn(async () => undefined),
      askSide: vi.fn(async () => undefined),
      reorderQueue: vi.fn(async () => undefined),
      gitInfo: vi.fn(async () => ({ branch: "main" })),
      agentModels: vi.fn(async () => ({ options: configOptions })),
    } as unknown as ClientState & ClientActions)) as unknown as ClientStore;

    const connection: Connection = {
      computer: makeComputer(),
      link: {
        status: "online",
        call: callSpy,
        on: vi.fn(() => () => {}),
        onStatus: vi.fn(() => () => {}),
        onNotification: vi.fn(() => () => {}),
        onOnline: vi.fn(() => () => {}),
        reconnectNow: vi.fn(),
      } as unknown as HostLink,
      streams: {
        start: vi.fn(),
        stop: vi.fn(),
        connect: vi.fn(),
      } as unknown as HostStreams,
      store,
      sessions: {
        acquire: () => () => {},
        evict: () => {},
        close: () => {},
      } as unknown as SessionSubscriptions,
    };

    return {
      sessionId,
      summary,
      view,
      connection,
      spies: {
        sendSpy,
        discardSpy,
        createSessionSpy,
        takeQueuedSpy,
        setConfigSpy,
        renameSpy,
        forkSessionSpy,
        callSpy,
      },
    };
  }

  it("U1: SessionComposer reuses clientMessageId on unedited retry and mints a fresh ID on edit", async () => {
    let attempt = 0;
    const { connection, summary, view, spies } = makeComposerConnection({
      sendImpl: async () => {
        attempt += 1;
        return attempt <= 2 ? "failed" : "sent";
      },
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionComposer connection={connection} session={summary} view={view} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;
    const sendBtn = () => container.querySelector<HTMLButtonElement>(".ls-composer-send-btn")!;

    await act(async () => {
      setTextareaValue(textarea, "Ship release v2");
    });
    // Attempt 1 (fails)
    await act(async () => {
      sendBtn().click();
    });
    await flushAsync();
    // Attempt 2 (unedited retry, fails) -> MUST reuse exact same clientMessageId
    await act(async () => {
      sendBtn().click();
    });
    await flushAsync();

    const id1 = (spies.sendSpy.mock.calls[0]?.[2] as { clientMessageId?: string })?.clientMessageId;
    const id2 = (spies.sendSpy.mock.calls[1]?.[2] as { clientMessageId?: string })?.clientMessageId;
    expect(id1).toBeTruthy();
    expect(id2).toBe(id1);

    // New text gets a new id without discarding the preceding failed turn.
    await act(async () => {
      setTextareaValue(textarea, "Ship release v2 with notes");
    });
    await act(async () => {
      sendBtn().click();
    });
    await flushAsync();

    const id3 = (spies.sendSpy.mock.calls[2]?.[2] as { clientMessageId?: string })?.clientMessageId;
    expect(id3).toBeTruthy();
    expect(id3).not.toBe(id1);
    expect(spies.discardSpy).not.toHaveBeenCalledWith(id1);
  });

  it("U1: NewSessionWorkspace reuses clientMessageId and requestId on unedited retry and rejects invalid /clear args inline", async () => {
    let attempt = 0;
    const { connection, spies } = makeComposerConnection({
      createSessionImpl: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error("temporary failure");
        return makeSession("codex:new-1");
      },
    });
    const prevEngineState = engine.state.getState();
    await act(async () => {
      engine.state.setState({
        connection,
        computers: [connection.computer],
        localComputer: connection.computer,
      });
    });

    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <NewSessionWorkspace
              computerKey={DESKTOP_LOCAL}
              initialCwd="/Users/dev/project"
              onCreated={vi.fn()}
            />
          </DialogProvider>,
        );
      });
      await flushAsync();

      const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="任务描述"]')!;
      const startBtn = () =>
        container.querySelector<HTMLButtonElement>('button[aria-label="开始会话"]')!;

      // Invalid slash args on NewSessionWorkspace must NOT create a session
      await act(async () => {
        setTextareaValue(textarea, "/clear extra");
      });
      await act(async () => {
        startBtn().click();
      });
      await flushAsync();
      expect(spies.createSessionSpy).not.toHaveBeenCalled();
      expect(container.querySelector(".ls-composer-send-error")?.textContent?.trim()).toBeTruthy();

      await act(async () => {
        setTextareaValue(textarea, "Initialize project");
      });
      await act(async () => {
        startBtn().click();
      });
      await flushAsync();
      expect(container.querySelector(".ls-composer-send-error")).not.toBeNull();

      // Unedited retry
      await act(async () => {
        startBtn().click();
      });
      await flushAsync();

      expect(spies.createSessionSpy).toHaveBeenCalledTimes(2);
      const firstArgs = spies.createSessionSpy.mock.calls[0]?.[0] as {
        clientMessageId?: string;
        requestId?: string;
      };
      const secondArgs = spies.createSessionSpy.mock.calls[1]?.[0] as {
        clientMessageId?: string;
        requestId?: string;
      };
      expect(firstArgs.clientMessageId).toBeTruthy();
      expect(firstArgs.requestId).toBeTruthy();
      expect(secondArgs.clientMessageId).toBe(firstArgs.clientMessageId);
      expect(secondArgs.requestId).toBe(firstArgs.requestId);
    } finally {
      await act(async () => {
        engine.state.setState(prevEngineState);
      });
    }
  });

  it("Attachments: chunks uploads > 3 MiB and restores image, audio, resource, and resource_link without re-uploading", async () => {
    const bigBytes = new Uint8Array(3 * 1024 * 1024 + 512);
    bigBytes.fill(0xab);
    const bigFile = new File([bigBytes], "archive.bin", { type: "application/octet-stream" });
    Object.defineProperty(bigFile, "arrayBuffer", {
      value: async () => bigBytes.buffer,
    });
    const prepared = await prepareComposerAttachment(bigFile);

    const chunkCalls: Array<{ appendPath?: string; offset?: number; dataLen: number }> = [];
    let written = 0;
    const blocks = await buildPromptContentBlocks({
      text: "Check binary",
      pastedBlocks: [],
      attachments: [prepared],
      capabilities: { images: true, embeddedContext: true },
      uploadDir: "/Users/dev/project",
      callUpload: async (params) => {
        chunkCalls.push({
          appendPath: params.appendPath,
          offset: params.offset,
          dataLen: params.data.length,
        });
        written += Math.floor((params.data.length * 3) / 4);
        return { path: `/Users/dev/project/${params.name}`, size: written };
      },
    });
    expect(chunkCalls.length).toBeGreaterThanOrEqual(2);
    expect(chunkCalls[0]?.appendPath).toBeUndefined();
    expect(chunkCalls[1]?.appendPath).toBe("/Users/dev/project/archive.bin");
    expect(chunkCalls[1]?.offset).toBeGreaterThan(0);
    expect(blocks).toEqual([
      { type: "text", text: "Check binary" },
      {
        type: "resource_link",
        uri: "/Users/dev/project/archive.bin",
        name: "archive.bin",
        mimeType: "application/octet-stream",
      },
    ]);

    // Restore ALL block types (text + image + audio + resource + resource_link)
    const mixedBlocks: ContentBlock[] = [
      { type: "text", text: "Review all" },
      { type: "image", data: "aW1n", mimeType: "image/png" },
      { type: "audio", data: "YXVk", mimeType: "audio/mp3" },
      { type: "resource", resource: { uri: "attachment:README.md", mimeType: "text/plain", text: "# Hi" } },
      { type: "resource_link", uri: "/Users/dev/project/archive.bin", name: "archive.bin", mimeType: "application/octet-stream" },
    ];
    const restored = restoreComposerDraftFromBlocks(mixedBlocks);
    expect(restored.text).toBe("Review all");
    expect(restored.attachments).toHaveLength(4);
    expect(restored.attachments.map((a) => a.mimeType)).toEqual([
      "image/png",
      "audio/mp3",
      "text/plain",
      "application/octet-stream",
    ]);
    expect(restored.attachments[2]?.isText).toBe(true);
    expect(restored.attachments[3]?.uploadedPath).toBe("/Users/dev/project/archive.bin");

    // Re-sending restored resource_link skips fs.upload completely!
    const uploadSpy = vi.fn();
    const rebuilt = await buildPromptContentBlocks({
      text: restored.text,
      pastedBlocks: [],
      attachments: restored.attachments,
      capabilities: { images: true, audio: true, embeddedContext: true },
      uploadDir: "/Users/dev/project",
      callUpload: uploadSpy,
    });
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(rebuilt).toContainEqual({
      type: "resource_link",
      uri: "/Users/dev/project/archive.bin",
      name: "archive.bin",
      mimeType: "application/octet-stream",
    });
  });

  it("Queued-message edit restores resource_link attachments via restoreComposerDraftFromBlocks", async () => {
    const { connection, summary, view } = makeComposerConnection({
      queue: [
        {
          clientMessageId: "q-1",
          text: "Queued prompt",
          attachments: 1,
          createdAt: 10,
        },
      ],
      takeQueuedImpl: async () => [
        { type: "text", text: "Queued prompt" },
        {
          type: "resource_link",
          uri: "/Users/dev/project/spec.pdf",
          name: "spec.pdf",
          mimeType: "application/pdf",
        },
      ],
    });

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionComposer connection={connection} session={summary} view={view} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const queueButtons = [...container.querySelectorAll<HTMLButtonElement>(".ls-composer-queue-row button")];
    const editBtn = queueButtons.find((btn) =>
      /编辑|Edit/i.test(btn.getAttribute("aria-label") ?? ""),
    )!;
    expect(editBtn).toBeDefined();
    await act(async () => {
      editBtn.click();
    });
    await flushAsync();

    const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;
    expect(textarea.value).toBe("Queued prompt");
    expect(container.querySelector(".ls-attachment-pill")?.textContent).toContain("spec.pdf");
  });

  it("Unified slash commands execute local actions (/effort, /plan + prompt, /fast, /rename, /fork) and reject invalid args inline", async () => {
    const { connection, summary, view, spies } = makeComposerConnection();

    await act(async () => {
      root.render(
        <DialogProvider>
          <SessionComposer connection={connection} session={summary} view={view} />
        </DialogProvider>,
      );
    });
    await flushAsync();

    const textarea = container.querySelector<HTMLTextAreaElement>(".ls-composer-textarea")!;
    const sendBtn = () => container.querySelector<HTMLButtonElement>(".ls-composer-send-btn")!;

    // 1. /effort high -> sets config, never calls send
    await act(async () => {
      setTextareaValue(textarea, "/effort high");
    });
    await act(async () => {
      sendBtn().click();
    });
    await flushAsync();
    expect(spies.setConfigSpy).toHaveBeenCalledWith(summary.id, "reasoning_effort", "high");
    expect(spies.sendSpy).not.toHaveBeenCalled();

    // 2. /fast on -> sets fast config
    await act(async () => {
      setTextareaValue(textarea, "/fast on");
    });
    await act(async () => {
      sendBtn().click();
    });
    await flushAsync();
    expect(spies.setConfigSpy).toHaveBeenCalledWith(summary.id, "fast", "on");

    // 3. /rename Clean Title -> calls rename
    await act(async () => {
      setTextareaValue(textarea, "/rename Clean Title");
    });
    await act(async () => {
      sendBtn().click();
    });
    await flushAsync();
    expect(spies.renameSpy).toHaveBeenCalledWith(summary.id, "Clean Title");

    // 4. /fork -> calls forkSession
    await act(async () => {
      setTextareaValue(textarea, "/fork");
    });
    await act(async () => {
      sendBtn().click();
    });
    await flushAsync();
    expect(spies.forkSessionSpy).toHaveBeenCalledWith(summary.id);

    // 5. /plan refactor auth -> sets mode=plan AND sends follow-up prompt
    await act(async () => {
      setTextareaValue(textarea, "/plan refactor auth");
    });
    await act(async () => {
      sendBtn().click();
    });
    await flushAsync();
    expect(spies.setConfigSpy).toHaveBeenCalledWith(summary.id, "mode", "plan");
    expect(spies.sendSpy).toHaveBeenCalledTimes(1);
    expect(spies.sendSpy.mock.calls[0]?.[1]).toEqual([{ type: "text", text: "refactor auth" }]);

    // 6. Invalid args (/model typo, /effort bogus, /fork extra) -> inline error, NEVER calls send!
    for (const invalid of ["/model nonexistent-typo", "/effort bogus", "/fork unexpected-arg"]) {
      const sendCountBefore = spies.sendSpy.mock.calls.length;
      await act(async () => {
        setTextareaValue(textarea, invalid);
      });
      await act(async () => {
        sendBtn().click();
      });
      await flushAsync();
      expect(spies.sendSpy).toHaveBeenCalledTimes(sendCountBefore);
      expect(container.querySelector(".ls-composer-send-error")?.textContent?.trim()).toBeTruthy();
    }
  });
});

describe("Deliverable 5: Unified locale-aware config labels & structured action error formatting", () => {
  it("formats config option and value labels consistently in zh, en, and ja", () => {
    expect(formatOptionValueName("minimal", "zh")).toBe("最低");
    expect(formatOptionValueName("xhigh", "zh")).toBe("超高");
    expect(formatOptionValueName("max", "zh")).toBe("最高");
    expect(formatOptionValueName("high", "en")).toBe("High");
    expect(formatOptionValueName("high", "ja")).toBe("高");
    expect(formatOptionValueName("default", "en")).toBe("Default");

    expect(modelName({ value: "default", name: "Default" }, "zh")).toBe("默认");
    expect(modelName({ value: "default", name: "Default" }, "en")).toBe("Default");

    const effortOption: SessionConfigOption = {
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "effort",
      current: "xhigh",
      values: [{ value: "xhigh", name: "XHigh" }],
    };
    expect(formatConfigOptionLabel(effortOption, "zh")).toBe("推理强度");
    expect(formatConfigOptionLabel(effortOption, "en")).toBe("Reasoning Effort");
    expect(formatConfigOptionLabel(effortOption, "ja")).toBe("推論強度");
    expect(configOptionDisplayLabel(effortOption, "zh")).toBe("超高");
    expect(configValueDisplayName(effortOption, { value: "xhigh", name: "XHigh" }, "zh")).toBe("超高");
  });

  it("formats structured AppErrorCodes in zh/en/ja without READABLE_SCRIPT regex rewriting", () => {
    const handoffEmpty = RpcError.app("handoff_timeout", "");
    expect(describeCoreActionError(handoffEmpty, "zh")).toContain("尚未退出");

    const handoffWithDetail = RpcError.app("handoff_timeout", "desktop did not yield");
    expect(describeCoreActionError(handoffWithDetail, "en")).toContain("takeover was aborted");
    expect(describeCoreActionError(handoffWithDetail, "ja")).toContain("引き継ぎを中止");

    const policyErr = RpcError.app("policy_incompatible", "strict mcp");
    expect(describeActionError(policyErr, "fallback", "en")).toContain("launch restrictions");

    const worktreeErr = RpcError.app("worktree_unknown", "");
    expect(describeActionError(worktreeErr, "fallback", "zh")).toContain("Worktree");

    const unsupported = new RpcError(-32601, "Method not found");
    expect(describeActionError(unsupported, "fallback", "en")).toContain("older");
  });
});

describe("Deliverable 6: Capability & HOST_PROTOCOL gating", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setDesktopLocalePreference("en");
    resetDesktopStorageForTests();
    resetTerminalStagesForTests();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("WorkspaceTopBar renders a non-blocking host-upgrade banner on outdated hosts (protocol < 5) and hides it on protocol 5", async () => {
    const computer = makeComputer("wss://gw.example#m1", "Office Mac");
    const store = createStore(() => ({
      status: "online",
      machine: { protocol: 4, hostVersion: "0.10.100", hostname: "Office Mac" },
      sessions: {},
    })) as unknown as ClientStore;
    const connection = { computer, store } as unknown as Connection;

    const prevEngineState = engine.state.getState();
    const prevRoute = routerStore.getState().activeRoute;
    await act(async () => {
      engine.state.setState({
        connection,
        computers: [computer],
        localComputer: undefined,
      });
      routerStore.setState({ activeRoute: { kind: "home" } });
    });

    try {
      await act(async () => {
        root.render(<WorkspaceTopBar onRequestNewSession={vi.fn()} />);
      });
      await flushAsync();

      const banner = container.querySelector<HTMLButtonElement>('[data-host-outdated="true"]');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain("Update Host");

      // Upgrading protocol to 5 removes the banner
      await act(async () => {
        store.setState({
          machine: { protocol: 5, hostVersion: "0.10.200", hostname: "Office Mac" },
        } as unknown as Partial<ClientState>);
      });
      await flushAsync();
      expect(container.querySelector('[data-host-outdated="true"]')).toBeNull();
    } finally {
      await act(async () => {
        engine.state.setState(prevEngineState);
        routerStore.setState({ activeRoute: prevRoute });
      });
    }
  });

  it("ChangesPanel gates git.diff cleanly when host lacks gitDiff (protocol 3)", async () => {
    const callSpy = vi.fn(async () => ({ files: [] }));
    const session = makeSession("sess-old");
    const store = createStore(() => ({
      status: "online",
      machine: { protocol: 3, platform: "darwin", home: "/Users/dev", agents: [] },
      sessions: { [session.id]: session },
      views: { [session.id]: makeView(session.id) },
    })) as unknown as ClientStore;
    const connection = {
      computer: makeComputer(),
      link: { call: callSpy, on: vi.fn(() => () => {}) } as unknown as HostLink,
      store,
    } as unknown as Connection;

    await act(async () => {
      root.render(
        <DialogProvider>
          <ChangesPanel
            connection={connection}
            online
            active
            sessionId={session.id}
            session={session}
            cwd="/Users/dev/project"
            onOpenFile={vi.fn()}
          />
        </DialogProvider>,
      );
    });
    await flushAsync();

    // Switch from session mode to git mode
    const modeButtons = [...container.querySelectorAll<HTMLButtonElement>(".inspector-segmented-btn")];
    const gitModeBtn = modeButtons.find((btn) => /git|workspace|工作区/i.test(btn.textContent ?? btn.getAttribute("aria-label") ?? ""));
    expect(gitModeBtn).toBeDefined();
    await act(async () => {
      gitModeBtn!.click();
    });
    await flushAsync();

    expect(callSpy).not.toHaveBeenCalledWith("git.diff", expect.anything());
    expect(container.textContent).toMatch(/Host update required|Update|版本较旧|更新/);
  });

  it("FileViewerTabPanel gates fs.projectFiles and fileManage rename/delete on protocol 3 hosts", async () => {
    const callSpy = vi.fn(async (method: string) => {
      if (method === "fs.list") {
        return {
          entries: [{ name: "notes.ts", path: "/Users/dev/project/notes.ts", kind: "file", size: 12 }],
        };
      }
      if (method === "fs.read") {
        return {
          path: "/Users/dev/project/notes.ts",
          kind: "text",
          text: "export const ok = true;\n",
          size: 24,
          truncated: false,
          mtimeMs: 100,
        };
      }
      return {};
    });
    const store = createStore(() => ({
      status: "online",
      machine: { protocol: 3, platform: "darwin", home: "/Users/dev", agents: [] },
      sessions: {},
      views: {},
    })) as unknown as ClientStore;
    const connection = {
      computer: makeComputer(),
      link: { call: callSpy, on: vi.fn(() => () => {}) } as unknown as HostLink,
      store,
    } as unknown as Connection;

    await act(async () => {
      root.render(
        <DialogProvider>
          <FileViewerTabPanel
            connection={connection}
            online
            filePath="/Users/dev/project/notes.ts"
            cwd="/Users/dev/project"
          />
        </DialogProvider>,
      );
    });
    await flushAsync();

    expect(callSpy).not.toHaveBeenCalledWith("fs.projectFiles", expect.anything());
    const moreBtn = container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
    expect(moreBtn).not.toBeNull();
    await act(async () => {
      moreBtn!.click();
    });
    await flushAsync();
    const disabledItems = document.querySelectorAll(
      '[role="menuitem"][aria-disabled="true"], [role="menuitem"]:disabled',
    );
    expect(disabledItems.length).toBeGreaterThanOrEqual(2);
  });

  it("terminal-runtime omits sessionId on terminals.create when host lacks sessionTerminals (protocol 1)", async () => {
    const callSpy = vi.fn(async (method: string) => {
      if (method === "terminals.list") return { terminals: [] };
      if (method === "terminals.create") {
        return {
          terminal: { id: "term-1", cwd: "/Users/dev/project", cols: 80, rows: 24, createdAt: 1 },
        };
      }
      if (method === "terminals.attach") {
        return {
          terminal: { id: "term-1", cwd: "/Users/dev/project", cols: 80, rows: 24, createdAt: 1 },
          replay: "",
          reset: true,
          seq: 1,
        };
      }
      return {};
    });
    const store = createStore(() => ({
      status: "online",
      machine: { protocol: 1, platform: "darwin", home: "/Users/dev", agents: [] },
      sessions: {},
      views: {},
    })) as unknown as ClientStore;
    const connection = {
      computer: makeComputer("comp-proto-1"),
      link: {
        call: callSpy,
        on: vi.fn(() => () => {}),
        onOnline: vi.fn(() => () => {}),
      } as unknown as HostLink,
      store,
    } as unknown as Connection;

    const controller = getTerminalStageController("comp-proto-1", "comp-proto-1");
    controller.bindConnection(connection);
    await controller.createTerminal({ cwd: "/Users/dev/project", sessionId: "sess-legacy" });

    const createCall = callSpy.mock.calls.find(([method]) => method === "terminals.create");
    expect(createCall).toBeDefined();
    expect((createCall?.[1] as Record<string, unknown>)?.sessionId).toBeUndefined();
    resetTerminalStagesForTests();
  });
});

describe("Deliverable 7: M1 MCP Bridge, F1 File Preview, U2 Approval/Attention, S2 Screen Failure & Tri-State Worktrees", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetDesktopStorageForTests();
    setDesktopLocalePreference("zh");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("M1: AppBridge strictly negotiates ui/initialize to MCP_APP_PROTOCOL instead of echoing unknown versions", async () => {
    const posted: unknown[] = [];
    const fakeContentWindow = {
      postMessage: vi.fn((msg: unknown) => posted.push(msg)),
    } as unknown as Window;
    const frame = { contentWindow: fakeContentWindow } as unknown as HTMLIFrameElement;

    const onProtocolMismatch = vi.fn();
    const bridge = new AppBridge(
      frame,
      {
        callTool: vi.fn(async () => ({})),
        readResource: vi.fn(async () => ({})),
        openLink: vi.fn(),
        ready: vi.fn(),
        onProtocolMismatch,
      },
      {
        theme: "dark",
        displayMode: "fullscreen",
        availableDisplayModes: ["fullscreen"],
        platform: "desktop",
        locale: "zh-CN",
      },
      { name: "LinkShell Desktop", version: "0.10.200" },
    );

    window.dispatchEvent(
      new MessageEvent("message", {
        source: fakeContentWindow,
        data: {
          jsonrpc: "2.0",
          id: 1,
          method: "ui/initialize",
          params: { protocolVersion: "2099-01-01" },
        },
      }),
    );
    await flushAsync();

    expect(posted).toHaveLength(1);
    const response = posted[0] as { id: number; result: { protocolVersion: string } };
    expect(response.id).toBe(1);
    expect(response.result.protocolVersion).toBe(MCP_APP_PROTOCOL);
    expect(response.result.protocolVersion).not.toBe("2099-01-01");
    expect(bridge.negotiation).toEqual({
      protocolVersion: MCP_APP_PROTOCOL,
      matched: false,
      requested: "2099-01-01",
    });
    expect(onProtocolMismatch).toHaveBeenCalledTimes(1);
    bridge.dispose();
  });

  it("F1: appendFileChunk detects revision drift and throws FileChangedWhileReadingError", () => {
    expect(() =>
      appendFileChunk(
        { text: "line 1\n", size: 200, mtimeMs: 1000, truncated: true },
        { text: "mutated\n", size: 205, mtimeMs: 2000, truncated: false, offset: 7 },
        7,
      ),
    ).toThrow(FileChangedWhileReadingError);
  });

  it("U2 (TimelineView): renders closed_unknown permission distinctly without a checkmark", async () => {
    const session = makeSession("sess-perm");
    const view = makeView(session.id, {
      items: [
        {
          kind: "permission-result",
          id: "p-allowed",
          title: "Run tests",
          allowed: true,
          outcome: "allowed",
          ts: 1,
        },
        {
          kind: "permission-result",
          id: "p-denied",
          title: "Delete prod DB",
          allowed: false,
          outcome: "denied",
          ts: 2,
        },
        {
          kind: "permission-result",
          id: "p-unknown",
          title: "Deploy release",
          outcome: "closed_unknown",
          resolutionReason: "host_restarted",
          ts: 3,
        },
      ],
    });
    const store = createStore(() => ({
      status: "online",
      machine: { protocol: 5, agents: [] },
      sessions: { [session.id]: session },
      views: { [session.id]: view },
      ready: { [session.id]: true },
      loadingEarlier: {},
      promptProgress: {},
      outbox: {},
    })) as unknown as ClientStore;
    const connection = {
      computer: makeComputer(),
      link: { call: vi.fn(async () => ({})) } as unknown as HostLink,
      store,
    } as unknown as Connection;

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <TimelineView connection={connection} session={session} view={view} />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushAsync();

    const rows = [...container.querySelectorAll<HTMLElement>("[data-permission-outcome]")];
    expect(rows.map((row) => row.dataset.permissionOutcome)).toEqual([
      "allowed",
      "denied",
      "closed_unknown",
    ]);

    const unknownRow = rows[2]!;
    expect(unknownRow.textContent).toContain("服务重启");
    expect(unknownRow.textContent).toContain("结果未知");
    expect(unknownRow.textContent).not.toContain("已允许");
    // Ensure closed_unknown renders an info icon, never a check icon
    const allowedIcon = rows[0]!.querySelector("svg")?.innerHTML;
    const unknownIcon = unknownRow.querySelector("svg")?.innerHTML;
    expect(unknownIcon).toBeTruthy();
    expect(unknownIcon).not.toBe(allowedIcon);
  });

  it("U2 (attention.ts): offline and unknown states never trigger 'finished' notifications", () => {
    const running = makeSession("s1", { state: "running" });
    const offline = makeSession("s1", { state: "offline" });
    const unknown = makeSession("s1", { state: "unknown" });

    expect(attentionPhase(offline)).toBe("offline");
    expect(attentionPhase(unknown)).toBe("unknown");

    const before = attentionPhases({ s1: running });
    expect(attentionEvents(before, attentionPhases({ s1: offline }), { s1: offline })).toEqual([]);
    expect(attentionEvents(before, attentionPhases({ s1: unknown }), { s1: unknown })).toEqual([]);
  });

  it("S2: nativeSessionPolicy & NativeMetalStage fall back immediately on structured rtc_unsupported_fallback without Chinese string matching", async () => {
    const baseState = { paused: false, retries: 0, canFallBack: true };
    expect(
      nativeSessionPolicy(
        {
          code: "rtc_unsupported_fallback",
          recoverable: true,
          fallbackImmediately: true,
          message: "Host disabled native WebRTC",
        },
        baseState,
      ),
    ).toBe("fallback");
    expect(
      nativeSessionPolicy(
        { code: "taken_over", recoverable: false, message: "Taken over" },
        baseState,
      ),
    ).toBe("show");
    expect(nativeSessionPolicy(SCREEN_TAKEN, baseState)).toBe("show");
    expect(nativeSessionPolicy(SCREEN_IDLE, baseState)).toBe("show");

    const onFallback = vi.fn();
    const link = {
      status: "online",
      call: vi.fn(async (method: string) => {
        if (method === "screen.start") {
          return new Promise(() => {});
        }
        return {};
      }),
    } as unknown as HostLink;
    const streams = {
      start: vi.fn(),
      stop: vi.fn(),
      connect: vi.fn(),
    } as unknown as HostStreams;

    let postedId: string | undefined;
    const postSpy = vi.fn((msg: Record<string, unknown>) => {
      if (msg.action === "screen" && typeof msg.id === "string") {
        postedId = msg.id;
      }
    });
    const prevWebkit = (window as unknown as Record<string, unknown>).webkit;
    (window as unknown as Record<string, unknown>).webkit = {
      messageHandlers: { linkshellDesktop: { postMessage: postSpy } },
    };

    try {
      await act(async () => {
        root.render(
          <NativeMetalStage
            link={link}
            streams={streams}
            active
            fullscreen={false}
            display={0}
            widthChoice="1920"
            fpsChoice="60"
            codecChoice="auto"
            matchResolution={false}
            pacingChoice="immediate"
            controlWanted
            revision={0}
            onDisplayChange={vi.fn()}
            onExitFullScreen={vi.fn()}
            onStatusChange={vi.fn()}
            onFallback={onFallback}
          />,
        );
      });
      await flushAsync();
      expect(postedId).toBeTruthy();

      await act(async () => {
        window.dispatchEvent(
          new CustomEvent(DESKTOP_NATIVE_SCREEN_EVENT, {
            detail: {
              id: postedId,
              type: "error",
              code: "rtc_unsupported_fallback",
              recoverable: true,
              fallbackImmediately: true,
              error: "English-only fallback message",
            },
          }),
        );
      });
      await flushAsync();

      expect(onFallback).toHaveBeenCalledTimes(1);
      expect(onFallback).toHaveBeenCalledWith("English-only fallback message");
    } finally {
      if (prevWebkit === undefined) {
        delete (window as unknown as Record<string, unknown>).webkit;
      } else {
        (window as unknown as Record<string, unknown>).webkit = prevWebkit;
      }
    }
  });

  it("Worktree tri-state: confirmAndDeleteSession warns honestly on unknown worktree state instead of calling it clean", async () => {
    const session = makeSession("sess-wt", {
      worktree: {
        path: "/Users/dev/.linkshell/worktrees/wt-1",
        branch: "ls/wt-1",
        repo: "/Users/dev/project",
      },
    });
    const unknownEntry: WorktreeEntry = {
      path: "/Users/dev/.linkshell/worktrees/wt-1",
      branch: "ls/wt-1",
      repo: "/Users/dev/project",
      sessions: ["sess-wt"],
      dirty: true,
      ahead: 0,
      state: "unknown",
      stateReason: "git status exited 128",
    };

    const deleteSession = vi.fn(async () => undefined);
    const actions = {
      listWorktrees: vi.fn(async () => [unknownEntry]),
      deleteSession,
    } as unknown as ClientActions;

    const confirm = vi.fn(async () => true);
    const choose = vi.fn(async () => "keep" as const);
    const dialogs: SessionActionDialogs = {
      confirm,
      prompt: vi.fn(async () => null),
      choose: choose as SessionActionDialogs["choose"],
    };

    const deleted = await confirmAndDeleteSession(session, actions, dialogs, "en");
    expect(deleted).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(choose).toHaveBeenCalledTimes(1);
    const promptMessage = (choose.mock.calls[0] as unknown[])[0] as string;
    expect(promptMessage).toContain("Could not verify the Git state");
    expect(promptMessage).toContain("git status exited 128");
    expect(deleteSession).toHaveBeenCalledWith("sess-wt", "keep");

    // Also verifies graceful unknown prompt when an older host returns -32601 on listWorktrees
    choose.mockClear();
    deleteSession.mockClear();
    const olderActions = {
      listWorktrees: vi.fn(async () => {
        throw new RpcError(-32601, "Method not found");
      }),
      deleteSession,
    } as unknown as ClientActions;
    const deletedOld = await confirmAndDeleteSession(session, olderActions, dialogs, "zh");
    expect(deletedOld).toBe(true);
    expect(choose).toHaveBeenCalledTimes(1);
    expect((choose.mock.calls[0] as unknown[])[0]).toContain("无法确认");
    expect(deleteSession).toHaveBeenCalledWith("sess-wt", "keep");
  });
});
