import { createStore } from "zustand/vanilla";
import {
  HostLink,
  HostStreams,
  TunnelSocket,
  createClientStore,
  pairByCode,
  pairByLink,
  type Locale,
  type ProMembership,
  type ReferralSummary,
  type SocketLike,
} from "@linkshell/client-core";
import {
  RELAY_PATH,
  RelayClient,
  decodePairingLink,
  type Identity,
  type RelaySocket,
} from "@linkshell/wire";
import {
  DESKTOP_RESUME_EVENT,
  desktopFetch,
  desktopPlatform,
  gatewayDeployment,
  getLanHosts,
  hasDesktopSidecar,
  initialBrowserGateway,
  isElectronDesktop,
  isElectronRuntime,
  onLanHosts,
  openDesktopHostSocket,
  refreshLanDiscovery,
  startLanDiscovery,
  stopLanDiscovery,
  type LanHostEntry,
} from "../bridge/desktop-bridge";
import {
  ComputerConnections,
  SessionSubscriptions,
  computerAtKey,
  computerNames,
  deduplicateLocalComputer,
  type Computer,
  type Connection,
} from "./connections";
import { browserDirect } from "./direct";
import {
  HybridLanGatewaySocket,
  lanHostEntryUrl,
  matchLanHostEntry,
  resolveLanEndpointForComputer,
} from "./lan-socket";
import { sessionPreferences } from "./session-preferences";
import {
  startSidecarEvents,
  stopSidecarEvents,
  subscribeSidecarEvents,
} from "./sidecar-events";
import {
  clearDesktopStorePersistence,
  createDesktopStorePersistence,
} from "./store-persistence";
import {
  DESKTOP_ACCOUNT_EVENT,
  DESKTOP_ERROR_EVENT,
  DESKTOP_HOST_EVENT,
  DESKTOP_LOCAL,
  DESKTOP_VISIBILITY_EVENT,
  STORAGE_KEYS,
  applySidecarAccountPush,
  bootstrapDesktopStorage,
  bootstrappedLocalComputer,
  fetchDesktopAccount,
  fetchDesktopLocalComputer,
  loadDeviceIdentity,
  readLocal,
  retryDesktopStorage,
  saveLocal,
  type DesktopSidecarAccount,
} from "./storage";
import { accountMembership, accountReferral } from "./web-account";

export type { Computer, Connection };
type GatewaySource = "official" | "self-hosted";

export const OFFICIAL_GATEWAY = "wss://gateway.itool.tech";
const ACCOUNT_BINDING_ERROR = "网关未确认当前账号，请退出账号后重新登录。";

/** `computer` under the name its host reports: the same object when that is already its name. */
export function withHostName(computer: Computer, name: string, configured: boolean): Computer {
  if (computer.machine.name === name && Boolean(computer.machine.namingConfigured) === configured) return computer;
  return { ...computer, machine: { ...computer.machine, name, namingConfigured: configured } };
}

function isLocalOrLanHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower.endsWith(".local")) {
    return true;
  }
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  const rfc172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(lower);
  if (rfc172) {
    const second = Number(rfc172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (/^\[(?:fe80:|fc|fd)/i.test(lower)) return true;
  return false;
}

export function validateGateway(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("请输入完整的网关地址，例如 wss://gateway.example.com");
  }
  if (!["wss:", "ws:"].includes(url.protocol)) {
    throw new Error("网关地址需要以 wss:// 开头");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("网关地址不能包含账号、密码、查询参数或片段");
  }
  if (url.pathname !== "/" && url.pathname !== "/v2/connect") {
    throw new Error("请输入网关根地址，不需要附加路径");
  }
  const pageHttps = typeof location !== "undefined" && location.protocol === "https:";
  const localOrigin =
    typeof location !== "undefined" &&
    (location.protocol === "linkshell-app:" || location.protocol === "http:");
  const sameHttpHost =
    typeof location !== "undefined" &&
    location.protocol === "http:" &&
    location.hostname.toLowerCase() === url.hostname.toLowerCase();
  if (
    url.protocol === "ws:" &&
    (pageHttps || (!isLocalOrLanHostname(url.hostname) && !sameHttpHost) || (!localOrigin && typeof location !== "undefined" && location.protocol !== "" && !isLocalOrLanHostname(url.hostname)))
  ) {
    throw new Error("请使用 wss:// 安全连接；ws:// 仅限本地或局域网 HTTP 环境");
  }
  return url.origin;
}

function relayErrorMessage(error: { code: string; message: string }): string {
  switch (error.code) {
    case "disconnected":
    case "connect_failed":
      return "与网关的连接断开了，正在自动重连…";
    case "replaced":
      return "这台设备已在别处连上网关";
    default:
      return error.message;
  }
}

function relayPlatformLabel(): string {
  if (desktopPlatform === "windows") return "Windows";
  if (desktopPlatform === "macos") return "macOS";
  return "Linux";
}

interface EngineState {
  source: GatewaySource;
  gateway: string;
  computers: Computer[];
  lanHosts: LanHostEntry[];
  localComputer?: Computer;
  connection?: Connection;
  relayStatus: Record<string, string>;
  error?: string;
  account?: string;
  accountUserId?: string;
  locked: boolean;
  ready: boolean;
  localError?: string;
}

function resolveSavedSourceAndGateway(): { source: GatewaySource; gateway: string } {
  const browserSelfHosted =
    !hasDesktopSidecar() && gatewayDeployment() === "self-hosted";
  const savedSource = readLocal<GatewaySource>(
    STORAGE_KEYS.source,
    browserSelfHosted ? "self-hosted" : "official",
  );
  const source: GatewaySource = browserSelfHosted ? "self-hosted" : savedSource;
  const fallbackGateway = initialBrowserGateway(OFFICIAL_GATEWAY);
  const gateway =
    source === "official"
      ? OFFICIAL_GATEWAY
      : readLocal<string>(STORAGE_KEYS.gateway, fallbackGateway);
  return { source, gateway };
}

function shouldUseBrowserTabLock(): boolean {
  return (
    !hasDesktopSidecar() &&
    typeof navigator !== "undefined" &&
    typeof navigator.locks?.request === "function"
  );
}

export class DesktopEngine {
  readonly state = createStore<EngineState>(() => {
    const { source, gateway } = resolveSavedSourceAndGateway();
    return {
      source,
      gateway,
      computers: [],
      lanHosts: [],
      relayStatus: {},
      locked: false,
      ready: false,
    };
  });

  private identity?: Identity;
  private readonly relays = new Map<string, RelayClient>();
  private readonly lanRelays = new Map<string, RelayClient>();
  private readonly lanFailedUntil = new Map<string, number>();
  private readonly lanProbes = new Set<string>();
  private readonly activeLanDials = new Map<string, number>();
  private readonly manualLanUrls = new Map<string, string>();
  private readonly activeStreams = new Map<string, number>();
  private readonly activeInteractiveSessions = new Map<string, number>();
  private readonly deferredLanUpgrades = new Map<string, string>();
  private lanHosts: LanHostEntry[] = [];
  private lanDiscoveryHeld = false;
  private detachLanHosts?: () => void;
  private readonly relayErrors = new Map<string, string>();
  private paired: Computer[] = readLocal<Computer[]>(STORAGE_KEYS.paired, []);
  private readonly localAliases = new Map<string, Computer>();
  private selected: string = readLocal<string>(STORAGE_KEYS.selected, "");
  private active = false;
  private releaseBrowserLock?: () => void;
  private readonly ownerChannel?: BroadcastChannel;
  private starting?: Promise<void>;
  private authUser?: string;
  private pendingAccountFrom?: string | null;
  private accountRevision = 0;
  private generation = 0;
  private accountAuthTimer?: ReturnType<typeof setTimeout>;
  private desktopRefresh?: Promise<void>;
  private desktopLocalRequest?: Promise<void>;
  private desktopLocalAbort?: AbortController;
  private desktopLocalSeq = 0;
  private desktopLocalRetry?: ReturnType<typeof setTimeout>;
  private desktopLocalAttempt?: number;
  private detachSidecarEvents?: () => void;
  private readonly rebindListeners = new Set<(fromKey: string, toKey: string) => void>();
  private readonly connections = new ComputerConnections((computer) => this.openComputer(computer));
  private releaseSelected?: () => void;

  constructor(options?: { attachWindowListeners?: boolean }) {
    if (
      options?.attachWindowListeners !== false &&
      typeof window !== "undefined" &&
      typeof BroadcastChannel !== "undefined" &&
      !hasDesktopSidecar()
    ) {
      this.ownerChannel = new BroadcastChannel("linkshell.web.owner");
      this.ownerChannel.addEventListener("message", (event) => {
        if (event.data === "yield") {
          this.stop();
          this.state.setState({ locked: true, ready: true });
        }
      });
    }
    if (options?.attachWindowListeners !== false && typeof window !== "undefined") {
      window.addEventListener(DESKTOP_ERROR_EVENT, (event) =>
        this.report((event as CustomEvent<string>).detail),
      );
      window.addEventListener(DESKTOP_ACCOUNT_EVENT, (event) =>
        this.applyAccount((event as CustomEvent<DesktopSidecarAccount>).detail),
      );
      window.addEventListener(DESKTOP_HOST_EVENT, () => this.onDesktopHostChanged());
      window.addEventListener(DESKTOP_RESUME_EVENT, () => this.reconnect());
      window.addEventListener(DESKTOP_VISIBILITY_EVENT, (event) => {
        if ((event as CustomEvent<{ visible?: boolean }>).detail?.visible) this.reconnect();
      });
      window.addEventListener("pagehide", () => this.stop());
      window.addEventListener("pageshow", () => {
        void this.start();
      });
      window.addEventListener("online", () => this.reconnect());
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", () => {
          if (!document.hidden) this.reconnect();
        });
      }
    }
  }

  report(error: unknown): void {
    this.state.setState({
      error: error instanceof Error ? error.message : String(error),
    });
  }

  clearError(): void {
    this.state.setState({ error: undefined });
  }

  /** Fires whenever a cold-boot relay alias (`${gw}#${relayId}`) is atomically promoted to `desktop:local`. */
  onComputerRebound(listener: (fromKey: string, toKey: string) => void): () => void {
    this.rebindListeners.add(listener);
    return () => {
      this.rebindListeners.delete(listener);
    };
  }

  private notifyComputerRebound(fromKey: string, toKey: string): void {
    for (const listener of this.rebindListeners) {
      listener(fromKey, toKey);
    }
  }

  async start(): Promise<void> {
    if (this.active || this.releaseBrowserLock) return;
    if (this.starting) return this.starting;
    const run = shouldUseBrowserTabLock()
      ? this.acquireBrowserLock(false)
      : this.boot();
    this.starting = run
      .catch((error: unknown) => this.report(error))
      .finally(() => {
        this.starting = undefined;
      });
    return this.starting;
  }

  /** Claims the single persisted browser device connection from another open tab. */
  async claim(): Promise<void> {
    if (!shouldUseBrowserTabLock()) {
      await this.start();
      return;
    }
    this.ownerChannel?.postMessage("yield");
    if (this.starting) await this.starting.catch(() => undefined);
    if (this.active || this.releaseBrowserLock) return;
    this.starting = this.acquireBrowserLock(true)
      .catch((error: unknown) => this.report(error))
      .finally(() => {
        this.starting = undefined;
      });
    await this.starting;
  }

  private async acquireBrowserLock(wait: boolean): Promise<void> {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks?.request) {
      await this.boot();
      return;
    }
    // One persisted browser identity has one gateway connection. Do not let tabs replace each other.
    await new Promise<void>((resolve, reject) => {
      void locks
        .request(
          "linkshell.web.connection",
          { ifAvailable: !wait },
          async (lock) => {
            if (!lock) {
              this.state.setState({ locked: true, ready: true });
              resolve();
              return;
            }
            await new Promise<void>((release) => {
              this.releaseBrowserLock = release;
              this.state.setState({ locked: false });
              void this.boot().then(resolve, reject);
            });
          },
        )
        .catch(reject);
    });
  }

  private async boot(): Promise<void> {
    const generation = ++this.generation;
    await bootstrapDesktopStorage();
    this.identity = await loadDeviceIdentity();
    if (generation !== this.generation) return;

    this.active = true;
    this.paired = readLocal<Computer[]>(STORAGE_KEYS.paired, []);
    this.selected = readLocal<string>(STORAGE_KEYS.selected, "");
    const { source: savedSource, gateway: savedGateway } =
      resolveSavedSourceAndGateway();

    this.localAliases.clear();
    this.state.setState({
      source: savedSource,
      gateway: savedGateway,
      localComputer: undefined,
      computers: this.paired.map((item) => ({
        ...item,
        machine: { ...item.machine, online: false },
      })),
      locked: false,
      ready: true,
    });

    const initialLocal = bootstrappedLocalComputer();
    if (initialLocal) this.setLocalComputer(initialLocal);
    else this.desktopLocalAttempt = 0;

    if (isElectronDesktop) {
      startSidecarEvents();
      this.detachSidecarEvents?.();
      this.detachSidecarEvents = subscribeSidecarEvents({
        onLocal: (computer) => {
          if (this.active) this.setLocalComputer(computer);
        },
        onAccount: (account) => {
          if (!this.active) return;
          applySidecarAccountPush(account);
          this.applyAccount(account);
        },
        onHostMutated: () => {
          if (this.active) this.onDesktopHostChanged();
        },
      });
      void this.refreshDesktop();
      this.detachLanHosts?.();
      this.detachLanHosts = onLanHosts((hosts) => {
        if (this.active && generation === this.generation) this.applyLanHosts(hosts);
      });
      if (!this.lanDiscoveryHeld) {
        this.lanDiscoveryHeld = true;
        void startLanDiscovery()
          .then((hosts) => {
            if (this.active && generation === this.generation && hosts.length > 0) {
              this.applyLanHosts(hosts);
            }
          })
          .catch(() => undefined);
      } else {
        void refreshLanDiscovery()
          .then((hosts) => {
            if (this.active && generation === this.generation && hosts.length > 0) {
              this.applyLanHosts(hosts);
            }
          })
          .catch(() => undefined);
      }
      void getLanHosts()
        .then((hosts) => {
          if (this.active && generation === this.generation && hosts.length > 0) {
            this.applyLanHosts(hosts);
          }
        })
        .catch(() => undefined);
    }

    for (const item of this.paired) {
      if (item.gateway !== "direct") this.relay(item.gateway);
    }
    if (savedSource === "official") {
      await this.connectAccount();
    } else if (savedGateway) {
      this.relay(validateGateway(savedGateway));
    }
  }

  async connectAccount(): Promise<void> {
    if (!hasDesktopSidecar() && gatewayDeployment() === "self-hosted") {
      throw new Error("私有部署使用设备配对");
    }
    const revision = this.accountRevision;
    const account = await fetchDesktopAccount();
    if (revision === this.accountRevision) {
      this.applyAccount(account);
    }
    this.state.setState({ source: "official", gateway: OFFICIAL_GATEWAY });
    saveLocal(STORAGE_KEYS.source, "official");
  }

  private applyAccount(account: Pick<DesktopSidecarAccount, "userId" | "email">): void {
    const previousUser = this.authUser;
    const changed = previousUser !== account.userId;
    this.authUser = account.userId;
    if (changed) {
      if (this.pendingAccountFrom === undefined) this.pendingAccountFrom = previousUser ?? null;
      this.accountRevision++;
      const known = [
        ...this.state.getState().computers,
        ...this.connections.values().map((connection) => connection.computer),
      ];
      for (const computer of known) {
        if (computer.gateway !== OFFICIAL_GATEWAY || computer.machine.via !== "account") continue;
        if (this.state.getState().connection?.computer.key === computer.key) this.disconnect();
        this.connections.remove(computer.key);
      }
      for (const [key, computer] of this.localAliases) {
        if (computer.gateway === OFFICIAL_GATEWAY && computer.machine.via === "account") {
          this.localAliases.delete(key);
        }
      }
    }
    this.state.setState((state) => ({
      account: account.email,
      accountUserId: account.userId,
      computers: changed
        ? this.mergeComputers(
            state.computers.filter(
              (computer) => computer.gateway !== OFFICIAL_GATEWAY || computer.machine.via !== "account",
            ),
            state.localComputer,
          )
        : state.computers,
    }));
    if (!this.active) return;
    if (!changed && (this.accountAuthTimer || this.relays.has(OFFICIAL_GATEWAY))) return;
    if (this.accountAuthTimer) clearTimeout(this.accountAuthTimer);
    const generation = this.generation;
    this.accountAuthTimer = setTimeout(() => {
      this.accountAuthTimer = undefined;
      const fromUser = this.pendingAccountFrom;
      this.pendingAccountFrom = undefined;
      if (!this.active || generation !== this.generation || account.userId !== this.authUser) return;
      const relay = this.relays.get(OFFICIAL_GATEWAY);
      if (fromUser !== undefined && relay) {
        const revision = this.accountRevision;
        const leaving =
          fromUser && !account.userId && relay.status === "online"
            ? relay.request("account.leave", {}, 5_000).catch(() => undefined)
            : Promise.resolve(undefined);
        void leaving.then(() => {
          if (!this.active || generation !== this.generation || revision !== this.accountRevision) return;
          if (this.relays.get(OFFICIAL_GATEWAY) === relay) relay.reauthenticate();
          if (account.userId) this.relay(OFFICIAL_GATEWAY);
        });
        return;
      }
      if (account.userId) this.relay(OFFICIAL_GATEWAY);
    }, 0);
  }

  private onDesktopHostChanged(): void {
    if (!this.active) return;
    if (this.desktopLocalRetry) clearTimeout(this.desktopLocalRetry);
    this.desktopLocalRetry = undefined;
    this.desktopLocalAttempt = 0;
    // Discard any pre-startup probe still waiting in flight so discovery runs immediately against the live Host.
    this.desktopLocalSeq++;
    this.desktopLocalAbort?.abort();
    this.desktopLocalAbort = undefined;
    this.desktopLocalRequest = undefined;
    this.desktopRefresh = undefined;
    void this.refreshDesktop();
    for (const connection of this.connections.values()) {
      if (connection.computer.key === DESKTOP_LOCAL) {
        if (connection.link.status === "online") {
          void connection.link.probe?.(1_500, { reconnect: true });
        } else {
          connection.link.reconnectNow(true);
        }
      } else {
        connection.link.reconnectNow();
      }
    }
  }

  private setLocalComputer(computer?: Computer): void {
    if (computer) {
      if (this.desktopLocalRetry) clearTimeout(this.desktopLocalRetry);
      this.desktopLocalRetry = undefined;
      this.desktopLocalAttempt = undefined;
    }
    const localOnline =
      !computer &&
      this.connections
        .values()
        .some((connection) => connection.computer.key === DESKTOP_LOCAL && connection.link.status === "online");
    let resolvedLocal: Computer | undefined;
    let reboundFromKey: string | undefined;
    this.state.setState((state) => {
      const previous = state.localComputer ?? state.computers.find((item) => item.key === DESKTOP_LOCAL);
      const local = computer
        ? {
            ...computer,
            relayId:
              computer.relayId ?? (computer.machine.id === previous?.machine.id ? previous.relayId : undefined),
          }
        : previous
          ? { ...previous, machine: { ...previous.machine, online: Boolean(localOnline) } }
          : undefined;
      resolvedLocal = local;
      const merged = this.mergeComputers(
        state.computers.filter((item) => item.key !== DESKTOP_LOCAL),
        local,
      );
      if (
        local?.machine.online &&
        local.relayId &&
        state.connection &&
        state.connection.computer.key !== DESKTOP_LOCAL &&
        (state.connection.computer.machine.id === local.relayId ||
          state.connection.computer.key.endsWith(`#${local.relayId}`))
      ) {
        reboundFromKey = state.connection.computer.key;
      }
      return {
        localComputer: local,
        computers: merged,
        localError: computer || localOnline ? undefined : "本机服务未运行，请在本机管理中启动。",
      };
    });

    if (resolvedLocal?.machine.online && reboundFromKey) {
      // Cold-boot relay alias was active while local Host booted: promote atomically to `desktop:local`.
      this.select(resolvedLocal);
      this.notifyComputerRebound(reboundFromKey, DESKTOP_LOCAL);
      return;
    }

    if (
      resolvedLocal?.machine.online &&
      resolvedLocal.relayId &&
      this.selected &&
      this.selected !== DESKTOP_LOCAL &&
      this.selected.endsWith(`#${resolvedLocal.relayId}`)
    ) {
      const previousSelected = this.selected;
      this.select(resolvedLocal);
      this.notifyComputerRebound(previousSelected, DESKTOP_LOCAL);
      return;
    }

    if (
      resolvedLocal?.machine.online &&
      !this.state.getState().connection &&
      (!this.selected || this.computerForKey(this.selected)?.key === DESKTOP_LOCAL)
    ) {
      this.select(resolvedLocal);
      return;
    }

    if (computer?.machine.online) {
      const localConn = this.connections.get(DESKTOP_LOCAL);
      if (localConn && localConn.link.status !== "online" && localConn.link.status !== "locked") {
        localConn.link.reconnectNow(true);
      }
    }
  }

  private mergeComputers(computers: Computer[], local: Computer | undefined): Computer[] {
    for (const [key, alias] of this.localAliases) {
      if (!local?.relayId || alias.machine.id !== local.relayId) this.localAliases.delete(key);
    }
    for (const computer of computers) {
      if (computer.key !== DESKTOP_LOCAL && local?.relayId === computer.machine.id) {
        this.localAliases.set(computer.key, computer);
      }
    }
    const byKey = new Map(
      [...this.localAliases.values(), ...computers].map((computer) => [
        computer.key,
        this.annotateLan(computer),
      ]),
    );
    byKey.delete(DESKTOP_LOCAL);
    return deduplicateLocalComputer([...(local ? [local] : []), ...byKey.values()]);
  }

  private lanCooldownKey(computerKey: string, lanUrl: string): string {
    return `${computerKey}|${lanUrl}`;
  }

  private isLanOnCooldown(computerKey: string, lanUrl: string): boolean {
    const until = this.lanFailedUntil.get(this.lanCooldownKey(computerKey, lanUrl));
    if (until === undefined) return false;
    if (Date.now() >= until) {
      this.lanFailedUntil.delete(this.lanCooldownKey(computerKey, lanUrl));
      return false;
    }
    return true;
  }

  private markLanCooldown(computerKey: string, lanUrl: string, durationMs = 30_000): void {
    this.lanFailedUntil.set(this.lanCooldownKey(computerKey, lanUrl), Date.now() + durationMs);
  }

  private annotateLan(computer: Computer): Computer {
    if (computer.key === DESKTOP_LOCAL || computer.gateway === "direct") {
      return computer;
    }
    const resolved = resolveLanEndpointForComputer(computer, this.lanHosts);
    const candidateUrl = resolved?.url ?? this.manualLanUrls.get(computer.key);
    const nextLanUrl =
      candidateUrl && candidateUrl !== computer.gateway ? candidateUrl : undefined;
    const nextReachable = Boolean(resolved);
    const nextMatchedBy = resolved?.matchedBy;
    if (
      computer.lanUrl === nextLanUrl &&
      Boolean(computer.lanReachable) === nextReachable &&
      computer.lanMatchedBy === nextMatchedBy
    ) {
      return computer;
    }
    return {
      ...computer,
      lanUrl: nextLanUrl,
      lanReachable: nextReachable,
      lanMatchedBy: nextMatchedBy,
    };
  }

  private resolveActiveLanUrl(computer: Computer): string | undefined {
    if (computer.key === DESKTOP_LOCAL || computer.gateway === "direct") return undefined;
    const resolved = resolveLanEndpointForComputer(computer, this.lanHosts);
    const url = resolved?.url ?? this.manualLanUrls.get(computer.key) ?? computer.lanUrl;
    if (!url || url === computer.gateway) return undefined;
    if (this.isLanOnCooldown(computer.key, url)) return undefined;
    return url;
  }

  private lanRelay(address: string): RelayClient {
    if (!this.identity || !this.active) {
      throw new Error("桌面连接引擎尚未就绪");
    }
    const gateway = validateGateway(address);
    const existingPrimary = this.relays.get(gateway);
    if (existingPrimary) return existingPrimary;
    const existingLan = this.lanRelays.get(gateway);
    if (existingLan) return existingLan;
    const electron = isElectronRuntime();
    const relay = new RelayClient({
      url: gateway + RELAY_PATH,
      identity: this.identity,
      role: "device",
      name: electron ? "LinkShell Desktop" : "LinkShell Web",
      platform: electron ? relayPlatformLabel() : "web",
      createSocket: (url) => new WebSocket(url) as unknown as RelaySocket,
    });
    this.lanRelays.set(gateway, relay);
    relay.start();
    return relay;
  }

  private normalizeLanGateway(gateway: string): string {
    try {
      return validateGateway(gateway);
    } catch {
      return gateway;
    }
  }

  private adjustActiveLanDial(gateway: string, delta: 1 | -1): void {
    const normalized = this.normalizeLanGateway(gateway);
    const next = (this.activeLanDials.get(normalized) ?? 0) + delta;
    if (next <= 0) this.activeLanDials.delete(normalized);
    else this.activeLanDials.set(normalized, next);
  }

  private setConnectionTransportMode(connection: Connection | undefined, mode: "lan" | "gateway"): void {
    if (!connection || connection.transportMode === mode) return;
    connection.transportMode = mode;
    this.state.setState((state) => {
      if (state.connection?.computer.key !== connection.computer.key) return state;
      if (state.connection.transportMode === mode) return state;
      return { connection: { ...state.connection, transportMode: mode } };
    });
  }

  private releaseUnusedLanRelay(gateway: string): void {
    const normalized = this.normalizeLanGateway(gateway);
    const lanRelay = this.lanRelays.get(normalized);
    if (!lanRelay) return;
    if ((this.activeLanDials.get(normalized) ?? 0) > 0) return;
    for (const probeKey of this.lanProbes) {
      if (probeKey.endsWith(`|${normalized}`)) return;
    }
    for (const connection of this.connections.values()) {
      if (
        connection.transportMode === "lan" &&
        connection.computer.lanUrl &&
        this.normalizeLanGateway(connection.computer.lanUrl) === normalized
      ) {
        return;
      }
    }
    lanRelay.stop();
    this.lanRelays.delete(normalized);
  }

  /**
   * Marks an interactive remote screen session active on `computerKey` so mDNS LAN upgrades
   * defer until all live screens and byte streams on that connection become idle.
   */
  holdInteractiveSession(computerKey: string): () => void {
    const next = (this.activeInteractiveSessions.get(computerKey) ?? 0) + 1;
    this.activeInteractiveSessions.set(computerKey, next);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.activeInteractiveSessions.get(computerKey) ?? 1) - 1;
      if (remaining <= 0) {
        this.activeInteractiveSessions.delete(computerKey);
        this.maybeRunDeferredLanUpgrade(computerKey);
      } else {
        this.activeInteractiveSessions.set(computerKey, remaining);
      }
    };
  }

  /** True when `computerKey` has an open remote screen session or live byte stream. */
  hasActiveLiveSession(computerKey: string): boolean {
    return (
      (this.activeStreams.get(computerKey) ?? 0) > 0 ||
      (this.activeInteractiveSessions.get(computerKey) ?? 0) > 0
    );
  }

  private adjustActiveStreams(computerKey: string, delta: 1 | -1): void {
    const next = (this.activeStreams.get(computerKey) ?? 0) + delta;
    if (next <= 0) {
      this.activeStreams.delete(computerKey);
      this.maybeRunDeferredLanUpgrade(computerKey);
    } else {
      this.activeStreams.set(computerKey, next);
    }
  }

  private maybeRunDeferredLanUpgrade(computerKey: string): void {
    if (!this.active || !this.identity || this.hasActiveLiveSession(computerKey)) return;
    const deferredLanUrl = this.deferredLanUpgrades.get(computerKey);
    if (!deferredLanUrl) return;
    this.deferredLanUpgrades.delete(computerKey);
    const connection = this.connections.get(computerKey);
    if (!connection || connection.transportMode === "lan") return;
    const activeLanUrl = this.resolveActiveLanUrl(connection.computer);
    if (!activeLanUrl || activeLanUrl === connection.computer.gateway) return;
    if (connection.link.status !== "online") {
      connection.link.reconnectNow();
    } else {
      this.probeAndUpgradeLanConnection(connection, activeLanUrl);
    }
  }

  /**
   * Verifies that an already-online cloud computer is authorized and reachable on a newly discovered
   * LAN gateway before triggering a reconnect, avoiding any offline flash on unpaired LAN hosts
   * and deferring upgrades while an active remote screen or byte stream is open.
   */
  private probeAndUpgradeLanConnection(connection: Connection, lanUrl: string): void {
    if (!this.active || !this.identity) return;
    const computerKey = connection.computer.key;
    const normalizedLanUrl = this.normalizeLanGateway(lanUrl);
    if (this.hasActiveLiveSession(computerKey)) {
      this.deferredLanUpgrades.set(computerKey, normalizedLanUrl);
      return;
    }
    const probeKey = this.lanCooldownKey(computerKey, normalizedLanUrl);
    if (this.lanProbes.has(probeKey) || this.isLanOnCooldown(computerKey, normalizedLanUrl)) {
      return;
    }
    this.lanProbes.add(probeKey);
    const generation = this.generation;
    let relay: RelayClient;
    try {
      relay = this.lanRelay(normalizedLanUrl);
    } catch {
      this.lanProbes.delete(probeKey);
      this.markLanCooldown(computerKey, normalizedLanUrl, 60_000);
      return;
    }
    void relay
      .request("machines.list", {}, 2_000)
      .then(({ machines }) => {
        if (!this.active || generation !== this.generation) return;
        const matched = machines.some(
          (machine) => machine.id === connection.computer.machine.id && machine.online,
        );
        if (matched) {
          if (connection.transportMode !== "lan") {
            if (this.hasActiveLiveSession(computerKey)) {
              this.deferredLanUpgrades.set(computerKey, normalizedLanUrl);
              this.lanProbes.delete(probeKey);
              this.releaseUnusedLanRelay(normalizedLanUrl);
              return;
            }
            // `force = true` is required because `HostLink.reconnectNow(false)` is a no-op while online.
            connection.link.reconnectNow(true);
          }
        } else {
          this.markLanCooldown(computerKey, normalizedLanUrl, 60_000);
          this.lanProbes.delete(probeKey);
          this.releaseUnusedLanRelay(normalizedLanUrl);
        }
      })
      .catch(() => {
        if (!this.active || generation !== this.generation) return;
        this.markLanCooldown(computerKey, normalizedLanUrl, 60_000);
        this.lanProbes.delete(probeKey);
        this.releaseUnusedLanRelay(normalizedLanUrl);
      })
      .finally(() => {
        this.lanProbes.delete(probeKey);
      });
  }

  /** Ingests live mDNS LAN host snapshots and upgrades matching connections when reachable on LAN. */
  applyLanHosts(hosts: LanHostEntry[]): void {
    this.lanHosts = hosts;
    this.state.setState((state) => {
      const nextComputers = state.computers.map((item) => this.annotateLan(item));
      const active = state.connection;
      let nextConnection = active;
      if (active) {
        const updatedActive = this.annotateLan(active.computer);
        if (updatedActive !== active.computer) {
          active.computer = updatedActive;
          nextConnection = { ...active, computer: updatedActive };
        }
      }
      return {
        lanHosts: hosts,
        computers: nextComputers,
        connection: nextConnection,
      };
    });

    if (!this.active || !this.identity) return;
    for (const connection of this.connections.values()) {
      const updated = this.annotateLan(connection.computer);
      if (updated !== connection.computer) {
        connection.computer = updated;
      }
      const lanUrl = this.resolveActiveLanUrl(connection.computer);
      if (!lanUrl || connection.transportMode === "lan") continue;
      if (connection.link.status !== "online") {
        connection.link.reconnectNow();
      } else {
        this.probeAndUpgradeLanConnection(connection, lanUrl);
      }
    }
  }

  refreshLocal(): Promise<void> {
    if (!this.active) return Promise.resolve();
    if (this.desktopLocalRequest) return this.desktopLocalRequest;
    const generation = this.generation;
    const seq = ++this.desktopLocalSeq;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    this.desktopLocalAbort = controller;
    const request = fetchDesktopLocalComputer(controller.signal)
      .then((computer) => {
        if (generation === this.generation && seq === this.desktopLocalSeq) {
          this.setLocalComputer(computer);
        }
      })
      .catch((error: unknown) => {
        if (generation !== this.generation || seq !== this.desktopLocalSeq) return;
        this.setLocalComputer(undefined);
        this.state.setState({ localError: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => {
        clearTimeout(timeout);
        if (this.desktopLocalRequest === request) {
          this.desktopLocalRequest = undefined;
          this.desktopLocalAbort = undefined;
        }
        if (seq === this.desktopLocalSeq) {
          this.retryInitialLocalDiscovery(generation);
        }
      });
    this.desktopLocalRequest = request;
    return request;
  }

  private retryInitialLocalDiscovery(generation: number): void {
    if (
      !this.active ||
      generation !== this.generation ||
      this.desktopLocalRetry ||
      this.desktopLocalAttempt === undefined
    ) {
      return;
    }
    const delay = [500, 1_000, 2_000, 4_000, 8_000][this.desktopLocalAttempt++];
    if (delay === undefined) {
      this.desktopLocalAttempt = undefined;
      return;
    }
    this.desktopLocalRetry = setTimeout(() => {
      this.desktopLocalRetry = undefined;
      if (this.active && generation === this.generation) void this.refreshLocal();
    }, delay);
  }

  private refreshDesktop(): Promise<void> {
    if (this.desktopRefresh) return this.desktopRefresh;
    const pending = Promise.all([
      this.refreshLocal(),
      fetchDesktopAccount().then(
        () => {},
        (error: unknown) => this.report(error),
      ),
    ])
      .then(() => {})
      .finally(() => {
        if (this.desktopRefresh === pending) this.desktopRefresh = undefined;
      });
    this.desktopRefresh = pending;
    return pending;
  }

  private async resolveAccountToken(expectedUserId?: string): Promise<string | undefined> {
    const account = await fetchDesktopAccount();
    if (expectedUserId !== undefined) {
      if (!account.userId) throw new Error("登录已失效，请重新登录");
      if (account.userId !== expectedUserId) throw new Error("账号已切换，请在当前账户下重新操作");
    }
    return account.accessToken;
  }

  relay(address: string): RelayClient {
    if (!this.identity || !this.active) {
      throw new Error("桌面连接引擎尚未就绪");
    }
    const gateway = validateGateway(address);
    const existing = this.relays.get(gateway);
    if (existing) return existing;
    const useAccount =
      gateway === OFFICIAL_GATEWAY &&
      (hasDesktopSidecar() || gatewayDeployment() !== "self-hosted");
    const electron = isElectronRuntime();
    const relay = new RelayClient({
      url: gateway + RELAY_PATH,
      identity: this.identity,
      role: "device",
      name: electron ? "LinkShell Desktop" : "LinkShell Web",
      platform: electron ? relayPlatformLabel() : "web",
      token: useAccount
        ? async () => {
            const accountRevision = this.accountRevision;
            const userId = this.authUser;
            try {
              const token = await this.resolveAccountToken(userId);
              if (accountRevision !== this.accountRevision || userId !== this.authUser) {
                throw new Error("账号已更新，正在重新连接");
              }
              return token;
            } catch (error) {
              if (accountRevision === this.accountRevision) this.report(error);
              throw error;
            }
          }
        : undefined,
      createSocket: (url) => {
        const socket = new WebSocket(url);
        const send = socket.send.bind(socket);
        socket.send = (data) => {
          if (typeof data === "string" && useAccount && this.authUser) {
            const frame = JSON.parse(data) as { t?: string; token?: string };
            if (frame.t === "auth" && !frame.token) {
              socket.close(4001, "账号续期失败，正在重试");
              return;
            }
          }
          send(data);
        };
        return socket as unknown as RelaySocket;
      },
    });

    this.relays.set(gateway, relay);
    relay.onStatus((status, error) => {
      const message = error ? relayErrorMessage(error) : undefined;
      const raised = this.relayErrors.get(gateway);
      if (message) this.relayErrors.set(gateway, message);
      else if (status === "online") this.relayErrors.delete(gateway);
      this.state.setState((state) => ({
        relayStatus: { ...state.relayStatus, [gateway]: status },
        ...(message
          ? { error: message }
          : status === "online" && raised !== undefined && state.error === raised
            ? { error: undefined }
            : {}),
      }));
      if (status === "online") {
        for (const connection of this.connections.values()) {
          if (connection.computer.gateway === gateway) connection.link.reconnectNow();
        }
        void this.refresh(gateway).catch((err: unknown) => this.report(err));
      }
    });

    relay.on("machines.changed", () => {
      void this.refresh(gateway).catch((err: unknown) => this.report(err));
    });

    relay.on("presence", ({ id, online }) => {
      if (online) {
        for (const connection of this.connections.values()) {
          if (connection.computer.gateway === gateway && connection.computer.machine.id === id) {
            connection.link.reconnectNow();
          }
        }
      }
      const aliasKey = `${gateway}#${id}`;
      const alias = this.localAliases.get(aliasKey);
      if (alias) this.localAliases.set(aliasKey, { ...alias, machine: { ...alias.machine, online } });
      if (
        online &&
        !alias &&
        !this.state.getState().computers.some((item) => item.gateway === gateway && item.machine.id === id)
      ) {
        void this.refresh(gateway).catch((err: unknown) => this.report(err));
        return;
      }
      this.state.setState((state) => ({
        computers: this.mergeComputers(
          state.computers.map((item) =>
            item.gateway === gateway && item.machine.id === id
              ? { ...item, machine: { ...item.machine, online } }
              : item,
          ),
          state.localComputer,
        ),
      }));
    });

    relay.start();
    return relay;
  }

  async refresh(gateway: string): Promise<void> {
    const relay = this.relays.get(gateway);
    if (!relay) return;
    const generation = this.generation;
    const accountUser = this.authUser;
    const accountRevision = this.accountRevision;
    const { machines } = await relay.request("machines.list", {});
    if (
      generation !== this.generation ||
      relay !== this.relays.get(gateway) ||
      (gateway === OFFICIAL_GATEWAY && (accountUser !== this.authUser || accountRevision !== this.accountRevision))
    ) {
      return;
    }
    const usesAccount =
      gateway === OFFICIAL_GATEWAY &&
      (hasDesktopSidecar() || gatewayDeployment() !== "self-hosted");
    const accountMatches = usesAccount && Boolean(accountUser) && relay.account?.userId === accountUser;
    const found = machines
      .filter((machine) => machine.via === "paired" || accountMatches)
      .map((machine) => ({
        gateway,
        machine,
        key: `${gateway}#${machine.id}`,
      }));
    for (const [key, alias] of this.localAliases) {
      if (alias.gateway === gateway) this.localAliases.delete(key);
    }
    for (const computer of found) computerNames.remember(computer);
    this.state.setState((state) => ({
      computers: this.mergeComputers(
        [...state.computers.filter((item) => item.gateway !== gateway), ...found],
        state.localComputer,
      ),
    }));
    const current = this.state.getState();
    if (!current.connection) {
      const chosen =
        computerAtKey(current.computers, this.selected, current.localComputer) ??
        current.computers.find((item) => item.machine.online);
      if (chosen) this.select(chosen);
    }
    if (usesAccount && accountUser && !accountMatches) {
      this.state.setState({ error: ACCOUNT_BINDING_ERROR });
    } else if (usesAccount && this.state.getState().error === ACCOUNT_BINDING_ERROR) {
      this.state.setState({ error: undefined });
    }
  }

  select(computer: Computer): void {
    const resolved = this.computerForKey(computer.key) ?? computer;
    const active = this.state.getState().connection;
    if (active?.computer.key === resolved.key) {
      this.selected = resolved.key;
      saveLocal(STORAGE_KEYS.selected, resolved.key);
      saveLocal(STORAGE_KEYS.currentComputer, resolved.key);
      this.state.setState({ error: undefined });
      if (active.link.status !== "online") {
        active.link.reconnectNow(true);
        if (resolved.key === DESKTOP_LOCAL && isElectronDesktop) {
          void this.refreshLocal();
        }
      } else {
        active.link.reconnectNow();
      }
      return;
    }
    this.selected = resolved.key;
    saveLocal(STORAGE_KEYS.selected, resolved.key);
    saveLocal(STORAGE_KEYS.currentComputer, resolved.key);
    if (!this.identity || !this.active) {
      return;
    }
    const retained = this.retainComputer(resolved);
    const previousRelease = this.releaseSelected;
    this.releaseSelected = retained.release;
    // Swap the active connection atomically before releasing the old lease so React subscribers
    // never churn through a transient `connection: undefined` teardown between two computers.
    this.state.setState({ connection: retained.connection, error: undefined });
    if (previousRelease) {
      try {
        previousRelease();
      } catch (err) {
        this.report(err);
      }
    }
  }

  computerForKey(key: string): Computer | undefined {
    const state = this.state.getState();
    return computerAtKey(state.computers, key, state.localComputer);
  }

  /** Returns an already-open connection for `key` without retaining a new reference. */
  connectionForKey(key: string): Connection | undefined {
    const active = this.state.getState().connection;
    if (active?.computer.key === key) return active;
    return this.connections.get(key);
  }

  retainComputer(computer: Computer, options?: { metadataOnly?: boolean }) {
    if (!this.identity || !this.active) throw new Error("桌面连接引擎尚未就绪");
    return this.connections.acquire(this.computerForKey(computer.key) ?? computer, options);
  }

  private openComputer(computer: Computer): { connection: Connection; close: () => void } {
    if (!this.identity) throw new Error("设备身份尚未就绪");
    const identity = this.identity;
    const local = computer.key === DESKTOP_LOCAL && computer.gateway === DESKTOP_LOCAL;
    const directUrl =
      !local && computer.gateway === "direct" && computer.key.startsWith("direct:")
        ? computer.key.slice("direct:".length)
        : undefined;
    const relay = local || directUrl ? undefined : this.relay(computer.gateway);
    const tokenKey = STORAGE_KEYS.accessToken(computer.key);
    const connectionRef: { current?: Connection } = {};
    const link = new HostLink({
      url: computer.key,
      createSocket: () => {
        if (local) {
          return openDesktopHostSocket();
        }
        if (directUrl) {
          return new WebSocket(directUrl) as unknown as SocketLike;
        }
        const latest =
          this.computerForKey(computer.key) ?? connectionRef.current?.computer ?? computer;
        const openGateway = () => new TunnelSocket(relay!, identity, latest.machine);
        const lanUrl = this.resolveActiveLanUrl(latest);
        if (!lanUrl || lanUrl === latest.gateway) {
          this.setConnectionTransportMode(connectionRef.current, "gateway");
          return openGateway();
        }
        const normalizedLanUrl = this.normalizeLanGateway(lanUrl);
        this.adjustActiveLanDial(normalizedLanUrl, 1);
        let dialSettled = false;
        const finishDial = () => {
          if (dialSettled) return;
          dialSettled = true;
          this.adjustActiveLanDial(normalizedLanUrl, -1);
        };
        const hybrid = new HybridLanGatewaySocket({
          openLan: () => new TunnelSocket(this.lanRelay(normalizedLanUrl), identity, latest.machine),
          openGateway,
          onRouteSelected: (mode) => {
            finishDial();
            this.setConnectionTransportMode(connectionRef.current, mode);
            if (mode === "lan") {
              this.lanFailedUntil.delete(this.lanCooldownKey(latest.key, normalizedLanUrl));
              this.deferredLanUpgrades.delete(latest.key);
            } else {
              this.releaseUnusedLanRelay(normalizedLanUrl);
            }
          },
          onLanFailed: () => {
            finishDial();
            this.markLanCooldown(latest.key, normalizedLanUrl);
            this.releaseUnusedLanRelay(normalizedLanUrl);
          },
        });
        const origClose = hybrid.close.bind(hybrid);
        hybrid.close = () => {
          finishDial();
          origClose();
          this.releaseUnusedLanRelay(normalizedLanUrl);
        };
        const origTerminate = hybrid.terminate.bind(hybrid);
        hybrid.terminate = () => {
          finishDial();
          origTerminate();
          this.releaseUnusedLanRelay(normalizedLanUrl);
        };
        return hybrid;
      },
      lazyImages: true,
      accessToken: local
        ? undefined
        : {
            load: () => {
              const saved = readLocal<string>(tokenKey, "");
              return saved || undefined;
            },
            save: (token) => {
              saveLocal(tokenKey, token ?? undefined);
            },
          },
    });
    const persistence = createDesktopStorePersistence(computer.key);
    const store = createClientStore(link, {
      lazyImages: true,
      disableLive: true,
      sessionPreferences,
      ...persistence,
    });
    const sessions = new SessionSubscriptions(store);
    const streams = new HostStreams(link, {
      connector: local ? undefined : browserDirect,
      iceServers: () => store.getState().machine?.direct?.iceServers,
    });
    const rawOpenStream = streams.open.bind(streams);
    streams.open = async (port, handlers, options) => {
      const streamKey = computer.key;
      this.adjustActiveStreams(streamKey, 1);
      let released = false;
      const releaseStream = () => {
        if (released) return;
        released = true;
        this.adjustActiveStreams(streamKey, -1);
      };
      try {
        const opened = await rawOpenStream(
          port,
          {
            data: handlers.data,
            closed: (error) => {
              releaseStream();
              handlers.closed(error);
            },
          },
          options,
        );
        const rawClose = opened.close.bind(opened);
        return {
          get direct() {
            return opened.direct;
          },
          write: (bytes) => opened.write(bytes),
          close: () => {
            releaseStream();
            rawClose();
          },
        };
      } catch (error) {
        releaseStream();
        throw error;
      }
    };
    streams.stop();
    const connection: Connection = {
      computer: this.annotateLan(computer),
      link,
      store,
      streams,
      sessions,
    };
    connectionRef.current = connection;
    const unsubscribe = store.subscribe((state, previous) => {
      if (
        local &&
        isElectronDesktop &&
        state.status === "reconnecting" &&
        previous.status !== "reconnecting"
      ) {
        // Verify local socket truth whenever the local HostLink drops so the UI never displays
        // a stale "本机 · 在线" badge while the top-left spinner keeps reconnecting.
        void this.refreshLocal();
      }
      if (directUrl && state.status !== previous.status) {
        const directOnline = state.status === "online";
        if (connection.computer.machine.online !== directOnline) {
          const updatedDirect = {
            ...connection.computer,
            machine: { ...connection.computer.machine, online: directOnline },
          };
          connection.computer = updatedDirect;
          this.state.setState((current) => ({
            computers: current.computers.map((item) =>
              item.key === computer.key ? updatedDirect : item,
            ),
            connection:
              current.connection?.computer.key === computer.key
                ? { ...current.connection, computer: updatedDirect }
                : current.connection,
          }));
        }
      }
      if (state.machine === previous.machine) return;
      if (local && state.machine?.relayMachineId) {
        const learnedRelayId = state.machine.relayMachineId;
        const currentLocal = this.state.getState().localComputer;
        if (currentLocal && currentLocal.relayId !== learnedRelayId) {
          this.setLocalComputer({ ...currentLocal, relayId: learnedRelayId });
        }
      }
      if (state.machine?.naming) {
        computerNames.sync(computer, state.machine);
        const name = state.machine.hostname;
        const configured = state.machine.naming.configured;
        const updated = withHostName(connection.computer, name, configured);
        connection.computer = updated;
        // Every connection learns its computer's name when it opens. One that says nothing new
        // must leave the state alone: a new object here makes whoever holds this connection by
        // that object let go and reconnect, which brings the same name again, with no end.
        this.state.setState((current) => {
          const computers = current.computers.map((item) =>
            item.key === computer.key ? withHostName(item, name, configured) : item,
          );
          const active = current.connection;
          const connectionNext =
            active?.computer.key === computer.key && active.computer !== updated
              ? { ...active, computer: updated }
              : active;
          const localNext =
            current.localComputer?.key === computer.key
              ? withHostName(current.localComputer, name, configured)
              : current.localComputer;
          if (
            connectionNext === active &&
            localNext === current.localComputer &&
            computers.every((item, index) => item === current.computers[index])
          ) {
            return current;
          }
          return { computers, connection: connectionNext, localComputer: localNext };
        });
      }
      streams.connect();
    });
    store.getState().connect();
    return {
      connection,
      close: () => {
        this.deferredLanUpgrades.delete(computer.key);
        this.activeStreams.delete(computer.key);
        sessions.close();
        unsubscribe();
        streams.stop();
        store.getState().disconnect();
      },
    };
  }

  async pair(address: string, codeOrLink: string): Promise<Computer> {
    const trimmed = codeOrLink.trim();
    const link = trimmed.startsWith("linkshell:") ? decodePairingLink(trimmed) : undefined;
    if (trimmed.startsWith("linkshell:") && !link) {
      throw new Error("配对链接格式不正确");
    }
    if (!link && !/^\d{6}$/.test(trimmed)) {
      throw new Error("请输入 6 位配对码");
    }
    const gateway = validateGateway((link?.gateway ?? address).replace(/^http/, "ws"));
    const relay = this.relay(gateway);
    const machine = link
      ? await pairByLink(relay, this.identity!, link)
      : await pairByCode(relay, this.identity!, trimmed);
    const computer: Computer = { key: `${gateway}#${machine.id}`, gateway, machine };
    this.paired = [...this.paired.filter((item) => item.key !== computer.key), computer];
    saveLocal(STORAGE_KEYS.paired, this.paired);
    saveLocal(STORAGE_KEYS.source, "self-hosted");
    saveLocal(STORAGE_KEYS.gateway, gateway);
    this.state.setState({ source: "self-hosted", gateway });
    await this.refresh(gateway);
    this.select(computer);
    return computer;
  }

  /** Connects directly in 1 click to an mDNS-discovered LAN machine (or upgrades an existing cloud match to LAN). */
  connectLanHost(host: LanHostEntry): Computer {
    const currentState = this.state.getState();
    const local = currentState.localComputer;
    if (local && matchLanHostEntry(host, local)) {
      this.select(local);
      return local;
    }

    const existing = currentState.computers.find(
      (item) => item.key !== DESKTOP_LOCAL && Boolean(matchLanHostEntry(host, item)),
    );
    const wsUrl = lanHostEntryUrl(host);

    if (existing && existing.gateway !== "direct" && existing.machine.online) {
      if (wsUrl && wsUrl !== existing.gateway && existing.machine.boxKey) {
        const normalizedLanUrl = this.normalizeLanGateway(wsUrl);
        this.manualLanUrls.set(existing.key, normalizedLanUrl);
        this.lanFailedUntil.delete(this.lanCooldownKey(existing.key, normalizedLanUrl));
        const matchedBy = matchLanHostEntry(host, existing);
        const upgraded: Computer = {
          ...existing,
          lanUrl: normalizedLanUrl,
          lanReachable: true,
          lanMatchedBy: matchedBy,
        };
        this.state.setState((state) => ({
          computers: state.computers.map((item) => (item.key === existing.key ? upgraded : item)),
          connection:
            state.connection?.computer.key === existing.key
              ? { ...state.connection, computer: upgraded }
              : state.connection,
        }));
        const openConn = this.connectionForKey(existing.key);
        if (openConn) {
          openConn.computer = upgraded;
          openConn.transportMode = undefined;
        }
        this.select(upgraded);
        // `force = true` drops the active cloud tunnel and immediately races the LAN path.
        this.connectionForKey(existing.key)?.link.reconnectNow(true);
        return upgraded;
      }
      this.select(existing);
      return existing;
    }

    if (!wsUrl) {
      if (existing) {
        this.select(existing);
        return existing;
      }
      throw new Error("该局域网主机未公布直连端口，请通过 6 位配对码或二维码连接");
    }

    // Prefer the real Ed25519 peer id (`existing.machine.id`) over the mDNS `machine.json` UUID
    // so `refresh(wsUrl)` matches the same key instead of creating a duplicate computer entry.
    const targetMachineId = existing?.machine.id || host.machineId;
    const lanGatewayKey = `${wsUrl}#${targetMachineId}`;
    const existingOnLan = currentState.computers.find(
      (item) =>
        item.key === lanGatewayKey ||
        (item.gateway === wsUrl && (item.machine.id === targetMachineId || item.machine.id === host.machineId)),
    );
    if (existingOnLan) {
      this.select(existingOnLan);
      return existingOnLan;
    }

    // `linkshell host --lan` serves an encrypted Gateway at `/v2/connect` rather than a raw WS.
    // Reuse a paired machine's real Ed25519/X25519 identity over the LAN gateway when known;
    // otherwise prompt the user to complete 6-digit / QR pairing against the LAN gateway URL.
    if (!existing?.machine.boxKey) {
      throw new Error(`该局域网主机运行在加密网关 ${wsUrl}，请使用该地址通过 6 位配对码或二维码完成配对`);
    }

    const computer: Computer = {
      key: lanGatewayKey,
      gateway: wsUrl,
      machine: {
        ...existing.machine,
        name: host.name || existing.machine.name || host.host || wsUrl,
        namingConfigured: Boolean(host.name) || existing.machine.namingConfigured,
        online: true,
      },
    };
    this.paired = [
      ...this.paired.filter(
        (item) =>
          item.key !== lanGatewayKey &&
          !(item.gateway === wsUrl && (item.machine.id === targetMachineId || item.machine.id === host.machineId)),
      ),
      computer,
    ];
    saveLocal(STORAGE_KEYS.paired, this.paired);
    this.state.setState((state) => ({
      computers: this.mergeComputers(
        [
          ...state.computers.filter(
            (item) =>
              item.key !== lanGatewayKey &&
              !(item.gateway === wsUrl && (item.machine.id === targetMachineId || item.machine.id === host.machineId)),
          ),
          computer,
        ],
        state.localComputer,
      ),
    }));
    this.select(computer);
    return computer;
  }

  async forget(computer: Computer): Promise<void> {
    if (computer.key === DESKTOP_LOCAL) {
      throw new Error("本机无需配对，请在本机管理中查看或停止服务");
    }
    if (computer.gateway !== "direct") {
      await this.relay(computer.gateway).request("machines.forget", {
        machineId: computer.machine.id,
      });
    }
    this.paired = this.paired.filter((item) => item.key !== computer.key);
    saveLocal(STORAGE_KEYS.paired, this.paired);
    saveLocal(STORAGE_KEYS.accessToken(computer.key), undefined);
    void clearDesktopStorePersistence(computer.key);
    if (this.state.getState().connection?.computer.key === computer.key) {
      this.disconnect();
    }
    this.connections.remove(computer.key);
    this.localAliases.delete(computer.key);
    this.manualLanUrls.delete(computer.key);
    this.deferredLanUpgrades.delete(computer.key);
    this.state.setState((state) => ({
      computers: this.mergeComputers(
        state.computers.filter((item) => item.key !== computer.key),
        state.localComputer,
      ),
    }));
  }

  async refreshComputers(): Promise<void> {
    if (!this.active) return;
    const work: Promise<unknown>[] = [];
    if (isElectronDesktop) work.push(this.refreshDesktop());
    for (const [gateway, relay] of this.relays) {
      if (relay.status === "online") work.push(this.refresh(gateway));
      else relay.reconnectNow();
    }
    const failed = (await Promise.allSettled(work)).find((result) => result.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
  }

  reconnect(): void {
    if (!this.active) return;
    this.lanFailedUntil.clear();
    if (isElectronDesktop) {
      void retryDesktopStorage();
      void this.refreshDesktop();
      void refreshLanDiscovery()
        .then((hosts) => {
          if (this.active && hosts.length > 0) this.applyLanHosts(hosts);
        })
        .catch(() => undefined);
    }
    for (const relay of this.relays.values()) {
      relay.probe?.();
      relay.reconnectNow();
    }
    for (const relay of this.lanRelays.values()) {
      relay.probe?.();
      relay.reconnectNow();
    }
    for (const connection of this.connections.values()) {
      void connection.link.probe?.();
      connection.link.reconnectNow();
      connection.streams.connect();
    }
  }

  disconnect(): void {
    this.releaseSelected?.();
    this.releaseSelected = undefined;
    this.state.setState({ connection: undefined });
  }

  stop(): void {
    this.generation++;
    this.active = false;
    this.pendingAccountFrom = undefined;
    if (this.desktopLocalRetry) clearTimeout(this.desktopLocalRetry);
    this.desktopLocalRetry = undefined;
    this.desktopLocalAttempt = undefined;
    this.desktopLocalSeq++;
    this.desktopLocalAbort?.abort();
    this.desktopLocalAbort = undefined;
    this.desktopLocalRequest = undefined;
    this.desktopRefresh = undefined;
    this.detachSidecarEvents?.();
    this.detachSidecarEvents = undefined;
    this.detachLanHosts?.();
    this.detachLanHosts = undefined;
    if (this.lanDiscoveryHeld) {
      this.lanDiscoveryHeld = false;
      void stopLanDiscovery();
    }
    stopSidecarEvents();
    if (this.accountAuthTimer) clearTimeout(this.accountAuthTimer);
    this.accountAuthTimer = undefined;
    this.disconnect();
    this.connections.clear();
    for (const relay of this.relays.values()) relay.stop();
    this.relays.clear();
    for (const relay of this.lanRelays.values()) relay.stop();
    this.lanRelays.clear();
    this.lanFailedUntil.clear();
    this.lanProbes.clear();
    this.activeLanDials.clear();
    this.deferredLanUpgrades.clear();
    this.activeStreams.clear();
    this.activeInteractiveSessions.clear();
    this.releaseBrowserLock?.();
    this.releaseBrowserLock = undefined;
  }
}

export const engine = new DesktopEngine();

export async function fetchDesktopProMembership(expectedUserId: string): Promise<ProMembership> {
  if (!hasDesktopSidecar()) {
    return accountMembership(expectedUserId);
  }
  const params = new URLSearchParams({ userId: expectedUserId });
  return desktopFetch<ProMembership>(`/desktop/membership?${params.toString()}`);
}

export async function fetchDesktopReferralSummary(
  expectedUserId: string,
  locale?: Locale,
): Promise<ReferralSummary> {
  if (!hasDesktopSidecar()) {
    return accountReferral(expectedUserId, locale);
  }
  const params = new URLSearchParams({ userId: expectedUserId });
  if (locale) params.set("locale", locale);
  return desktopFetch<ReferralSummary>(`/desktop/referral?${params.toString()}`);
}
