import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { DesktopBoot, DesktopInvokeReply, DesktopLocalWsEvent, DesktopWsTicket } from "../../../desktop-ui/src/bridge/ipc-contract.js";

// The page runs in its own isolated world (contextIsolation + sandbox).
// Request/response RPC uses native Electron `ipcRenderer.invoke("linkshell:invoke")`;
// one-way UI notifications and main->renderer events remain cleanly separated.
const boot = ipcRenderer.sendSync("linkshell:boot") as DesktopBoot | undefined;

let appearance = boot?.appearance;
let visible = boot?.visible !== false;
let displayFps =
  typeof boot?.displayFps === "number" && Number.isFinite(boot.displayFps) && boot.displayFps > 0
    ? Math.round(boot.displayFps)
    : undefined;
const initialOpaqueWindow = boot?.opaqueWindow === true;
type Flush = () => Promise<{ saved: boolean; pending: number }>;
let flush: Flush | undefined;
const localWsListeners = new Set<(event: DesktopLocalWsEvent) => void>();

async function invokeMain<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const reply = (await ipcRenderer.invoke("linkshell:invoke", { method, params })) as DesktopInvokeReply<T> | undefined;
  if (!reply || !reply.ok) throw new Error(reply?.error || "操作失败，请重试");
  return reply.result;
}

contextBridge.exposeInMainWorld("linkshellDesktop", {
  /** Native Electron async RPC (replaces legacy postMessage + CustomEvent reply multiplexing). */
  invoke<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return invokeMain<T>(method, params);
  },
  /**
   * The same call answering with the reply itself: a failure's `code` and `params` survive, which
   * a rejected Error crossing the context bridge would lose (only its message is copied).
   */
  async invokeReply<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<DesktopInvokeReply<T>> {
    const reply = (await ipcRenderer.invoke("linkshell:invoke", { method, params })) as DesktopInvokeReply<T> | undefined;
    return reply ?? { ok: false, error: "操作失败，请重试", code: "failed" };
  },
  postMessage(message: unknown) {
    if (!message || typeof message !== "object") return;
    ipcRenderer.send("linkshell:message", message);
  },
  /** Electron draws the window: the page can leave room for the traffic lights. */
  shell: "electron",
  platform: boot?.platform ?? process.platform,
  /** Present when the native zero-copy desktop viewer (macOS Metal or Windows DXGI) is available. */
  nativeViewer: boot?.nativeViewer,
  /** Initial refresh rate (Hz) of the display hosting the window, known before first paint. */
  displayFps,
  /** Live refresh rate (Hz) of the display currently hosting the window. */
  getDisplayFps: () => displayFps,
  /** The window's appearance setting now (system, light or dark), for a page that mounts later. */
  appearance: () => appearance,
  /** Whether the window is on screen now. */
  visible: () => visible,
  /** Whether the user configured an opaque window surface, known before the first paint. */
  opaqueWindow: () => initialOpaqueWindow,
  /** The page's save barrier: what the main process waits for before the window goes. */
  setFlush(next: unknown) {
    flush = typeof next === "function" ? (next as Flush) : undefined;
  },
  setSystemShortcutCapture(enabled: boolean): Promise<boolean> {
    return invokeMain<boolean>("setSystemShortcutCapture", { enabled: Boolean(enabled) }).catch(() => false);
  },
  startLanDiscovery(): Promise<unknown[]> {
    return invokeMain<unknown[]>("startLanDiscovery", {}).catch(() => []);
  },
  stopLanDiscovery(): Promise<void> {
    return invokeMain("stopLanDiscovery", {}).then(() => undefined, () => undefined);
  },
  getLanHosts(): Promise<unknown[]> {
    return invokeMain<unknown[]>("getLanHosts", {}).catch(() => []);
  },
  getHostWsTicket(): Promise<DesktopWsTicket> {
    return invokeMain<DesktopWsTicket>("wsTicket", {});
  },
  localHostWsOpen(id: string): void {
    if (typeof id !== "string" || !id) return;
    ipcRenderer.send("linkshell:local-ws-open", id);
  },
  localHostWsSend(id: string, data: string): void {
    if (typeof id !== "string" || !id || typeof data !== "string") return;
    ipcRenderer.send("linkshell:local-ws-send", id, data);
  },
  localHostWsClose(id: string, code?: number, reason?: string): void {
    if (typeof id !== "string" || !id) return;
    ipcRenderer.send("linkshell:local-ws-close", id, code, reason);
  },
  onLocalHostWsEvent(listener: (event: DesktopLocalWsEvent) => void): () => void {
    if (typeof listener !== "function") return () => {};
    localWsListeners.add(listener);
    return () => {
      localWsListeners.delete(listener);
    };
  },
  getPathForFile(file: unknown): string {
    try {
      if (!file || typeof file !== "object") return "";
      return webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0]) || "";
    } catch {
      return "";
    }
  },
});

ipcRenderer.on("linkshell:event", (_event, name: unknown, detail: unknown) => {
  if (typeof name !== "string" || !name.startsWith("linkshell-")) return;
  if (name === "linkshell-desktop-visibility") visible = (detail as { visible?: boolean })?.visible !== false;
  if (name === "linkshell-desktop-appearance") appearance = (detail as { appearance?: string })?.appearance ?? appearance;
  if (name === "linkshell-desktop-display") {
    const nextFps = (detail as { displayFps?: unknown })?.displayFps;
    if (typeof nextFps === "number" && Number.isFinite(nextFps) && nextFps > 0) {
      displayFps = Math.round(nextFps);
    }
  }
  window.dispatchEvent(new CustomEvent(name, { detail }));
});

ipcRenderer.on("linkshell:local-ws-event", (_event, detail: unknown) => {
  if (!detail || typeof detail !== "object") return;
  const payload = detail as DesktopLocalWsEvent;
  for (const listener of [...localWsListeners]) {
    try { listener(payload); } catch { /* Isolate one socket listener from others. */ }
  }
});

ipcRenderer.on("linkshell:flush", async (_event, nonce: unknown) => {
  let result = { saved: true, pending: 0 };
  try { if (flush) result = await flush(); }
  catch { result = { saved: false, pending: 1 }; }
  ipcRenderer.send("linkshell:flushed", nonce, result);
});
