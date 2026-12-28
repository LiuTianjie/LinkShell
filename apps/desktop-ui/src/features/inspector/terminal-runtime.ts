import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as Xterm } from "@xterm/xterm";
import {
  MAX_ATTACHMENT_BYTES,
  hasHostFeature,
  uploadAttachmentBase64,
} from "@linkshell/client-core";
import type { TerminalInfo } from "@linkshell/wire";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  DESKTOP_LOCAL,
  getPathForDroppedFile,
  readDesktopClipboardFileBytes,
  type DesktopClipboardFile,
} from "../../bridge/desktop-bridge";
import { fileToBase64 } from "../../core/attachments";
import { codeFontStore } from "../../core/code-font";
import type { Connection } from "../../core/connections";
import { engine } from "../../core/engine";
import { STORAGE_KEYS, readLocal, saveLocal } from "../../core/storage";
import {
  MAX_WARM_TERMINALS,
  clampTerminalFontSize,
  readTerminalFontSize,
  replayTerminal,
  saveTerminalFontSize,
  touchTerminalLru,
  writeTerminal,
  type ReplayTerminal,
} from "../../core/terminal-replay";
import { moveNodeAtomic } from "../../primitives/utils";
import { getResolvedTheme, getTerminalAnsiPalette } from "../../theme";

const MAX_TERMINAL_QUEUE_BYTES = 4 * 1024 * 1024;

/** Shells whose line editor is known to drop its input on ^C and then take a new command. */
const REUSABLE_SHELLS = new Set(["zsh"]);
const CLEAR_SHELL_INPUT = "\x03";
/** A prompt this long without output or typing is waiting, not between two commands. */
const PROMPT_SETTLE_MS = 400;
const PROMPT_WAIT_MS = 2000;
const PROMPT_POLL_MS = 50;

const MIN_FIT_WIDTH_PX = 40;
const MIN_FIT_HEIGHT_PX = 24;

function ensureMatchMediaShim(): void {
  if (typeof window === "undefined") return;
  if (typeof window.matchMedia === "function") return;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string): MediaQueryList => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

function hasWorkingCanvas2d(): boolean {
  if (typeof document === "undefined") return false;
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) {
    return false;
  }
  try {
    const probe = document.createElement("canvas");
    return Boolean(probe.getContext("2d"));
  } catch {
    return false;
  }
}

let stageParkingEl: HTMLDivElement | null = null;

function ensureStageParkingRoot(): HTMLDivElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  if (stageParkingEl && stageParkingEl.isConnected) {
    return stageParkingEl;
  }
  const el = document.createElement("div");
  el.dataset.terminalParking = "true";
  el.setAttribute("aria-hidden", "true");
  el.style.cssText =
    "position:fixed;inset-block-start:-9999px;inset-inline-start:-9999px;inline-size:0;block-size:0;overflow:clip;pointer-events:none;content-visibility:hidden;";
  document.body.appendChild(el);
  stageParkingEl = el;
  return el;
}

/**
 * Safely moves `node` into `parent` using Chromium's atomic `Element.prototype.moveBefore()`
 * ONLY when both `node` and `parent` are connected in the same document, falling back to
 * `appendChild` on initial mount so Chromium never throws `HierarchyRequestError` / `NotFoundError`.
 */
function safeMoveOrAppend(parent: HTMLElement, node: HTMLElement): void {
  if (node.parentElement === parent) return;
  if (
    node.isConnected &&
    parent.isConnected &&
    node.ownerDocument === parent.ownerDocument
  ) {
    try {
      moveNodeAtomic(parent, node);
      return;
    } catch {
      // Fallback to standard insertion if atomic move rejects transient DOM state.
    }
  }
  parent.appendChild(node);
}

export function shellQuotePath(filePath: string, platform?: string): string {
  const isWindows =
    platform === "win32" ||
    platform === "windows" ||
    /^[A-Za-z]:[\\/]|^\\\\/.test(filePath);
  if (isWindows) {
    if (/^[A-Za-z0-9_./:\\-]+$/.test(filePath)) {
      return filePath;
    }
    return `"${filePath.replace(/"/g, '""')}"`;
  }
  if (/^[a-zA-Z0-9_./:-]+$/.test(filePath)) {
    return filePath;
  }
  return `'${filePath.replace(/'/g, `'\\''`)}'`;
}

function canMeasureTerminalHost(hostEl: HTMLElement): boolean {
  return (
    hostEl.isConnected &&
    hostEl.clientWidth >= MIN_FIT_WIDTH_PX &&
    hostEl.clientHeight >= MIN_FIT_HEIGHT_PX
  );
}

const IS_MAC_KEYBOARD =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

const TERMINAL_URL_PATTERN = /\bhttps?:\/\/[^\s"'<>`]+[^\s"'<>`.,;:!?)\]}]/g;

/** URLs in one buffer line, as xterm link ranges (1-based, inclusive columns). */
export function findTerminalUrls(
  lineText: string,
): Array<{ start: number; end: number; url: string }> {
  const out: Array<{ start: number; end: number; url: string }> = [];
  for (const match of lineText.matchAll(TERMINAL_URL_PATTERN)) {
    const start = (match.index ?? 0) + 1;
    out.push({ start, end: start + match[0].length - 1, url: match[0] });
  }
  return out;
}

export interface TerminalSearchMatch {
  row: number;
  col: number;
  length: number;
}

const MAX_TERMINAL_SEARCH_MATCHES = 5_000;

/** Case-insensitive search across terminal buffer lines (zero external addon dependency). */
export function searchTerminalLines(
  lines: readonly string[],
  rawQuery: string,
): TerminalSearchMatch[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const matches: TerminalSearchMatch[] = [];
  for (let row = 0; row < lines.length; row += 1) {
    const lineLower = lines[row]!.toLowerCase();
    let from = 0;
    while (from <= lineLower.length - query.length) {
      const col = lineLower.indexOf(query, from);
      if (col < 0) break;
      matches.push({ row, col, length: query.length });
      if (matches.length >= MAX_TERMINAL_SEARCH_MATCHES) return matches;
      from = col + Math.max(1, query.length);
    }
  }
  return matches;
}

interface MountedTerminalSurface {
  replayTarget: ReplayTerminal;
  getDims: () => { cols: number; rows: number };
  fit: () => { cols: number; rows: number } | null;
  setFontSize: (fontSize: number) => void;
  setFontFamily: (fontFamily: string) => void;
  setInputEnabled: (enabled: boolean) => void;
  focus: () => void;
  paste: (text: string) => void;
  getSelection: () => string;
  clear: () => void;
  getBufferLines: () => string[];
  /** Bracketed paste: a line editor turns it on while it waits for input, off while a command runs. */
  bracketedPaste: () => boolean;
  selectMatch: (row: number, col: number, length: number) => void;
  clearSelection: () => void;
  dispose: () => void;
}

interface SurfaceHooks {
  onUserInput: (data: string) => void;
  onOpenLink: (url: string) => void;
  onBell: () => void;
}

function subscribeTerminalThemeSync(onSync: () => void): () => void {
  const observer =
    typeof MutationObserver !== "undefined" && typeof document !== "undefined"
      ? new MutationObserver(() => {
          onSync();
        })
      : undefined;

  observer?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-theme-mode"],
  });

  const mql =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : undefined;
  const handleMediaChange = () => {
    onSync();
  };
  if (mql && typeof mql.addEventListener === "function") {
    mql.addEventListener("change", handleMediaChange);
  }

  return () => {
    observer?.disconnect();
    if (mql && typeof mql.removeEventListener === "function") {
      mql.removeEventListener("change", handleMediaChange);
    }
  };
}

function mountXtermOrHeadless(
  hostEl: HTMLDivElement,
  initialFontSize: number,
  initialFontFamily: string,
  hooks: SurfaceHooks,
): MountedTerminalSurface {
  ensureMatchMediaShim();

  // FitAddon sizes the terminal from its parent's computed box; with border-box that box would
  // include the host's padding, so xterm opens in an unpadded mount inside the padded host.
  const mountEl = document.createElement("div");
  mountEl.className = "inspector-xterm-mount";
  hostEl.appendChild(mountEl);

  if (hasWorkingCanvas2d()) {
    try {
      const term = new Xterm({
        allowProposedApi: true,
        cursorBlink: true,
        fontSize: initialFontSize,
        fontFamily: initialFontFamily,
        lineHeight: 1.25,
        scrollback: 5000,
        theme: { ...getTerminalAnsiPalette(getResolvedTheme()) },
      });
      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.open(mountEl);
      const dataSub = term.onData(hooks.onUserInput);
      const bellSub = term.onBell(hooks.onBell);
      term.attachCustomKeyEventHandler((event) => {
        if (event.type !== "keydown") return true;
        const key = event.key.toLowerCase();
        // Let Mod+F bubble to TerminalStageHost to open the inline terminal find bar instead of sending ^F.
        const isModFind = IS_MAC_KEYBOARD
          ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && key === "f"
          : event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && key === "f";
        if (isModFind) {
          return false;
        }
        // Cmd+K clears like Terminal.app; stopping it here keeps the palette shortcut out.
        if (IS_MAC_KEYBOARD && event.metaKey && !event.shiftKey && !event.altKey && key === "k") {
          event.preventDefault();
          event.stopPropagation();
          term.clear();
          return false;
        }
        if (!IS_MAC_KEYBOARD && event.ctrlKey && !event.altKey) {
          // With a selection Ctrl+C copies (Windows Terminal semantics); without one it stays ^C.
          if (key === "c" && (event.shiftKey || term.hasSelection())) {
            const selection = term.getSelection();
            if (selection) void navigator.clipboard?.writeText(selection).catch(() => undefined);
            term.clearSelection();
            event.preventDefault();
            return false;
          }
          // Let the browser deliver a paste event instead of xterm sending ^V.
          if (key === "v") return false;
        }
        return true;
      });
      const linkSub = term.registerLinkProvider({
        provideLinks(lineNumber, callback) {
          const line = term.buffer.active.getLine(lineNumber - 1);
          if (!line) {
            callback(undefined);
            return;
          }
          const found = findTerminalUrls(line.translateToString(true));
          callback(
            found.length === 0
              ? undefined
              : found.map((hit) => ({
                  range: {
                    start: { x: hit.start, y: lineNumber },
                    end: { x: hit.end, y: lineNumber },
                  },
                  text: hit.url,
                  activate: () => hooks.onOpenLink(hit.url),
                })),
          );
        },
      });
      const unsubTheme = subscribeTerminalThemeSync(() => {
        term.options.theme = { ...getTerminalAnsiPalette(getResolvedTheme()) };
        if (term.rows > 0) {
          try {
            term.refresh(0, term.rows - 1);
          } catch {
            // Ignore transient refresh errors if detached.
          }
        }
      });

      if (canMeasureTerminalHost(mountEl)) {
        try {
          fitAddon.fit();
        } catch {
          // Container layout still settling.
        }
      }

      return {
        replayTarget: {
          reset: () => term.reset(),
          resize: (cols, rows) => {
            if (cols >= 10 && rows >= 4) {
              term.resize(cols, rows);
            }
          },
          write: (data, cb) => term.write(data, cb),
        },
        getDims: () => ({
          cols: Math.max(10, term.cols || 80),
          rows: Math.max(4, term.rows || 24),
        }),
        fit: () => {
          if (!canMeasureTerminalHost(mountEl)) {
            return null;
          }
          try {
            fitAddon.fit();
            if (term.rows > 0) {
              term.refresh(0, term.rows - 1);
            }
            return {
              cols: Math.max(10, term.cols || 80),
              rows: Math.max(4, term.rows || 24),
            };
          } catch {
            return null;
          }
        },
        setFontSize: (size) => {
          term.options.fontSize = size;
          if (canMeasureTerminalHost(mountEl)) {
            try {
              fitAddon.fit();
            } catch {
              // Ignore when detached or hidden.
            }
          }
        },
        setFontFamily: (family) => {
          term.options.fontFamily = family;
          if (canMeasureTerminalHost(mountEl)) {
            try {
              fitAddon.fit();
            } catch {
              // Ignore when detached or hidden.
            }
          }
        },
        setInputEnabled: (enabled) => {
          term.options.disableStdin = !enabled;
          term.options.cursorBlink = enabled;
        },
        focus: () => {
          try {
            term.focus();
          } catch {
            // Ignore focus error on hidden panels.
          }
        },
        paste: (text) => term.paste(text),
        getSelection: () => term.getSelection(),
        clear: () => term.clear(),
        getBufferLines: () => {
          const buf = term.buffer.active;
          const lines: string[] = [];
          for (let i = 0; i < buf.length; i += 1) {
            lines.push(buf.getLine(i)?.translateToString(true) ?? "");
          }
          return lines;
        },
        bracketedPaste: () => term.modes.bracketedPasteMode,
        selectMatch: (row, col, length) => {
          term.select(col, row, length);
          const centerOffset = Math.floor((term.rows || 24) / 2);
          term.scrollToLine(Math.max(0, row - centerOffset));
        },
        clearSelection: () => term.clearSelection(),
        dispose: () => {
          unsubTheme();
          dataSub.dispose();
          bellSub.dispose();
          linkSub.dispose();
          term.dispose();
          mountEl.remove();
        },
      };
    } catch {
      // Fall through to accessible DOM surface when headless test DOM lacks full xterm APIs.
    }
  }

  // Headless DOM-backed terminal mirror for non-canvas environments (e.g. Vitest JSDOM)
  const screenEl = document.createElement("pre");
  screenEl.className = "xterm xterm-headless-screen";
  screenEl.tabIndex = 0;
  screenEl.style.margin = "0";
  screenEl.style.fontSize = `${initialFontSize}px`;
  screenEl.style.fontFamily = initialFontFamily;
  screenEl.style.whiteSpace = "pre-wrap";
  const applyHeadlessTheme = () => {
    const resolved = getResolvedTheme();
    const pal = getTerminalAnsiPalette(resolved);
    screenEl.dataset.terminalTheme = resolved;
    screenEl.style.backgroundColor = pal.background;
    screenEl.style.color = pal.foreground;
  };
  applyHeadlessTheme();
  const unsubHeadlessTheme = subscribeTerminalThemeSync(applyHeadlessTheme);
  mountEl.replaceChildren(screenEl);

  let cols = 80;
  let rows = 24;
  let inputEnabled = true;
  const onKeyDown = (event: KeyboardEvent) => {
    if (!inputEnabled) return;
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey) {
      hooks.onUserInput(event.key);
    } else if (event.key === "Enter") {
      hooks.onUserInput("\r");
    }
  };
  screenEl.addEventListener("keydown", onKeyDown);

  return {
    replayTarget: {
      reset: () => {
        screenEl.textContent = "";
      },
      resize: (nextCols, nextRows) => {
        cols = Math.max(10, nextCols);
        rows = Math.max(4, nextRows);
      },
      write: (data, cb) => {
        if (data.includes("\x07")) {
          hooks.onBell();
        }
        screenEl.textContent = (screenEl.textContent ?? "") + data;
        cb();
      },
    },
    getDims: () => ({ cols, rows }),
    fit: () => ({ cols, rows }),
    setFontSize: (size) => {
      screenEl.style.fontSize = `${size}px`;
    },
    setFontFamily: (family) => {
      screenEl.style.fontFamily = family;
    },
    setInputEnabled: (enabled) => {
      inputEnabled = enabled;
    },
    focus: () => screenEl.focus(),
    paste: (text) => {
      if (inputEnabled) hooks.onUserInput(text);
    },
    getSelection: () => {
      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return "";
      const range = sel.getRangeAt(0);
      const ancestor = range.commonAncestorContainer;
      const el = ancestor instanceof Element ? ancestor : ancestor.parentElement;
      if (!el || !screenEl.contains(el)) return "";
      return sel.toString();
    },
    clear: () => {
      screenEl.textContent = "";
      delete screenEl.dataset.findMatch;
    },
    getBufferLines: () =>
      (screenEl.textContent ?? "").replace(/\r\n?/g, "\n").split("\n"),
    bracketedPaste: () => {
      const text = screenEl.textContent ?? "";
      return text.lastIndexOf("\x1b[?2004h") > text.lastIndexOf("\x1b[?2004l");
    },
    selectMatch: (row, col, length) => {
      screenEl.dataset.findMatch = `${row}:${col}:${length}`;
    },
    clearSelection: () => {
      delete screenEl.dataset.findMatch;
    },
    dispose: () => {
      unsubHeadlessTheme();
      screenEl.removeEventListener("keydown", onKeyDown);
      screenEl.remove();
      mountEl.remove();
    },
  };
}

interface WarmTerminalSession {
  terminalId: string;
  hostEl: HTMLDivElement;
  surface: MountedTerminalSurface;
  lastSeq: number;
  /** Recording frame the screen is current through, so a re-attach replays only what is new. */
  lastFrame?: number;
  lastSentCols: number;
  lastSentRows: number;
  replaying: boolean;
  /** Output dropped while replaying: the screen is no base for live chunks, rebuild from a snapshot. */
  overflowed: boolean;
  generation: number;
  queuedChunks: Array<{ seq: number; data: string }>;
  queuedBytes: number;
  /** When it last printed something or was typed into. */
  lastActivityAt: number;
  disposed: boolean;
}

type TerminalRestoreState =
  | { status: "restoring" }
  | { status: "failed"; error: string };

export type TerminalAlertTone = "bell" | "error";

interface TerminalStageSnapshot {
  terminals: TerminalInfo[];
  activeId?: string;
  warmIds: string[];
  fontSize: number;
  loading: boolean;
  restore: Record<string, TerminalRestoreState>;
  alerts: Record<string, TerminalAlertTone>;
}

interface TerminalUploadResult {
  /** Files over the upload limit, left out. */
  skipped: string[];
}

const MAX_TERMINAL_UPLOAD_BYTES = MAX_ATTACHMENT_BYTES;

function terminalEnded(info: TerminalInfo | undefined): boolean {
  return Boolean(info && (info.exitCode != null || info.interrupted));
}

class TerminalStageController {
  readonly stageKey: string;
  readonly computerKey: string;
  readonly stageEl: HTMLDivElement;
  readonly store: StoreApi<TerminalStageSnapshot>;

  private connection?: Connection;
  private warmSessions = new Map<string, WarmTerminalSession>();
  private connectionUnsub?: () => void;
  private codeFontUnsub?: () => void;
  private resizeObserver?: ResizeObserver;
  private fitRafId = 0;
  private autoOpenedCwds = new Set<string>();
  private refreshInFlight?: Promise<void>;
  private listLoadedForConnection = false;
  private lastSessionId?: string;
  private linkHandler?: (url: string) => void;
  private activeStageOwners = new Map<object, string | undefined>();
  /** The terminal each session last ran a code block in. */
  private runTerminals = new Map<string, string>();
  private runQueue: Promise<unknown> = Promise.resolve();

  constructor(stageKey: string, computerKey: string) {
    this.stageKey = stageKey;
    this.computerKey = computerKey;
    this.stageEl = document.createElement("div");
    this.stageEl.className = "inspector-terminal-stage ls-terminal-well";
    this.stageEl.dataset.stageKey = stageKey;

    const savedSelected = readLocal<string | undefined>(
      STORAGE_KEYS.selectedTerminal(stageKey),
      undefined,
    );

    this.store = createStore<TerminalStageSnapshot>(() => ({
      terminals: [],
      activeId: savedSelected,
      warmIds: [],
      fontSize: readTerminalFontSize(),
      loading: false,
      restore: {},
      alerts: {},
    }));

    this.codeFontUnsub = codeFontStore.subscribe((next, prev) => {
      let changed = false;
      if (next.fontSize !== prev.fontSize) {
        if (this.store.getState().fontSize !== next.fontSize) {
          this.store.setState({ fontSize: next.fontSize });
        }
        for (const warm of this.warmSessions.values()) {
          warm.surface.setFontSize(next.fontSize);
        }
        changed = true;
      }
      if (next.fontFamily !== prev.fontFamily) {
        for (const warm of this.warmSessions.values()) {
          warm.surface.setFontFamily(next.fontFamily);
        }
        changed = true;
      }
      if (changed) {
        this.fitActive();
      }
    });

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => {
        this.scheduleFitActive();
      });
      this.resizeObserver.observe(this.stageEl);
    }
  }

  /** Where a clicked URL goes; the mounted panel routes loopback URLs to the preview tab. */
  setLinkHandler(handler: ((url: string) => void) | undefined): void {
    this.linkHandler = handler;
  }

  private scheduleFitActive(): void {
    if (typeof requestAnimationFrame === "function") {
      if (this.fitRafId) cancelAnimationFrame(this.fitRafId);
      this.fitRafId = requestAnimationFrame(() => {
        this.fitRafId = 0;
        this.fitActive();
      });
    } else {
      this.fitActive();
    }
  }

  private setRestore(terminalId: string, state: TerminalRestoreState | undefined): void {
    const current = this.store.getState().restore;
    if (!state && !(terminalId in current)) return;
    const next = { ...current };
    if (state) next[terminalId] = state;
    else delete next[terminalId];
    this.store.setState({ restore: next });
  }

  private setAlert(terminalId: string, tone: TerminalAlertTone | undefined): void {
    const current = this.store.getState().alerts;
    if (!tone) {
      if (!(terminalId in current)) return;
      const next = { ...current };
      delete next[terminalId];
      this.store.setState({ alerts: next });
      return;
    }
    // An error badge takes priority over a bell badge on the same background terminal.
    if (current[terminalId] === "error" && tone === "bell") return;
    if (current[terminalId] === tone) return;
    this.store.setState({ alerts: { ...current, [terminalId]: tone } });
  }

  private isTerminalVisible(terminalId: string): boolean {
    for (const visibleId of this.activeStageOwners.values()) {
      if (visibleId === terminalId) return true;
    }
    return false;
  }

  /** Tracks which terminal is currently visible to the user so background bells/errors badge inactive tabs. */
  setStageActive(owner: object, active: boolean, terminalId?: string): void {
    if (!active) {
      this.activeStageOwners.delete(owner);
      return;
    }
    const target = terminalId ?? this.store.getState().activeId;
    this.activeStageOwners.set(owner, target);
    if (target) {
      this.setAlert(target, undefined);
    }
  }

  clearTerminalAlert(terminalId: string): void {
    this.setAlert(terminalId, undefined);
  }

  notifyTerminalBell(terminalId: string): void {
    if (this.isTerminalVisible(terminalId)) return;
    this.setAlert(terminalId, "bell");
  }

  private applyEnded(info: TerminalInfo | undefined): void {
    if (!info) return;
    const warm = this.warmSessions.get(info.id);
    warm?.surface.setInputEnabled(!terminalEnded(info));
  }

  bindConnection(connection: Connection | undefined): void {
    if (this.connection === connection) return;

    this.connectionUnsub?.();
    this.connectionUnsub = undefined;
    this.connection = connection;
    this.listLoadedForConnection = false;

    if (connection) {
      const offChanged = connection.link.on("terminal.changed", (payload) => {
        const prev = this.store.getState().terminals;
        if (payload.closed) {
          const nextList = prev.filter((t) => t.id !== payload.terminal.id);
          this.evictWarmSession(payload.terminal.id, false);
          this.setAlert(payload.terminal.id, undefined);
          const curActive = this.store.getState().activeId;
          const nextActive =
            curActive === payload.terminal.id ? nextList[0]?.id : curActive;
          this.store.setState({
            terminals: nextList,
            activeId: nextActive,
          });
          if (nextActive) {
            this.selectTerminal(nextActive);
          }
          return;
        }
        const prevTerm = prev.find((t) => t.id === payload.terminal.id);
        const exists = Boolean(prevTerm);
        const nextList = exists
          ? prev.map((t) =>
              t.id === payload.terminal.id ? payload.terminal : t,
            )
          : [...prev, payload.terminal];
        this.store.setState({ terminals: nextList });
        this.applyEnded(payload.terminal);
        if (
          payload.terminal.exitCode != null &&
          payload.terminal.exitCode !== 0 &&
          prevTerm?.exitCode !== payload.terminal.exitCode &&
          !this.isTerminalVisible(payload.terminal.id)
        ) {
          this.setAlert(payload.terminal.id, "error");
        }
      });

      const offOutput = connection.link.on("terminal.output", (payload) => {
        const warm = this.warmSessions.get(payload.terminalId);
        if (!warm || warm.disposed) return;
        warm.lastActivityAt = Date.now();
        if (warm.replaying) {
          if (warm.overflowed) return;
          const byteLen = payload.data.length;
          warm.queuedChunks.push({ seq: payload.seq, data: payload.data });
          warm.queuedBytes += byteLen;
          if (warm.queuedBytes > MAX_TERMINAL_QUEUE_BYTES) {
            warm.overflowed = true;
            warm.queuedChunks.length = 0;
            warm.queuedBytes = 0;
          }
          return;
        }
        if (payload.seq <= warm.lastSeq) return;
        warm.lastSeq = payload.seq;
        if (typeof payload.frame === "number") warm.lastFrame = payload.frame;
        void writeTerminal(warm.surface.replayTarget, payload.data);
      });

      // The host attaches a terminal to one connection; after a reconnect nothing streams
      // until each open terminal is attached again (as the web console does).
      const offOnline =
        typeof connection.link.onOnline === "function"
          ? connection.link.onOnline(() => this.reattachAll())
          : () => undefined;

      this.connectionUnsub = () => {
        offChanged();
        offOutput();
        offOnline();
      };

      if (this.warmSessions.size > 0) this.reattachAll();
    }
  }

  private reattachAll(): void {
    for (const warm of this.warmSessions.values()) {
      if (!warm.disposed) void this.attachAndReplay(warm, false);
    }
  }

  /** Retry after a failed restore, from a fresh snapshot. */
  retryRestore(terminalId: string): void {
    const warm = this.warmSessions.get(terminalId);
    if (warm && !warm.disposed) {
      void this.attachAndReplay(warm, true);
      return;
    }
    this.ensureWarmMounted(terminalId);
  }

  attachToSlot(slotEl: HTMLElement): void {
    safeMoveOrAppend(slotEl, this.stageEl);
    this.syncHostVisibility();
    this.fitActive();
  }

  /**
   * Called in `useLayoutEffect` cleanup right before an active dock slot unmounts so `stageEl`
   * stays connected in `document.body` via `moveBefore` instead of detaching with the unmounting slot.
   */
  parkBeforeUnmount(slotEl: HTMLElement): void {
    if (this.stageEl.parentElement !== slotEl || !this.stageEl.isConnected) {
      return;
    }
    const parking = ensureStageParkingRoot();
    if (parking) {
      safeMoveOrAppend(parking, this.stageEl);
    }
  }

  async refreshList(autoOpenOpts?: {
    cwd?: string;
    sessionId?: string;
  }): Promise<void> {
    if (
      this.listLoadedForConnection &&
      this.store.getState().terminals.length > 0 &&
      autoOpenOpts?.sessionId === this.lastSessionId
    ) {
      return;
    }

    if (this.refreshInFlight) {
      await this.refreshInFlight;
      if (this.store.getState().terminals.length > 0 || !autoOpenOpts?.cwd) {
        return;
      }
    }

    const run = (async () => {
      const conn = this.connection;
      if (!conn) return;
      this.store.setState({ loading: true });
      try {
        const res = await conn.link.call("terminals.list", {});
        this.listLoadedForConnection = true;
        const list = Array.isArray(res?.terminals) ? res.terminals : [];
        const curActive = this.store.getState().activeId;
        const sessionChanged =
          autoOpenOpts?.sessionId !== undefined &&
          autoOpenOpts.sessionId !== this.lastSessionId;
        this.lastSessionId = autoOpenOpts?.sessionId;
        const sessionTerminal = autoOpenOpts?.sessionId
          ? list.find((t) => t.sessionId === autoOpenOpts.sessionId)?.id
          : undefined;
        // Moving to another session shows that session's shell, when it has one.
        const validActive =
          (sessionChanged ? sessionTerminal : undefined) ??
          (curActive && list.some((t) => t.id === curActive)
            ? curActive
            : list.find(
                (t) =>
                  (autoOpenOpts?.sessionId &&
                    t.sessionId === autoOpenOpts.sessionId) ||
                  (autoOpenOpts?.cwd && t.cwd === autoOpenOpts.cwd),
              )?.id ?? list[0]?.id);

        this.store.setState({
          terminals: list,
          activeId: validActive,
          loading: false,
        });

        if (validActive) {
          this.selectTerminal(validActive);
          return;
        }

        if (list.length === 0 && autoOpenOpts?.cwd) {
          const key = `${autoOpenOpts.sessionId ?? ""}:${autoOpenOpts.cwd}`;
          if (!this.autoOpenedCwds.has(key)) {
            this.autoOpenedCwds.add(key);
            await this.createTerminal({
              cwd: autoOpenOpts.cwd,
              sessionId: autoOpenOpts.sessionId,
            }).catch(() => undefined);
          }
        }
      } catch {
        this.store.setState({ loading: false });
      }
    })();

    this.refreshInFlight = run;
    try {
      await run;
    } finally {
      if (this.refreshInFlight === run) {
        this.refreshInFlight = undefined;
      }
    }
  }

  /** Throws the host's error so the caller can show it. */
  async createTerminal(opts?: {
    cwd?: string;
    sessionId?: string;
    command?: string;
  }): Promise<TerminalInfo | undefined> {
    const conn = this.connection;
    if (!conn) return undefined;

    const machine = conn.store.getState().machine;
    const supportsSessionTerminals = hasHostFeature(machine, "sessionTerminals");
    const res = await conn.link.call("terminals.create", {
      cwd: opts?.cwd,
      sessionId: supportsSessionTerminals ? opts?.sessionId : undefined,
      command: opts?.command,
      cols: 80,
      rows: 24,
    });

    const created = res.terminal;
    const prev = this.store.getState().terminals;
    const nextList = prev.some((t) => t.id === created.id)
      ? prev
      : [...prev, created];
    this.store.setState({
      terminals: nextList,
      activeId: created.id,
    });
    this.selectTerminal(created.id);
    return created;
  }

  /**
   * Runs a code block's command, in the terminal the session's previous one ran in when that is
   * back at its prompt, in a new terminal otherwise. Anything left typed at the prompt is dropped.
   */
  runCommand(opts: {
    cwd?: string;
    sessionId?: string;
    command: string;
  }): Promise<TerminalInfo | undefined> {
    // One at a time: two blocks clicked together must not both find the same prompt free.
    const run = this.runQueue.then(() => this.runCommandNow(opts));
    this.runQueue = run.catch(() => undefined);
    return run;
  }

  private async runCommandNow(opts: {
    cwd?: string;
    sessionId?: string;
    command: string;
  }): Promise<TerminalInfo | undefined> {
    const key = opts.sessionId ?? `cwd:${opts.cwd ?? ""}`;
    const previousId = this.runTerminals.get(key);
    const reusable = previousId ? await this.terminalAtPrompt(previousId) : undefined;
    const conn = this.connection;
    if (reusable && conn) {
      this.selectTerminal(reusable.id);
      const warm = this.warmSessions.get(reusable.id);
      if (warm) warm.lastActivityAt = Date.now();
      await conn.link.call("terminals.input", {
        terminalId: reusable.id,
        data: `${CLEAR_SHELL_INPUT}${opts.command}\r`,
      });
      if (warm) warm.lastActivityAt = Date.now();
      return reusable;
    }
    const created = await this.createTerminal(opts);
    if (created) this.runTerminals.set(key, created.id);
    return created;
  }

  /** The terminal, if a shell is waiting for input in it. In doubt it isn't: ^C would stop what runs. */
  private async terminalAtPrompt(terminalId: string): Promise<TerminalInfo | undefined> {
    const conn = this.connection;
    const known = this.store.getState().terminals.find((t) => t.id === terminalId);
    if (!conn || !known || terminalEnded(known)) return undefined;
    // Only a mounted terminal's modes are known; one put away is restored first.
    if (!this.warmSessions.has(terminalId)) this.selectTerminal(terminalId);

    const startedAt = Date.now();
    while (Date.now() - startedAt < PROMPT_WAIT_MS) {
      const warm = this.warmSessions.get(terminalId);
      if (!warm || warm.disposed || this.connection !== conn) return undefined;
      if (this.store.getState().restore[terminalId]?.status === "failed") return undefined;
      const now = Date.now();
      const settled = now - warm.lastActivityAt >= PROMPT_SETTLE_MS;
      if (!warm.replaying && !warm.surface.bracketedPaste()) {
        // A command that keeps printing never settles; don't hold the click for it.
        if (settled || now - startedAt >= PROMPT_SETTLE_MS) return undefined;
      } else if (!warm.replaying && settled) {
        const seenAt = warm.lastActivityAt;
        // Other programs (a REPL, an editor) wait for input the same way: ask what is in front now.
        const { terminals } = await conn.link.call("terminals.list", {});
        const info = terminals.find((t) => t.id === terminalId);
        if (!info || terminalEnded(info) || !REUSABLE_SHELLS.has(info.title.replace(/^-/, ""))) {
          return undefined;
        }
        if (
          !warm.disposed &&
          !warm.replaying &&
          warm.lastActivityAt === seenAt &&
          this.connection === conn
        ) {
          return info;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, PROMPT_POLL_MS));
    }
    return undefined;
  }

  selectTerminal(terminalId: string): void {
    saveLocal(STORAGE_KEYS.selectedTerminal(this.stageKey), terminalId);
    const { warmIds } = this.store.getState();
    const { next, evicted } = touchTerminalLru(
      warmIds,
      terminalId,
      MAX_WARM_TERMINALS,
    );

    for (const evictedId of evicted) {
      this.evictWarmSession(evictedId, true);
    }

    this.store.setState({
      activeId: terminalId,
      warmIds: next,
    });
    if (this.activeStageOwners.size > 0) {
      for (const [owner, existingId] of this.activeStageOwners) {
        if (!existingId) {
          this.activeStageOwners.set(owner, terminalId);
        }
      }
      if (this.isTerminalVisible(terminalId)) {
        this.setAlert(terminalId, undefined);
      }
    }

    this.ensureWarmMounted(terminalId);
    this.syncHostVisibility();
    this.fitActive();
  }

  getSelectionText(terminalId?: string): string {
    const id = terminalId ?? this.store.getState().activeId;
    if (!id) return "";
    return this.warmSessions.get(id)?.surface.getSelection() ?? "";
  }

  clearTerminal(terminalId?: string): void {
    const id = terminalId ?? this.store.getState().activeId;
    if (!id) return;
    this.warmSessions.get(id)?.surface.clear();
  }

  async pasteToActive(text: string): Promise<void> {
    if (!text) return;
    const activeId = this.store.getState().activeId;
    if (!activeId) return;
    const warm = this.warmSessions.get(activeId);
    if (warm && !warm.disposed) {
      warm.surface.paste(text);
      return;
    }
    if (this.connection) {
      await this.connection.link
        .call("terminals.input", { terminalId: activeId, data: text })
        .catch(() => undefined);
    }
  }

  searchTerminal(query: string, terminalId?: string): TerminalSearchMatch[] {
    const id = terminalId ?? this.store.getState().activeId;
    if (!id) return [];
    const warm = this.warmSessions.get(id);
    if (!warm || warm.disposed) return [];
    return searchTerminalLines(warm.surface.getBufferLines(), query);
  }

  selectTerminalMatch(match: TerminalSearchMatch | null, terminalId?: string): void {
    const id = terminalId ?? this.store.getState().activeId;
    if (!id) return;
    const warm = this.warmSessions.get(id);
    if (!warm || warm.disposed) return;
    if (!match) {
      warm.surface.clearSelection();
      return;
    }
    warm.surface.selectMatch(match.row, match.col, match.length);
  }

  async closeTerminal(terminalId: string): Promise<void> {
    const conn = this.connection;
    this.evictWarmSession(terminalId, false);
    const remaining = this.store
      .getState()
      .terminals.filter((t) => t.id !== terminalId);
    const nextWarm = this.store
      .getState()
      .warmIds.filter((id) => id !== terminalId);
    const nextActive =
      this.store.getState().activeId === terminalId
        ? remaining[0]?.id
        : this.store.getState().activeId;

    this.store.setState({
      terminals: remaining,
      warmIds: nextWarm,
      activeId: nextActive,
    });

    if (conn) {
      await conn.link
        .call("terminals.close", { terminalId })
        .catch(() => undefined);
    }
    if (nextActive) {
      this.selectTerminal(nextActive);
    }
  }

  setFontSize(nextSize: number): number {
    const clamped = saveTerminalFontSize(clampTerminalFontSize(nextSize));
    this.store.setState({ fontSize: clamped });
    for (const warm of this.warmSessions.values()) {
      warm.surface.setFontSize(clamped);
    }
    this.fitActive();
    return clamped;
  }

  fitActive(): void {
    const activeId = this.store.getState().activeId;
    if (!activeId) return;
    const warm = this.warmSessions.get(activeId);
    if (!warm || warm.disposed) return;
    const dims = warm.surface.fit();
    if (
      dims &&
      this.connection &&
      !terminalEnded(this.store.getState().terminals.find((t) => t.id === activeId)) &&
      (dims.cols !== warm.lastSentCols || dims.rows !== warm.lastSentRows)
    ) {
      warm.lastSentCols = dims.cols;
      warm.lastSentRows = dims.rows;
      void this.connection.link
        .call("terminals.resize", {
          terminalId: activeId,
          cols: dims.cols,
          rows: dims.rows,
        })
        .catch(() => undefined);
    }
  }

  focusActive(): void {
    const activeId = this.store.getState().activeId;
    if (!activeId) return;
    this.warmSessions.get(activeId)?.surface.focus();
  }

  /** Uploads into the active terminal's folder and types the quoted paths. Local host files/folders use their real disk path directly. */
  async uploadFilesToActive(
    files: readonly File[],
    fallbackDir?: string,
  ): Promise<TerminalUploadResult> {
    const conn = this.connection;
    const activeId = this.store.getState().activeId;
    const skipped: string[] = [];
    if (!conn || !activeId || files.length === 0) return { skipped };

    const termInfo = this.store
      .getState()
      .terminals.find((t) => t.id === activeId);
    const connState = conn.store.getState();
    const targetPlatform =
      connState.machine?.platform ?? conn.computer.machine.platform;
    const dir =
      termInfo?.cwd || fallbackDir || connState.machine?.home || "/tmp";
    const isLocalHost = conn.computer.key === DESKTOP_LOCAL;
    const uploadedPaths: string[] = [];

    for (const file of files) {
      if (isLocalHost) {
        const localPath = getPathForDroppedFile(file);
        if (localPath) {
          uploadedPaths.push(shellQuotePath(localPath, targetPlatform));
          continue;
        }
      }
      if (file.size > MAX_TERMINAL_UPLOAD_BYTES) {
        skipped.push(file.name);
        continue;
      }
      const uploaded = await uploadAttachmentBase64({
        dir,
        name: file.name,
        base64: await fileToBase64(file),
        callUpload: (params, timeoutMs) =>
          conn.link.call("fs.upload", params, timeoutMs),
      });
      uploadedPaths.push(shellQuotePath(uploaded.path, targetPlatform));
    }

    if (uploadedPaths.length > 0) {
      const joined = `${uploadedPaths.join(" ")} `;
      const warm = this.warmSessions.get(activeId);
      if (warm) {
        warm.surface.paste(joined);
      } else {
        await conn.link.call("terminals.input", {
          terminalId: activeId,
          data: joined,
        });
      }
    }
    return { skipped };
  }

  /** Pastes Finder/Explorer clipboard files into the active terminal (quotes local paths directly; uploads to remote hosts). */
  async pasteClipboardFilesToActive(
    entries: readonly DesktopClipboardFile[],
    fallbackDir?: string,
  ): Promise<TerminalUploadResult> {
    const conn = this.connection;
    const activeId = this.store.getState().activeId;
    const skipped: string[] = [];
    if (!conn || !activeId || entries.length === 0) return { skipped };

    const termInfo = this.store
      .getState()
      .terminals.find((t) => t.id === activeId);
    const connState = conn.store.getState();
    const targetPlatform =
      connState.machine?.platform ?? conn.computer.machine.platform;
    const dir =
      termInfo?.cwd || fallbackDir || connState.machine?.home || "/tmp";
    const isLocalHost = conn.computer.key === DESKTOP_LOCAL;
    const pastedPaths: string[] = [];

    for (const entry of entries) {
      if (isLocalHost) {
        pastedPaths.push(shellQuotePath(entry.path, targetPlatform));
        continue;
      }
      if (entry.isDir || entry.size > MAX_TERMINAL_UPLOAD_BYTES) {
        skipped.push(entry.name);
        continue;
      }
      const data = await readDesktopClipboardFileBytes(entry.path);
      const uploaded = await uploadAttachmentBase64({
        dir,
        name: data.name || entry.name,
        base64: data.base64,
        callUpload: (params, timeoutMs) =>
          conn.link.call("fs.upload", params, timeoutMs),
      });
      pastedPaths.push(shellQuotePath(uploaded.path, targetPlatform));
    }

    if (pastedPaths.length > 0) {
      const joined = `${pastedPaths.join(" ")} `;
      const warm = this.warmSessions.get(activeId);
      if (warm) {
        warm.surface.paste(joined);
      } else {
        await conn.link.call("terminals.input", {
          terminalId: activeId,
          data: joined,
        });
      }
    }
    return { skipped };
  }

  private ensureWarmMounted(terminalId: string): void {
    if (this.warmSessions.has(terminalId)) return;

    const hostEl = document.createElement("div");
    hostEl.className = "inspector-xterm-host";
    hostEl.dataset.terminalId = terminalId;
    hostEl.dataset.active = "true";
    this.stageEl.appendChild(hostEl);

    const fontSize = this.store.getState().fontSize;
    const fontFamily = codeFontStore.getState().fontFamily;
    const surface = mountXtermOrHeadless(hostEl, fontSize, fontFamily, {
      onUserInput: (data) => {
        if (!this.connection) return;
        const warm = this.warmSessions.get(terminalId);
        // Keystrokes typed over a half-restored screen would land in the wrong place.
        if (warm?.replaying) return;
        if (warm) warm.lastActivityAt = Date.now();
        void this.connection.link
          .call("terminals.input", { terminalId, data })
          .catch(() => undefined);
      },
      onOpenLink: (url) => {
        if (this.linkHandler) this.linkHandler(url);
      },
      onBell: () => {
        this.notifyTerminalBell(terminalId);
      },
    });

    const entry: WarmTerminalSession = {
      terminalId,
      hostEl,
      surface,
      lastSeq: 0,
      lastSentCols: 0,
      lastSentRows: 0,
      replaying: true,
      overflowed: false,
      generation: 0,
      queuedChunks: [],
      queuedBytes: 0,
      lastActivityAt: Date.now(),
      disposed: false,
    };

    this.warmSessions.set(terminalId, entry);
    void this.attachAndReplay(entry, true);
  }

  private async attachAndReplay(
    entry: WarmTerminalSession,
    fresh: boolean,
  ): Promise<void> {
    const conn = this.connection;
    if (!conn || entry.disposed) {
      entry.replaying = false;
      return;
    }
    const generation = ++entry.generation;
    const current = () =>
      !entry.disposed &&
      entry.generation === generation &&
      this.connection === conn;
    if (fresh) {
      entry.lastSeq = 0;
      entry.lastFrame = undefined;
    }
    entry.replaying = true;
    entry.overflowed = false;
    entry.queuedChunks.length = 0;
    entry.queuedBytes = 0;
    this.setRestore(entry.terminalId, { status: "restoring" });

    try {
      const attached = await conn.link.call("terminals.attach", {
        terminalId: entry.terminalId,
        replayFormat: "frames-v1",
        snapshot: true,
        ...(entry.lastSeq > 0 ? { fromSeq: entry.lastSeq } : {}),
        ...(entry.lastFrame !== undefined ? { fromFrame: entry.lastFrame } : {}),
      });
      if (!current()) return;

      await replayTerminal(
        entry.surface.replayTarget,
        attached,
        (afterFrame, throughFrame) =>
          conn.link.call("terminals.replay", {
            terminalId: entry.terminalId,
            afterFrame,
            throughFrame,
          }),
        current,
        {
          loadState: (snapshotId, offset) =>
            conn.link.call("terminals.state", {
              terminalId: entry.terminalId,
              snapshotId,
              offset,
            }),
        },
      );

      if (!current()) return;
      entry.lastSeq = attached.seq;
      entry.lastFrame =
        attached.state?.frame ?? attached.recording?.throughFrame ?? entry.lastFrame;

      const buffered = entry.queuedChunks.splice(0, entry.queuedChunks.length);
      entry.queuedBytes = 0;
      for (const chunk of buffered) {
        if (chunk.seq > entry.lastSeq) {
          entry.lastSeq = chunk.seq;
          await writeTerminal(entry.surface.replayTarget, chunk.data);
        }
      }
      if (!current()) return;
      if (entry.overflowed) {
        await this.attachAndReplay(entry, true);
        return;
      }

      entry.replaying = false;
      this.setRestore(entry.terminalId, undefined);
      this.applyEnded(attached.terminal);
      this.fitActive();
    } catch (error) {
      if (!current()) return;
      // A partial replay is not a valid base for live output or the next reconnect.
      entry.replaying = false;
      entry.lastSeq = 0;
      entry.lastFrame = undefined;
      entry.queuedChunks.length = 0;
      entry.queuedBytes = 0;
      this.setRestore(entry.terminalId, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private syncHostVisibility(): void {
    const activeId = this.store.getState().activeId;
    for (const [id, warm] of this.warmSessions) {
      warm.hostEl.dataset.active = id === activeId ? "true" : "false";
    }
  }

  private evictWarmSession(terminalId: string, detachOnHost: boolean): void {
    const warm = this.warmSessions.get(terminalId);
    if (!warm) return;
    warm.disposed = true;
    this.warmSessions.delete(terminalId);
    warm.surface.dispose();
    warm.hostEl.remove();
    this.setRestore(terminalId, undefined);

    if (detachOnHost && this.connection) {
      void this.connection.link
        .call("terminals.detach", { terminalId })
        .catch(() => undefined);
    }
  }

  disposeAll(): void {
    if (this.fitRafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.fitRafId);
      this.fitRafId = 0;
    }
    this.connectionUnsub?.();
    this.connectionUnsub = undefined;
    this.codeFontUnsub?.();
    this.codeFontUnsub = undefined;
    this.connection = undefined;
    this.linkHandler = undefined;
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    for (const id of [...this.warmSessions.keys()]) {
      this.evictWarmSession(id, false);
    }
    this.stageEl.remove();
  }
}

const stageControllers = new Map<string, TerminalStageController>();
let lifecycleCleanupBound = false;
let engineCleanupUnsub: (() => void) | undefined;
let beforeUnloadHandler: (() => void) | undefined;

function ensureStageLifecycleCleanup(): void {
  if (lifecycleCleanupBound) return;
  lifecycleCleanupBound = true;
  let knownComputers = new Set<string>();
  const syncKnown = () => {
    const snap = engine.state.getState();
    const current = new Set<string>();
    for (const comp of snap.computers) current.add(comp.key);
    if (snap.localComputer) current.add(snap.localComputer.key);
    if (snap.connection) current.add(snap.connection.computer.key);
    for (const prevKey of knownComputers) {
      if (!current.has(prevKey)) {
        disposeTerminalStagesForComputer(prevKey);
      }
    }
    knownComputers = current;
  };
  syncKnown();
  engineCleanupUnsub = engine.state.subscribe(syncKnown);
  if (typeof window !== "undefined") {
    beforeUnloadHandler = () => {
      disposeAllTerminalStages();
    };
    window.addEventListener("beforeunload", beforeUnloadHandler);
  }
}

export function getTerminalStageController(
  stageKey: string,
  computerKey = stageKey,
): TerminalStageController {
  ensureStageLifecycleCleanup();
  let controller = stageControllers.get(stageKey);
  if (!controller) {
    controller = new TerminalStageController(stageKey, computerKey);
    stageControllers.set(stageKey, controller);
  }
  return controller;
}

export function disposeTerminalStagesForComputer(computerKey: string): void {
  for (const [key, controller] of [...stageControllers.entries()]) {
    if (controller.computerKey === computerKey || key === computerKey) {
      stageControllers.delete(key);
      controller.disposeAll();
    }
  }
}

function disposeAllTerminalStages(): void {
  for (const controller of stageControllers.values()) {
    controller.disposeAll();
  }
  stageControllers.clear();
  if (stageParkingEl) {
    stageParkingEl.remove();
    stageParkingEl = null;
  }
}

export function resetTerminalStagesForTests(): void {
  disposeAllTerminalStages();
  engineCleanupUnsub?.();
  engineCleanupUnsub = undefined;
  if (beforeUnloadHandler && typeof window !== "undefined") {
    window.removeEventListener("beforeunload", beforeUnloadHandler);
    beforeUnloadHandler = undefined;
  }
  lifecycleCleanupBound = false;
}
