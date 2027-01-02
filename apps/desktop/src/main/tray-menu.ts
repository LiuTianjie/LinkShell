import { existsSync } from "node:fs";
import { join } from "node:path";
import { app, Menu, nativeImage, Notification, Tray, type BrowserWindow, type MenuItemConstructorOptions } from "electron";
import type { PageCommand } from "./command-queue.js";
import type { MainKey, MainLocale } from "./locale.js";
import {
  ATTENTION_ITEM_ID_PREFIX,
  buildApplicationMenuTemplate,
  buildTrayMenuEntries,
  MenuBar,
  menuBarBadgeForAttention,
  menuBarTooltipForAttention,
  parseMenuBarAttention,
  updateFound,
  updateLabel,
  type DesktopHostMode,
  type MenuBarAttentionState,
  type MenuBarEntry,
  type MenuBarEvent,
} from "./menubar.js";
import { approvalCommand, notificationContent, parseNotification, shouldNotify } from "./notify.js";
import type { Runtime } from "./runtime.js";
import type { SettingsStore } from "./settings-store.js";

interface TrayMenuDeps {
  mac: boolean;
  windows: boolean;
  runtime: Runtime;
  settings: SettingsStore;
  t: (key: MainKey, params?: Record<string, string | number>) => string;
  getLocale?: () => MainLocale;
  getHostMode?: () => DesktopHostMode;
  quitAll?: () => void;
  getWindow: () => BrowserWindow | undefined;
  isVisible: () => boolean;
  showWindow: () => void;
  openWorkspace: () => void;
  openManagement: (page?: string) => void;
  checkUpdates: () => void;
  closeTab: () => void;
  toggleFullScreen: () => void;
  command: (detail: PageCommand) => void;
}

function escapeElectronLabel(label: string): string {
  return label.replaceAll("&", "&&");
}

function toElectronTrayTemplate(
  entries: MenuBarEntry[],
  onClick: (id: string) => void,
  depth = 0,
): MenuItemConstructorOptions[] {
  return entries.map((entry): MenuItemConstructorOptions => {
    if ("separator" in entry) return { type: "separator" };
    if ("header" in entry) return { label: escapeElectronLabel(entry.label), enabled: false };
    if (Array.isArray(entry.submenu) && depth < 3) {
      return {
        label: escapeElectronLabel(entry.label),
        enabled: entry.enabled !== false,
        submenu: toElectronTrayTemplate(entry.submenu, onClick, depth + 1),
      };
    }
    const id = entry.id;
    return {
      label: escapeElectronLabel(entry.label),
      enabled: entry.enabled !== false && Boolean(id),
      ...(id ? { click: () => onClick(id) } : {}),
    };
  });
}

/**
 * Owns the native macOS MenuBar / Windows Tray, localized Application Menu,
 * Context Menus, and OS Notifications.
 */
export class TrayMenuController {
  private tray?: Tray;
  private menuBar?: MenuBar;
  private updateAvailable?: string;
  private hostModeOverride?: DesktopHostMode;
  private attention?: MenuBarAttentionState;
  private attentionSignature = "";
  private readonly attentionTargets = new Map<string, { computerKey: string; sessionId: string }>();
  private readonly notifications = new Map<string, Notification>();

  constructor(private readonly deps: TrayMenuDeps) {}

  getHostMode(): DesktopHostMode {
    return this.hostModeOverride ?? this.deps.getHostMode?.() ?? this.deps.settings.hostMode() ?? "app";
  }

  setHostMode(mode: DesktopHostMode): void {
    if (this.hostModeOverride === mode) return;
    this.hostModeOverride = mode;
    this.updateTray();
    this.installMenu();
  }

  getUpdateAvailable(): string | undefined {
    return this.updateAvailable;
  }

  setAttention(raw: unknown): void {
    const parsed = parseMenuBarAttention(raw);
    const sig = JSON.stringify(parsed);
    if (sig === this.attentionSignature) return;
    this.attentionSignature = sig;
    this.attention = parsed.waitingCount > 0 || parsed.runningCount > 0 || parsed.items.length > 0 ? parsed : undefined;
    this.attentionTargets.clear();
    for (const item of parsed.items) {
      this.attentionTargets.set(`${ATTENTION_ITEM_ID_PREFIX}${item.id}`, {
        computerKey: item.computerKey,
        sessionId: item.sessionId,
      });
    }
    this.updateTray();
  }

  start(): void {
    if (this.menuBar || this.tray) return;
    const { mac, runtime } = this.deps;
    this.installMenu();
    const iconPath = join(app.getAppPath(), mac ? "assets/trayTemplate.png" : "assets/tray.png");
    if (mac && runtime.bundle) {
      this.menuBar = new MenuBar(runtime.bundle, (event) => this.onMenuBarEvent(event), (message) => console.error(message));
      this.menuBar.start();
      this.updateTray();
    } else if (existsSync(iconPath)) {
      const icon = nativeImage.createFromPath(iconPath);
      if (mac) icon.setTemplateImage(true);
      this.tray = new Tray(icon);
      if (!mac) {
        this.tray.setToolTip("LinkShell");
        this.tray.on("click", () => this.deps.showWindow());
      }
      this.updateTray();
    }
  }

  stop(): void {
    this.menuBar?.stop();
    this.menuBar = undefined;
    if (this.tray && !this.tray.isDestroyed()) this.tray.destroy();
    this.tray = undefined;
    this.attention = undefined;
    this.attentionSignature = "";
    this.attentionTargets.clear();
    for (const notification of this.notifications.values()) notification.close();
    this.notifications.clear();
  }

  noteUpdate(name: string, version?: unknown): void {
    const next = updateFound(this.updateAvailable, name, version);
    if (next === this.updateAvailable) return;
    this.updateAvailable = next;
    this.updateTray();
  }

  private trayItems(): MenuBarEntry[] {
    const { t } = this.deps;
    return buildTrayMenuEntries({
      hostMode: this.getHostMode(),
      locale: this.deps.getLocale?.() ?? "zh",
      openLabel: t("tray.open"),
      settingsLabel: t("tray.settings"),
      updateLabel: updateLabel(this.updateAvailable, {
        check: t("update.check"),
        to: (version) => t("update.to", { version }),
        found: t("update.found"),
      }),
      defaultQuitLabel: t("menu.quit"),
      attention: this.attention,
    });
  }

  private triggerQuitAll(): void {
    if (this.deps.quitAll) {
      this.deps.quitAll();
    } else {
      app.quit();
    }
  }

  private trayClicked(id: string): void {
    const attentionTarget = this.attentionTargets.get(id);
    if (attentionTarget) {
      this.deps.showWindow();
      this.deps.command({
        command: "open-session",
        computerKey: attentionTarget.computerKey,
        sessionId: attentionTarget.sessionId,
      });
      return;
    }
    if (id === "open") { this.deps.openWorkspace(); this.deps.showWindow(); }
    else if (id === "manage") { this.deps.openManagement("settings"); this.deps.showWindow(); }
    else if (id === "update") { this.deps.openManagement("updates"); this.deps.showWindow(); if (this.updateAvailable === undefined) this.deps.checkUpdates(); }
    else if (id === "quit-all") this.triggerQuitAll();
    else if (id === "quit") app.quit();
  }

  updateTray(): void {
    const locale = this.deps.getLocale?.() ?? "zh";
    const items = this.trayItems();
    const tooltip = menuBarTooltipForAttention(this.attention, locale);
    const badge = menuBarBadgeForAttention(this.attention);
    this.menuBar?.show(tooltip, items, badge);
    if (!this.tray) return;
    if (!this.deps.mac) this.tray.setToolTip(tooltip);
    this.tray.setContextMenu(Menu.buildFromTemplate(toElectronTrayTemplate(items, (id) => this.trayClicked(id))));
  }

  private onMenuBarEvent(event: MenuBarEvent): void {
    if (event.t === "click" && event.id === "quit") { app.quit(); return; }
    if (event.t === "click" && event.id === "quit-all") { this.triggerQuitAll(); return; }
    app.focus({ steal: true });
    if (event.t === "click") this.trayClicked(event.id);
    else this.deps.showWindow();
  }

  installMenu(): void {
    const { mac, t } = this.deps;
    if (!mac) { Menu.setApplicationMenu(null); return; }
    const template = buildApplicationMenuTemplate({
      hostMode: this.getHostMode(),
      locale: this.deps.getLocale?.() ?? "zh",
      packaged: app.isPackaged,
      t,
      openManagement: (page) => this.deps.openManagement(page),
      showWindow: () => this.deps.showWindow(),
      checkUpdates: () => this.deps.checkUpdates(),
      closeTab: () => this.deps.closeTab(),
      toggleFullScreen: () => this.deps.toggleFullScreen(),
      command: (detail) => this.deps.command(detail),
      quit: () => app.quit(),
      quitAll: () => this.triggerQuitAll(),
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  contextMenu(raw: unknown, at: unknown): Promise<{ id?: string }> {
    return new Promise((resolve) => {
      const win = this.deps.getWindow();
      let count = 0;
      const build = (items: unknown, depth: number): MenuItemConstructorOptions[] =>
        (Array.isArray(items) ? items : []).flatMap((item): MenuItemConstructorOptions[] => {
          if (!item || typeof item !== "object" || ++count > 80) return [];
          const entry = item as Record<string, unknown>;
          if (entry.type === "separator") return [{ type: "separator" }];
          const label = typeof entry.label === "string" ? entry.label.slice(0, 120).replaceAll("&", "&&") : "";
          if (!label) return [];
          const enabled = entry.enabled !== false;
          const accelerator = typeof entry.accelerator === "string" ? entry.accelerator : undefined;
          if (Array.isArray(entry.submenu) && depth < 2) return [{ label, enabled, submenu: build(entry.submenu, depth + 1) }];
          const id = typeof entry.id === "string" ? entry.id : undefined;
          return [{
            label,
            enabled: enabled && !!id,
            ...(typeof entry.checked === "boolean" ? { type: "checkbox" as const, checked: entry.checked } : {}),
            ...(accelerator ? { accelerator, registerAccelerator: false } : {}),
            click: () => resolve({ id }),
          }];
        });
      const template = build(raw, 0);
      if (!template.length || !win) return resolve({});
      const point = at && typeof at === "object" ? (at as { x?: unknown; y?: unknown }) : {};
      const zoom = win.webContents.getZoomFactor();
      const position = typeof point.x === "number" && typeof point.y === "number" && Number.isFinite(point.x) && Number.isFinite(point.y)
        ? { x: Math.round(point.x * zoom), y: Math.round(point.y * zoom) }
        : {};
      Menu.buildFromTemplate(template).popup({ window: win, ...position, callback: () => setTimeout(() => resolve({}), 100) });
    });
  }

  notify(message: Record<string, unknown>): void {
    const request = parseNotification(message);
    if (!request) return;
    const win = this.deps.getWindow();
    const focused = !!win && !win.isDestroyed() && win.isFocused();
    if (!shouldNotify({ supported: Notification.isSupported(), enabled: this.deps.settings.notifications(), focused, visible: this.deps.isVisible() })) {
      return;
    }
    this.notifications.get(request.id)?.close();
    const shown = new Notification({ ...notificationContent(request, process.platform), silent: false });
    this.notifications.set(request.id, shown);
    const forget = () => { if (this.notifications.get(request.id) === shown) this.notifications.delete(request.id); };
    shown.on("click", () => {
      forget();
      this.deps.showWindow();
      this.deps.command({ command: "open-session", computerKey: request.computerKey, sessionId: request.sessionId });
    });
    shown.on("action", (details, actionIndex) => {
      const answer = approvalCommand(request, details?.actionIndex ?? actionIndex);
      if (!answer) return;
      forget();
      // Allowed or denied where they are; only a closed window has to come back to carry it out.
      const open = this.deps.getWindow();
      if (!open || open.isDestroyed()) this.deps.showWindow();
      this.deps.command(answer);
    });
    shown.on("close", forget);
    shown.show();
    if (this.deps.mac) app.dock?.bounce("informational");
    else if (this.deps.windows && win && !win.isDestroyed()) win.flashFrame(true);
  }

  clearNotification(id: string): void {
    if (!id) return;
    const shown = this.notifications.get(id);
    if (!shown) return;
    this.notifications.delete(id);
    try {
      shown.close();
    } catch {
      // Already dismissed by OS.
    }
  }
}
