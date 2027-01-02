/**
 * What the workspace page and the desktop's main process (apps/desktop) say to each other over
 * Electron IPC: the `{action}` messages the page posts, the methods it invokes with their
 * parameters and answers, and the shape of a reply. Both sides `import type` from this file and
 * declare none of it themselves, so a message one side adds and the other does not handle is a
 * type error (the main process's handler tables must cover every action and every method).
 *
 * Why a declaration file, and why in the page's tree:
 * - The main process compiles with `rootDir: src` and ships that output alone. It can take types
 *   from outside its tree only from a `.d.ts`; a `.ts` would be compiled into its output.
 * - The gateway's image builds this workspace without apps/desktop (.dockerignore), so the page
 *   cannot import from there.
 * So: types only, no imports, nothing at run time. `skipLibCheck` skips declaration files, which
 * is why apps/desktop's `typecheck` also checks this one by itself (tsconfig.contract.json).
 *
 * The page is not trusted. The main process still reads every field as `unknown` and validates
 * it; these types say what a correct page sends, not what the main process may assume.
 */

export type DesktopAppearance = "light" | "dark" | "system";
export type DesktopHostMode = "app" | "service";
export type DesktopKeepAwakeMode = "smart" | "always" | "off";
export type DesktopTaskbarProgressState = "none" | "running" | "waiting";

export interface DesktopWindowMeta {
  title?: string;
  representedPath?: string | null;
  documentEdited?: boolean;
}

export interface DesktopClipboardFile {
  path: string;
  name: string;
  size: number;
  mimeType: string;
  isDir: boolean;
}

export interface DesktopMenuBarAttentionItem {
  id: string;
  label: string;
  kind: "waiting" | "running";
  computerKey: string;
  sessionId: string;
}

export interface DesktopMenuBarAttentionSummary {
  waitingCount: number;
  runningCount: number;
  items: DesktopMenuBarAttentionItem[];
}

// ── Page → main, nothing comes back (`linkshell:message`) ────────────────────────────────

/**
 * The native screen viewer's own messages (`type`: start, stop, layout, audio, …). Their fields
 * belong to the viewer (`core/screen-client.ts`, LinkShellNative, LinkShell.Media), not to this
 * contract, so only what the main process routes by is named.
 */
export interface DesktopScreenMessage {
  action: "screen";
  id: string;
  type: string;
  [field: string]: unknown;
}

export type DesktopFusionTunnelMessage =
  | { action: "fusionTunnel"; tunnelId: string; connId: string; type: "data"; data: string }
  | { action: "fusionTunnel"; tunnelId: string; connId: string; type: "close" };

export interface DesktopNotificationApproval {
  requestId: string;
  /** What would run, shown whole in the notification. */
  text: string;
  allow: { optionId: string; label: string };
  reject: { optionId: string; label: string };
}

export type DesktopMessage =
  | { action: "renderer-ready" }
  | { action: "appearance"; value: DesktopAppearance }
  | { action: "external"; url: string }
  | { action: "locale"; value: string }
  | { action: "hostMode"; value: DesktopHostMode | undefined }
  | { action: "closeWindow" }
  | { action: "focusWindow" }
  /** `approval`: Allow and Deny on the notification itself; the answer comes back as a `respond-permission` command. */
  | { action: "notify"; id: string; computerKey: string; sessionId: string; title: string; body: string; approval?: DesktopNotificationApproval }
  | { action: "notifyClear"; id: string }
  | { action: "badge"; count: number }
  | ({ action: "setWindowMeta" } & DesktopWindowMeta)
  | { action: "setTaskbarProgress"; state: DesktopTaskbarProgressState; value?: number }
  | ({ action: "setMenuBarAttention" } & DesktopMenuBarAttentionSummary)
  | DesktopScreenMessage
  | { action: "screenKeys"; captured: boolean }
  | { action: "screenFullScreen"; enabled: boolean; immersive?: true }
  | DesktopFusionTunnelMessage
  /** `invoke` for a preload without `ipcRenderer.invoke`: answered by the `linkshell-desktop-reply` event. */
  | { action: "invoke"; id: string; method: DesktopInvokeMethod; params: Record<string, unknown> };

export type DesktopMessageAction = DesktopMessage["action"];

// ── Page → main, answered (`linkshell:invoke`) ───────────────────────────────────────────

export interface DesktopWsTicket {
  ticket: string;
  expiresAt: number;
  wsUrl: string;
}

export type DesktopLocalWsEvent =
  | { id: string; type: "open" }
  | { id: string; type: "message"; data: string }
  | { id: string; type: "error"; message?: string }
  | { id: string; type: "close"; code: number; reason: string };

export interface DesktopAbout {
  version: string;
  electron?: string;
  standalone: boolean;
  bundle?: string;
  home: string;
  info?: Record<string, unknown>;
}

export interface WindowsElevatedServiceStatus {
  installed: boolean;
  running: boolean;
  authorized: boolean;
  outdated: boolean;
}

export interface WindowsVirtualDisplayStatus {
  installed: boolean;
  enabled: boolean;
  active: boolean;
  virtualMonitors: number;
  driverBundled: boolean;
}

export interface MacVirtualMicStatus {
  installed: boolean;
  bundled: boolean;
  deviceName: string;
}

export interface DesktopPermissions {
  recording: boolean;
  control: boolean;
  /** No native module to ask (a development window). */
  unavailable?: boolean;
  /** Windows: there is nothing to grant. */
  notNeeded?: boolean;
  sharing?: boolean;
  elevatedService?: WindowsElevatedServiceStatus;
  virtualDisplay?: WindowsVirtualDisplayStatus;
  virtualMic?: MacVirtualMicStatus;
}

export interface DesktopLoginItem {
  enabled: boolean;
  approval: boolean;
}

/** The window's own settings (desktop.json), as the main process keeps them. */
export interface DesktopWindowSettings {
  opaqueWindow: boolean;
  autoCheck: boolean;
  updateChannel: "stable" | "beta";
  keepAwake: DesktopKeepAwakeMode;
  notifications: boolean;
  /** Electron accelerator that shows or hides the window from any app; "" is off. */
  summonShortcut: string;
  /** The accelerators this system offers for it. */
  summonChoices: string[];
  hostMode?: DesktopHostMode;
}

export type DesktopSettingKey = "opaqueWindow" | "autoCheck" | "updateChannel" | "keepAwake" | "notifications" | "summonShortcut";

export interface DesktopUpdateState {
  checking: boolean;
  installing: boolean;
  available: boolean;
  message: string;
  version?: string;
  notes?: string;
  releaseDate?: string;
  checkedAt?: number;
}

export interface NativeContextMenuItem {
  id?: string;
  label?: string;
  type?: "separator";
  enabled?: boolean;
  checked?: boolean;
  /** Electron accelerator format, e.g. `"CommandOrControl+Shift+A"`. */
  accelerator?: string;
  submenu?: NativeContextMenuItem[];
}

export type DesktopOpenPathApp = "default" | "reveal" | "vscode" | "cursor" | "zed" | "xcode" | "terminal";

export interface LanHostEntry {
  instanceName: string;
  machineId: string;
  fingerprint: string;
  name?: string;
  protocolVersion?: number;
  host?: string;
  addresses: string[];
  port: number;
  hostPort?: number;
  srvPort?: number;
  lastSeen: number;
  ttl: number;
}

export type FusionStartReply =
  | { mode: "direct"; host: string; port: number }
  | { mode: "tunnel"; tunnelId: string; port: number };

export interface FusionIconEntry {
  src: string;
  badged: boolean;
}

/** Names one Fusion hub: the computer, and the folder its stub apps and icons are kept under. */
interface FusionHubRef {
  computerKey: string;
  hostSlug?: string;
  name?: string;
}

/** One step of answering a preview request the main process proxied to the page. */
export type DesktopRemotePortReply =
  | { reqId: string; phase: "head"; status: number; headers: [string, string][] }
  | { reqId: string; phase: "chunk"; bodyBase64: string }
  | { reqId: string; phase: "end" }
  | { reqId: string; phase: "error"; status: number; error: string };

type NoParams = Record<string, never>;
type NoResult = Record<string, never>;

/**
 * Every method of `linkshell:invoke`.
 *
 * `result: unknown` marks an answer the main process relays without reading: the bundled CLI's
 * desktop server words the snapshot, the usage report and what a management action returns, and
 * the Fusion hub words its state. Those shapes are theirs; the caller names the one it expects.
 */
export interface DesktopInvokeMap {
  snapshot: { params: NoParams; result: unknown };
  wsTicket: { params: NoParams; result: DesktopWsTicket };
  startup: { params: NoParams; result: unknown };
  action: { params: { name: string; input?: unknown }; result: unknown };
  login: { params: NoParams; result: unknown };
  loginPassword: { params: { email: string; password: string }; result: unknown };
  loginOAuth: { params: { provider: "github" | "google" }; result: unknown };
  cancelLogin: { params: NoParams; result: NoResult };
  usage: { params: { days: number; agent: string }; result: unknown };
  log: { params: NoParams; result: { text: string; path?: string } };
  revealLog: { params: NoParams; result: NoResult };
  /** A standalone app answers as `installUpdate` does; a CLI install with what the upgrade said. */
  upgrade: { params: NoParams; result: { started?: boolean; message?: string; code?: string } };
  about: { params: NoParams; result: DesktopAbout };
  permissions: { params: NoParams; result: DesktopPermissions };
  setScreenSharing: { params: { enabled: boolean }; result: { sharing: boolean } };
  setElevatedScreenService: { params: { enabled: boolean }; result: { elevatedService: WindowsElevatedServiceStatus } };
  setVirtualDisplay: {
    params: { action: "install" | "uninstall" | "enable" | "disable" };
    result: { virtualDisplay: WindowsVirtualDisplayStatus };
  };
  setVirtualMic: { params: { action: "install" | "uninstall" }; result: { virtualMic: MacVirtualMicStatus } };
  openSetup: { params: { permission?: "recording" | "control" }; result: NoResult };
  loginItem: { params: NoParams; result: DesktopLoginItem };
  setLoginItem: { params: { enabled: boolean }; result: DesktopLoginItem };
  openLoginItems: { params: NoParams; result: NoResult };
  installCommand: { params: NoParams; result: { path: string } };
  copyCommandPath: { params: NoParams; result: { path: string } };
  /** The picture itself, or the point in the page it is drawn at. */
  copyImage: { params: { dataUrl: string } | { x: number; y: number }; result: { ok: true } };
  /** Files currently placed on the OS clipboard (e.g. Finder / Explorer copy). */
  readClipboardFiles: { params: NoParams; result: { files: DesktopClipboardFile[] } };
  /** Whole small clipboard file or a bounded chunk of a previously authorized path. */
  readLocalFileBytes: {
    params: { path: string; range?: { offset: number; length: number; size: number; revision?: string } };
    result: { name: string; mimeType: string; size: number; base64: string; revision?: string };
  };
  settings: { params: NoParams; result: DesktopWindowSettings };
  setSetting: { params: { key: DesktopSettingKey; value: unknown }; result: NoResult };
  checkUpdates: { params: NoParams; result: { started: boolean } };
  updateStatus: { params: NoParams; result: DesktopUpdateState | undefined };
  installUpdate: { params: NoParams; result: { started?: boolean } };
  contextMenu: { params: { items: NativeContextMenuItem[]; at?: { x: number; y: number } }; result: { id?: string } };
  openPath: { params: { path: string; app?: DesktopOpenPathApp; line?: number; column?: number }; result: { ok: boolean } };
  reveal: { params: { path: string }; result: NoResult };
  /** The editors installed here, for the "open in" menus. */
  editors: { params: NoParams; result: { apps: Extract<DesktopOpenPathApp, "vscode" | "cursor" | "zed" | "xcode">[] } };
  fusionStart: {
    params: { computerKey: string; name: string; port: number; token: string; hosts: string[]; launchBundle?: string };
    result: FusionStartReply;
  };
  fusionState: { params: FusionHubRef; result: unknown };
  fusionIcons: { params: FusionHubRef & { bundles: string[] }; result: { icons: Record<string, FusionIconEntry> } };
  fusionLaunchApp: { params: FusionHubRef & { bundle: string; force?: boolean }; result: { ok: boolean } };
  fusionQuitApp: { params: FusionHubRef & { bundle: string; force?: boolean }; result: { ok: boolean } };
  fusionStop: { params: FusionHubRef; result: { ok: boolean } };
  openRemotePortExternal: {
    params: { computerKey?: string; port: number; path?: string; open?: boolean };
    result: { url: string; localPort: number };
  };
  remotePortReply: { params: DesktopRemotePortReply; result: { ok: boolean } };
  setSystemShortcutCapture: { params: { enabled: boolean }; result: boolean };
  /** `refreshOnly` asks again without holding discovery open. */
  startLanDiscovery: { params: { refreshOnly?: boolean }; result: LanHostEntry[] };
  stopLanDiscovery: { params: NoParams; result: NoResult };
  getLanHosts: { params: NoParams; result: LanHostEntry[] };
}

export type DesktopInvokeMethod = keyof DesktopInvokeMap;
export type DesktopInvokeParams<M extends DesktopInvokeMethod> = DesktopInvokeMap[M]["params"];
export type DesktopInvokeResult<M extends DesktopInvokeMethod> = DesktopInvokeMap[M]["result"];
/** The methods whose answer is relayed (`result: unknown`). */
export type DesktopRelayedMethod = {
  [M in DesktopInvokeMethod]: unknown extends DesktopInvokeResult<M> ? M : never;
}[DesktopInvokeMethod];

/** What the main process is held to: one handler per method, reading parameters it does not trust. */
export type DesktopInvokeHandlers = {
  [M in DesktopInvokeMethod]: (
    params: Record<string, unknown>,
  ) => DesktopInvokeResult<M> | Promise<DesktopInvokeResult<M>>;
};

// ── Replies and what the preload hands the page ──────────────────────────────────────────

export type DesktopErrorParams = Record<string, string | number>;

/**
 * A plain object, so a failure's `code` and `params` survive IPC and the context bridge (a
 * rejected `Error` keeps only its message). `code` is one of the main process's
 * `DESKTOP_ERROR_CODES` (apps/desktop/src/main/errors.ts); a page may meet one it does not know.
 */
export type DesktopInvokeReply<T> =
  | { ok: true; result: T }
  | { ok: false; error: string; code?: string; params?: DesktopErrorParams };

/** What `linkshell:boot` answers a trusted page, before its first paint. */
export interface DesktopBoot {
  appearance: string;
  visible: boolean;
  platform: string;
  opaqueWindow?: boolean;
  nativeViewer?: "metal" | "dxgi";
  displayFps?: number;
}
