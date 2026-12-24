import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MenuItemConstructorOptions } from "electron";
import type { PageCommand } from "./command-queue.js";
import type { MainKey } from "./locale.js";

export type MenuBarBadge = "none" | "waiting" | "running";

/** One entry of the menu bar item's menu (backward-compatible with LinkShell.app `--menubar`). */
export type MenuBarEntry =
  | { separator: true }
  | { header: true; label: string }
  | { id?: string; label: string; enabled?: boolean; submenu?: MenuBarEntry[] };

/** What the menu bar process reports: a click on an entry, or LinkShell opened again with it in front. */
export type MenuBarEvent = { t: "click"; id: string } | { t: "reopen" };

export type DesktopHostMode = "app" | "service";
type MenuBarLocale = "zh" | "en" | "ja";

export interface MenuBarAttentionItem {
  id: string;
  label: string;
  kind: "waiting" | "running";
  computerKey: string;
  sessionId: string;
}

export interface MenuBarAttentionState {
  waitingCount: number;
  runningCount: number;
  items: MenuBarAttentionItem[];
}

export const ATTENTION_ITEM_ID_PREFIX = "attention:";

interface TrayQuitLabels {
  quitWindow: string;
  quitAll: string;
}

interface AttentionSectionLabels {
  waitingHeader: (count: number) => string;
  runningHeader: (count: number) => string;
  moreSessions: (count: number) => string;
  tooltipWaiting: (count: number) => string;
  tooltipRunning: (count: number) => string;
  tooltipBoth: (waiting: number, running: number) => string;
}

const SERVICE_QUIT_LABELS: Record<MenuBarLocale, TrayQuitLabels> = {
  zh: {
    quitWindow: "退出桌面窗口（保持后台服务运行）",
    quitAll: "停止后台服务并退出",
  },
  en: {
    quitWindow: "Quit Desktop Window (Keep Service Running)",
    quitAll: "Stop Background Service and Quit",
  },
  ja: {
    quitWindow: "デスクトップを終了（バックグラウンドサービスを維持）",
    quitAll: "バックグラウンドサービスを停止して終了",
  },
};

const ATTENTION_LABELS: Record<MenuBarLocale, AttentionSectionLabels> = {
  zh: {
    waitingHeader: (count) => `等你处理 (${count})`,
    runningHeader: (count) => `运行中 (${count})`,
    moreSessions: (count) => `更多会话 (${count})`,
    tooltipWaiting: (count) => `LinkShell — ${count} 个会话等你处理`,
    tooltipRunning: (count) => `LinkShell — ${count} 个会话运行中`,
    tooltipBoth: (waiting, running) => `LinkShell — ${waiting} 个等你处理，${running} 个运行中`,
  },
  en: {
    waitingHeader: (count) => `Waiting (${count})`,
    runningHeader: (count) => `Running (${count})`,
    moreSessions: (count) => `More Sessions (${count})`,
    tooltipWaiting: (count) => `LinkShell — ${count} waiting`,
    tooltipRunning: (count) => `LinkShell — ${count} running`,
    tooltipBoth: (waiting, running) => `LinkShell — ${waiting} waiting, ${running} running`,
  },
  ja: {
    waitingHeader: (count) => `対応待ち (${count})`,
    runningHeader: (count) => `実行中 (${count})`,
    moreSessions: (count) => `その他のセッション (${count})`,
    tooltipWaiting: (count) => `LinkShell — ${count} 件の対応待ち`,
    tooltipRunning: (count) => `LinkShell — ${count} 件実行中`,
    tooltipBoth: (waiting, running) => `LinkShell — 対応待ち ${waiting} 件・実行中 ${running} 件`,
  },
};

export function serviceQuitLabels(locale: MenuBarLocale = "zh"): TrayQuitLabels {
  return SERVICE_QUIT_LABELS[locale] ?? SERVICE_QUIT_LABELS.zh;
}

function clampNonNegInt(value: unknown, max = 9999): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(max, Math.floor(value)));
}

function sanitizeLabel(value: unknown, max = 120): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\0\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Validates an untrusted `setMenuBarAttention` payload from the renderer. */
export function parseMenuBarAttention(raw: unknown): MenuBarAttentionState {
  if (!raw || typeof raw !== "object") {
    return { waitingCount: 0, runningCount: 0, items: [] };
  }
  const body = raw as Record<string, unknown>;
  const waitingCount = clampNonNegInt(body.waitingCount);
  const runningCount = clampNonNegInt(body.runningCount);
  const rawItems = Array.isArray(body.items) ? body.items.slice(0, 20) : [];
  const items: MenuBarAttentionItem[] = [];
  const seen = new Set<string>();
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const id = sanitizeLabel(item.id, 160);
    const label = sanitizeLabel(item.label, 120);
    const kind = item.kind === "waiting" || item.kind === "running" ? item.kind : undefined;
    const computerKey = sanitizeLabel(item.computerKey, 160);
    const sessionId = sanitizeLabel(item.sessionId, 160);
    if (!id || !label || !kind || !computerKey || !sessionId || seen.has(id)) continue;
    seen.add(id);
    items.push({ id, label, kind, computerKey, sessionId });
  }
  return { waitingCount, runningCount, items };
}

export function menuBarBadgeForAttention(attention?: MenuBarAttentionState): MenuBarBadge {
  if (!attention) return "none";
  if (attention.waitingCount > 0 || attention.items.some((item) => item.kind === "waiting")) {
    return "waiting";
  }
  if (attention.runningCount > 0 || attention.items.some((item) => item.kind === "running")) {
    return "running";
  }
  return "none";
}

export function menuBarTooltipForAttention(
  attention?: MenuBarAttentionState,
  locale: MenuBarLocale = "zh",
): string {
  if (!attention) return "LinkShell";
  const labels = ATTENTION_LABELS[locale] ?? ATTENTION_LABELS.zh;
  const waiting = attention.waitingCount || attention.items.filter((i) => i.kind === "waiting").length;
  const running = attention.runningCount || attention.items.filter((i) => i.kind === "running").length;
  if (waiting > 0 && running > 0) return labels.tooltipBoth(waiting, running);
  if (waiting > 0) return labels.tooltipWaiting(waiting);
  if (running > 0) return labels.tooltipRunning(running);
  return "LinkShell";
}

const MAX_DIRECT_ATTENTION_ITEMS = 6;

/** Pure builder for tray / macOS menubar entries honoring `hostMode` and active session attention. */
export function buildTrayMenuEntries(options: {
  hostMode: DesktopHostMode;
  locale?: MenuBarLocale;
  openLabel: string;
  settingsLabel: string;
  updateLabel: string;
  defaultQuitLabel: string;
  attention?: MenuBarAttentionState;
}): MenuBarEntry[] {
  const locale = options.locale ?? "zh";
  const entries: MenuBarEntry[] = [];
  const attention = options.attention;

  if (attention) {
    const labels = ATTENTION_LABELS[locale] ?? ATTENTION_LABELS.zh;
    const waitingItems = attention.items.filter((item) => item.kind === "waiting");
    const runningItems = attention.items.filter((item) => item.kind === "running");
    const waitingTotal = Math.max(attention.waitingCount, waitingItems.length);
    const runningTotal = Math.max(attention.runningCount, runningItems.length);

    if (waitingTotal > 0 || runningTotal > 0) {
      let remainingDirect = MAX_DIRECT_ATTENTION_ITEMS;
      const overflow: MenuBarAttentionItem[] = [];

      if (waitingTotal > 0) {
        entries.push({ header: true, label: labels.waitingHeader(waitingTotal) });
        for (const item of waitingItems) {
          if (remainingDirect > 0) {
            entries.push({ id: `${ATTENTION_ITEM_ID_PREFIX}${item.id}`, label: item.label });
            remainingDirect -= 1;
          } else {
            overflow.push(item);
          }
        }
      }

      if (runningTotal > 0) {
        entries.push({ header: true, label: labels.runningHeader(runningTotal) });
        for (const item of runningItems) {
          if (remainingDirect > 0) {
            entries.push({ id: `${ATTENTION_ITEM_ID_PREFIX}${item.id}`, label: item.label });
            remainingDirect -= 1;
          } else {
            overflow.push(item);
          }
        }
      }

      if (overflow.length > 0) {
        entries.push({
          label: labels.moreSessions(overflow.length),
          submenu: overflow.map((item) => ({
            id: `${ATTENTION_ITEM_ID_PREFIX}${item.id}`,
            label: item.label,
          })),
        });
      }

      entries.push({ separator: true });
    }
  }

  entries.push(
    { id: "open", label: options.openLabel },
    { id: "manage", label: options.settingsLabel },
    { id: "update", label: options.updateLabel },
    { separator: true },
  );
  if (options.hostMode === "service") {
    const labels = serviceQuitLabels(locale);
    entries.push({ id: "quit", label: labels.quitWindow });
    entries.push({ id: "quit-all", label: labels.quitAll });
  } else {
    entries.push({ id: "quit", label: options.defaultQuitLabel });
  }
  return entries;
}

export interface ApplicationMenuOptions {
  hostMode: DesktopHostMode;
  locale: MenuBarLocale;
  packaged: boolean;
  t: (key: MainKey, params?: Record<string, string | number>) => string;
  openManagement: (page?: string) => void;
  showWindow: () => void;
  checkUpdates: () => void;
  closeTab: () => void;
  toggleFullScreen: () => void;
  command: (detail: PageCommand) => void;
  quit: () => void;
  quitAll: () => void;
}

/**
 * Pure builder for the macOS native application menu bar (`LinkShell / File / Edit / View / Go / Window / Help`).
 * Renderer-handled and edit-conflicting shortcuts (notably `Cmd+[` and `Cmd+]`) set `registerAccelerator: false`
 * so text fields, IME composition, modals, and remote desktop (`setIgnoreMenuShortcuts`) are never hijacked.
 */
export function buildApplicationMenuTemplate(options: ApplicationMenuOptions): MenuItemConstructorOptions[] {
  const { hostMode, locale, packaged, t } = options;
  const serviceLabels = serviceQuitLabels(locale);
  const quitItems: MenuItemConstructorOptions[] =
    hostMode === "service"
      ? [
          { label: serviceLabels.quitWindow, accelerator: "CmdOrCtrl+Q", click: options.quit },
          { label: serviceLabels.quitAll, click: options.quitAll },
        ]
      : [{ label: t("menu.quit"), accelerator: "CmdOrCtrl+Q", click: options.quit }];

  const dispatch = (detail: PageCommand) => () => {
    options.showWindow();
    options.command(detail);
  };

  return [
    {
      label: "LinkShell",
      submenu: [
        { label: t("menu.about"), role: "about" },
        { type: "separator" },
        {
          label: t("menu.settings"),
          accelerator: "CmdOrCtrl+,",
          click: () => {
            options.openManagement("settings");
            options.showWindow();
          },
        },
        {
          label: t("menu.checkUpdates"),
          click: () => {
            options.openManagement("updates");
            options.showWindow();
            options.checkUpdates();
          },
        },
        { type: "separator" },
        { label: t("menu.hide"), role: "hide" },
        { label: t("menu.hideOthers"), role: "hideOthers" },
        { label: t("menu.showAll"), role: "unhide" },
        { type: "separator" },
        ...quitItems,
      ],
    },
    {
      label: t("menu.file"),
      submenu: [
        {
          label: t("menu.newSession"),
          accelerator: "CmdOrCtrl+N",
          registerAccelerator: false,
          click: dispatch({ command: "new-session" }),
        },
        {
          label: t("menu.reopenClosedTab"),
          accelerator: "CmdOrCtrl+Shift+T",
          registerAccelerator: false,
          click: dispatch({ command: "reopen-closed-tab" }),
        },
        { type: "separator" },
        { label: t("menu.closeTab"), accelerator: "CmdOrCtrl+W", click: options.closeTab },
      ],
    },
    {
      label: t("menu.edit"),
      submenu: [
        { label: t("menu.undo"), role: "undo" },
        { label: t("menu.redo"), role: "redo" },
        { type: "separator" },
        { label: t("menu.cut"), role: "cut" },
        { label: t("menu.copy"), role: "copy" },
        { label: t("menu.paste"), role: "paste" },
        { label: t("menu.pasteMatch"), role: "pasteAndMatchStyle" },
        { label: t("menu.selectAll"), role: "selectAll" },
      ],
    },
    {
      label: t("menu.view"),
      submenu: [
        {
          label: t("menu.toggleSidebar"),
          accelerator: "CmdOrCtrl+B",
          registerAccelerator: false,
          click: dispatch({ command: "toggle-sidebar" }),
        },
        {
          label: t("menu.toggleInspector"),
          accelerator: "CmdOrCtrl+Alt+B",
          registerAccelerator: false,
          click: dispatch({ command: "toggle-inspector" }),
        },
        {
          label: t("menu.toggleBottomTerminal"),
          accelerator: "CmdOrCtrl+J",
          registerAccelerator: false,
          click: dispatch({ command: "toggle-bottom-terminal" }),
        },
        { type: "separator" },
        { label: t("menu.resetZoom"), role: "resetZoom" },
        { label: t("menu.zoomIn"), role: "zoomIn" },
        { label: t("menu.zoomOut"), role: "zoomOut" },
        { type: "separator" },
        { label: t("menu.fullScreen"), accelerator: "Ctrl+Command+F", click: options.toggleFullScreen },
        ...(packaged ? [] : [{ type: "separator" as const }, { label: t("menu.devTools"), role: "toggleDevTools" as const }]),
      ],
    },
    {
      label: t("menu.go"),
      submenu: [
        {
          label: t("menu.commandCenter"),
          accelerator: "CmdOrCtrl+K",
          registerAccelerator: false,
          click: dispatch({ command: "command-center" }),
        },
        { type: "separator" },
        {
          label: t("menu.goBack"),
          accelerator: "CmdOrCtrl+[",
          registerAccelerator: false,
          click: dispatch({ command: "go-back" }),
        },
        {
          label: t("menu.goForward"),
          accelerator: "CmdOrCtrl+]",
          registerAccelerator: false,
          click: dispatch({ command: "go-forward" }),
        },
      ],
    },
    {
      label: t("menu.window"),
      role: "windowMenu",
      submenu: [
        { label: t("menu.minimize"), role: "minimize" },
        { label: t("menu.zoom"), role: "zoom" },
        { type: "separator" },
        { label: t("menu.front"), role: "front" },
      ],
    },
    {
      label: t("menu.help"),
      role: "help",
      submenu: [
        {
          label: t("menu.shortcutsHelp"),
          click: dispatch({ command: "shortcuts-help" }),
        },
      ],
    },
  ];
}

/**
 * What the updater has found, from its events (Sparkle's and the Windows check's): a version,
 * "" for one whose number wasn't given, undefined for none. Other events leave it as it was.
 */
export function updateFound(previous: string | undefined, name: string, version?: unknown): string | undefined {
  if (name === "available") return typeof version === "string" ? version : previous ?? "";
  if (name === "current") return undefined;
  return previous;
}

interface UpdateLabels { check: string; to: (version: string) => string; found: string }

const ZH_UPDATE_LABELS: UpdateLabels = { check: "检查更新…", to: (version) => `更新到 ${version}…`, found: "有新版本…" };

export function updateLabel(found: string | undefined, labels: UpdateLabels = ZH_UPDATE_LABELS): string {
  if (found === undefined) return labels.check;
  return found ? labels.to(found) : labels.found;
}

function openMenuBar(bundle: string, socket: string): void {
  // -n: an instance of its own beside this one; -g: without taking the focus.
  // Pass --home when LINKSHELL_HOME is set so process-inventory scopes menubar helpers accurately.
  const homeArgs = process.env.LINKSHELL_HOME ? ["--home", process.env.LINKSHELL_HOME] : [];
  const child = spawn("/usr/bin/open", ["-n", "-g", "-a", bundle, "--args", "--menubar", socket, ...homeArgs], { stdio: "ignore", detached: true });
  child.on("error", () => { /* Not connecting in time is what counts: it is opened again. */ });
  child.unref();
}

/** The complete lines of `buffer` as the menu bar process's events, and what is left after them. */
export function menuBarEvents(buffer: string): { events: MenuBarEvent[]; rest: string } {
  const lines = buffer.split("\n");
  const rest = lines.pop() ?? "";
  const events: MenuBarEvent[] = [];
  for (const line of lines) {
    let message: unknown;
    try { message = JSON.parse(line); } catch { continue; }
    if (!message || typeof message !== "object") continue;
    const { t, id } = message as Record<string, unknown>;
    if (t === "click" && typeof id === "string") events.push({ t, id });
    else if (t === "reopen") events.push({ t });
  }
  return { events, rest };
}

/**
 * The Mac's menu bar item. macOS draws one only for a process running the bundle's main
 * executable, the Swift `LinkShell`; this process is `LinkShell Desktop`, so a Tray made here is
 * never shown. The system opens LinkShell.app again with `--menubar <socket>`, as the Host opens
 * it for the screen; that process shows the menu sent to it and ends when the socket closes.
 */
export class MenuBar {
  private server?: Server;
  private owner?: Socket;
  private menu: { tooltip: string; items: MenuBarEntry[]; badge?: MenuBarBadge } = { tooltip: "LinkShell", items: [] };
  private stopped = false;
  private starts = 0;
  private timer?: NodeJS.Timeout;
  readonly path = join(tmpdir(), `linkshell-menubar-${process.pid}-${randomBytes(4).toString("hex")}.sock`);

  constructor(
    private readonly bundle: string,
    private readonly on: (event: MenuBarEvent) => void,
    private readonly log: (message: string) => void,
    private readonly launch: (bundle: string, socket: string) => void = openMenuBar,
  ) {}

  start(): void {
    if (this.server || this.stopped) return;
    this.server = createServer((socket) => this.connected(socket));
    this.server.on("error", (error) => this.log(`[menubar] ${error.message}`));
    this.server.listen(this.path, () => {
      if (process.platform !== "win32") {
        try { chmodSync(this.path, 0o600); } catch {}
      }
      this.open();
    });
  }

  show(tooltip: string, items: MenuBarEntry[], badge?: MenuBarBadge): void {
    this.menu = badge !== undefined ? { tooltip, items, badge } : { tooltip, items };
    if (this.owner) this.send(this.owner);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    if (this.owner && !this.owner.destroyed) {
      try { this.owner.write('{"t":"shutdown"}\n'); } catch {}
    }
    this.owner?.destroy();
    this.server?.close();
    rmSync(this.path, { force: true });
  }

  private open(): void {
    if (this.stopped) return;
    this.starts += 1;
    try {
      this.launch(this.bundle, this.path);
    } catch (error) {
      this.log(`[menubar] open: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.retry(15_000);
  }

  /** Opens it again unless it has connected by then; a few times only, each wait longer. */
  private retry(after: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.stopped || this.owner) return;
      if (this.starts >= 5) { this.log("[menubar] the menu bar item did not start"); return; }
      this.open();
    }, after);
  }

  private connected(socket: Socket): void {
    // LaunchServices may finish several queued -n launches together after login. Only
    // the elected connection gets a menu; late helpers see EOF without drawing an icon.
    if (this.stopped || this.owner) { socket.destroy(); return; }
    this.owner = socket;
    clearTimeout(this.timer);
    const connectedAt = Date.now();
    this.send(socket);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      const { events, rest } = menuBarEvents(buffer + chunk);
      buffer = rest;
      for (const event of events) this.on(event);
    });
    socket.on("error", () => { /* "close" follows. */ });
    socket.on("close", () => {
      this.owner = undefined;
      // The give-up limit is for an item that never starts or crashes at once, not for one that
      // ran for a while: otherwise a few crashes over days would leave no menu bar item at all.
      if (Date.now() - connectedAt > 60_000) this.starts = 0;
      // Quit from Activity Monitor, or crashed: the item comes back.
      if (!this.stopped) this.retry(1000 * Math.max(1, this.starts));
    });
  }

  private send(socket: Socket): void {
    const payload =
      this.menu.badge !== undefined
        ? { t: "menu", tooltip: this.menu.tooltip, items: this.menu.items, badge: this.menu.badge }
        : { t: "menu", tooltip: this.menu.tooltip, items: this.menu.items };
    socket.write(`${JSON.stringify(payload)}\n`);
  }
}
