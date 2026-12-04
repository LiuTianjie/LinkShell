import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One entry of the menu bar item's menu. */
export type MenuBarEntry = { id: string; label: string } | { separator: true };

/** What the menu bar process reports: a click on an entry, or LinkShell opened again with it in front. */
export type MenuBarEvent = { t: "click"; id: string } | { t: "reopen" };

export type DesktopHostMode = "app" | "service";
export type MenuBarLocale = "zh" | "en" | "ja";

export interface TrayQuitLabels {
  quitWindow: string;
  quitAll: string;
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

export function serviceQuitLabels(locale: MenuBarLocale = "zh"): TrayQuitLabels {
  return SERVICE_QUIT_LABELS[locale] ?? SERVICE_QUIT_LABELS.zh;
}

/** Pure builder for tray / macOS menubar entries honoring `hostMode: "app" | "service"`. */
export function buildTrayMenuEntries(options: {
  hostMode: DesktopHostMode;
  locale?: MenuBarLocale;
  openLabel: string;
  settingsLabel: string;
  updateLabel: string;
  defaultQuitLabel: string;
}): MenuBarEntry[] {
  const entries: MenuBarEntry[] = [
    { id: "open", label: options.openLabel },
    { id: "manage", label: options.settingsLabel },
    { id: "update", label: options.updateLabel },
    { separator: true },
  ];
  if (options.hostMode === "service") {
    const labels = serviceQuitLabels(options.locale ?? "zh");
    entries.push({ id: "quit", label: labels.quitWindow });
    entries.push({ id: "quit-all", label: labels.quitAll });
  } else {
    entries.push({ id: "quit", label: options.defaultQuitLabel });
  }
  return entries;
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

export interface UpdateLabels { check: string; to: (version: string) => string; found: string }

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
  private menu: { tooltip: string; items: MenuBarEntry[] } = { tooltip: "LinkShell", items: [] };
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

  show(tooltip: string, items: MenuBarEntry[]): void {
    this.menu = { tooltip, items };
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
    socket.write(`${JSON.stringify({ t: "menu", ...this.menu })}\n`);
  }
}
