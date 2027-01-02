import { setHostHome } from "@/lib/format";
import { sessionPreferences } from "./session-preferences";
import { deleteSecret, readSecret, writeSecret } from "./secure";
import { createContext, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AppState } from "react-native";
import { randomUUID } from "expo-crypto";
import { useStore } from "zustand";
import {
  createClientStore,
  HostLink,
  HostStreams,
  TunnelSocket,
  type ClientSnapshot,
  type StreamPath,
  type ClientActions,
  sessionNeedsAttention,
  type ClientState,
  type ClientStore,
} from "@linkshell/client-core";
import { accessTokenSecretKey, onRelayPresenceWake, rememberComputerProfile, probeRelays, relayFor, reconnectRelays, retryComputerDiscovery, selectedComputer, startRelays, useComputers, type Computer } from "./computers";
import { ComputerConnectionPool, type AcquiredConnection, type PooledConnectionEntry } from "./connection-pool";
import { clearAttachmentImageCaches } from "./image-cache";
import { deviceIdentity } from "./identity";
import { HybridLanGatewaySocket } from "./lan-socket";
import { DEFAULT_HOST_URL } from "./settings";
import { localText } from "./locale-text";
import * as socketTransport from "./socket";
import { createSessionSubscriptions } from "./session-subscriptions";
import { syncComputerName } from "./computer-names";
import { setAppBackgrounded, useAccount } from "./account";
import { outboxStorage } from "./outbox-db";
import { mobileChannelCodec } from "./channel-codec";
import { homeListLiveSignature } from "./session-list-signature";
import { resolveRetainedConnections, resolveRetainedPendingKeys } from "./retained-computers";
import { snapshotStorage } from "./snapshot-db";

export const FOREGROUND_PROBE_MS = 1500;
const SILENT_SETTLE_MS = 2200;

type Client = ClientState & ClientActions;

export interface Connection {
  /** The computer's key. */
  key: string;
  computer: Computer;
  /** Always holds the newest Computer metadata for this key (e.g. updated lanUrl/lanE2ee) without recreating the store. */
  latestComputerRef: { current: Computer };
  /** What to show for where this connection goes. */
  url: string;
  link: HostLink;
  store: ClientStore;
  /** Streams to the computer's ports (previews, the screen), peer to peer when that can be. */
  streams: HostStreams;
  subscribeSession: (id: string) => () => void;
}

interface ConnectionContextValue {
  connection: Connection;
  pool: ComputerConnectionPool<Connection, Computer>;
  recovering: boolean;
  /** Brief silent grace window on launch/resume so fast reconnects never flash banners or spinners. */
  settling: boolean;
  /** Points the app at a LAN host directly and reconnects. */
  setUrl(url: string): void;
}

const ConnectionContext = createContext<ConnectionContextValue | null>(null);

/** No computer added yet (a new install): nothing to connect to until one is. */
const NO_COMPUTER_KEY = "none";

/** True when a computer can accept a live RPC connection right now without burning a futile relay tunnel. */
export function isComputerConnectable(computer: Computer, signedIn: boolean): boolean {
  if (computer.key === NO_COMPUTER_KEY) return false;
  if (computer.kind === "direct") return Boolean(computer.url);
  if (computer.machine.via === "account" && !signedIn) return false;
  return Boolean(computer.machine.online || computer.lanUrl);
}

function temporaryDisconnect(message: string): boolean {
  // Identity, pairing, account and other explicit refusals must remain visible immediately.
  return /^(?:连接已断开|电脑不在线|电脑没有响应|连接电脑超时，请检查网络连接|连接网关超时|网络连接意外中断|网络请求失败，请检查网络连接|连接繁忙，正在重连|与网关的连接断开了|连不上网关|网关没有响应|没有连上网关|网关没有及时响应（[^）]*）|请求超时（[^）]*）|(?:连接已断开|正在重新连接)\s*\([^)]*\)|connection (?:closed|lost)|not connected to the gateway|no answer from the (?:gateway|computer)|(?:.* )?timed out)$/i.test(message);
}

// A getter, so the placeholder keeps one identity and still reads in the current language.
const PENDING_COMPUTER: Computer = {
  key: NO_COMPUTER_KEY,
  kind: "direct",
  url: "",
  get name() {
    return localText({ zh: "电脑", en: "Computer", ja: "コンピュータ" });
  },
};

function fallbackComputer(): Computer {
  if (!__DEV__) return PENDING_COMPUTER;
  return { key: `direct:${DEFAULT_HOST_URL}`, kind: "direct", url: DEFAULT_HOST_URL, name: "本机开发" };
}

/** The token an access-password unlock returned, per computer: reconnects don't ask again. */
export function accessToken(computer: Computer) {
  const key = accessTokenSecretKey(computer.key);
  return {
    load: () => readSecret<string>(key),
    save: (token: string | undefined) => {
      if (token) writeSecret(key, token);
      else void deleteSecret(key);
    },
  };
}

/**
 * Identity key for a Connection instance. Intentionally excludes volatile LAN hints
 * (`lanUrl`, `lanE2ee`, mDNS discovery) so Wi-Fi/mDNS flapping never tears down
 * `ClientStore`, `HostLink`, `HostStreams`, or active screens/chats.
 */
export function connectionSignature(computer: Computer): string {
  return computer.key;
}

function readLatestComputer(ref: { current: Computer }): Computer {
  const current = ref.current;
  if (current.kind === "relay") {
    const state = useComputers.getState?.() as
      | { saved?: { lanUrls?: Record<string, { url: string; e2ee?: boolean } | string> } }
      | undefined;
    if (state?.saved) {
      const entry = state.saved.lanUrls?.[current.key] ?? state.saved.lanUrls?.[current.machine.id];
      const lanUrl = typeof entry === "string" ? entry : entry?.url;
      const lanE2ee = typeof entry === "string" ? undefined : entry?.e2ee;
      if (lanUrl !== current.lanUrl || Boolean(lanE2ee) !== Boolean(current.lanE2ee)) {
        return {
          ...current,
          lanUrl,
          lanE2ee: lanE2ee ? true : undefined,
        };
      }
    }
  }
  return current;
}

function createConnection(computer: Computer, options?: { syncHostHome?: boolean }): Connection {
  const latestComputerRef = { current: computer };
  const openRawSocket = (targetUrl: string) => socketTransport.createSocket(targetUrl);
  const link =
    computer.kind === "direct"
      ? new HostLink({
          url: computer.url,
          createSocket: (targetUrl) => {
            const latest = readLatestComputer(latestComputerRef);
            if (latest.kind === "direct" && latest.machine && latest.fallbackGateway) {
              const machine = latest.machine;
              const fallbackGateway = latest.fallbackGateway;
              return new HybridLanGatewaySocket({
                openLan: () => new TunnelSocket(relayFor(targetUrl), deviceIdentity(), machine, { codec: mobileChannelCodec() }),
                openGateway: () => new TunnelSocket(relayFor(fallbackGateway), deviceIdentity(), machine, { codec: mobileChannelCodec() }),
              });
            }
            if (latest.kind === "direct" && latest.machine) {
              return new TunnelSocket(relayFor(targetUrl), deviceIdentity(), latest.machine, { codec: mobileChannelCodec() });
            }
            return openRawSocket(targetUrl);
          },
          lazyImages: true,
          accessToken: accessToken(computer),
        })
      : // Through a gateway, or RFC 8305 Happy Eyeballs LAN + Gateway race when a LAN fast-path is configured.
        new HostLink({
          url: `${computer.gateway}#${computer.machine.id}`,
          createSocket: () => {
            const latest = readLatestComputer(latestComputerRef);
            const active = latest.kind === "relay" ? latest : computer;
            const openGateway = () => new TunnelSocket(relayFor(active.gateway), deviceIdentity(), active.machine, { codec: mobileChannelCodec() });
            if (!active.lanUrl) return openGateway();
            const lanUrl = active.lanUrl;
            const lanE2ee = Boolean(active.lanE2ee);
            // The LAN URL is the computer's `--lan` gateway (`/v2/connect`), so it goes through a
            // tunnel like the public one. Its relay lives while the URL is saved; replacing or
            // clearing the URL drops it (`dropRelayIfUnused` in `setLanUrl`).
            return new HybridLanGatewaySocket({
              openLan: () =>
                lanE2ee
                  ? new TunnelSocket(relayFor(lanUrl), deviceIdentity(), active.machine, { codec: mobileChannelCodec() })
                  : openRawSocket(lanUrl),
              openGateway,
            });
          },
          lazyImages: true,
          accessToken: accessToken(computer),
        });
  const url = computer.kind === "direct" ? computer.url : computer.lanUrl ?? computer.gateway;
  // Pictures in history come as references and load when shown (`useImage`).
  const store = createClientStore(link, {
    newId: randomUUID,
    lazyImages: true,
    streamCoalesceMs: 50,
    imageCacheChars: 0,
    sessionPreferences,
    ...(computer.key !== NO_COMPUTER_KEY
      ? { outboxStorage, outboxKey: computer.key, snapshotStorage, snapshotKey: computer.key }
      : {}),
  });
  // Paths render as ~/… with the selected computer's home, set before anything renders them.
  if (options?.syncHostHome !== false) {
    setHostHome(store.getState().machine?.home);
  }
  // Port previews and screen signalling ride the encrypted LAN/Gateway tunnel; screen media uses native UDP + TURN.
  const streams = new HostStreams(link, { iceServers: () => undefined });
  const subscribeSession = createSessionSubscriptions((id) => store.getState().openSession(id), (id) => store.getState().closeSession(id));
  return { key: computer.key, computer, latestComputerRef, url, link, store, streams, subscribeSession };
}

// Spread background handshakes over separate frames. Selecting a queued
// computer starts it immediately, and releasing a pending entry cancels it.
const pendingStarts = new Set<() => void>();
function startNextComputer() {
  const next = pendingStarts.values().next().value;
  if (!next) return;
  pendingStarts.delete(next);
  next();
  if (pendingStarts.size) requestAnimationFrame(startNextComputer);
}

function startPooledConnection(conn: Connection, background = false): PooledConnectionEntry<Connection> {
  const unwatchMachine = conn.store.subscribe((state, previous) => {
    if (state.machine === previous.machine) return;
    if (state.machine) {
      rememberComputerProfile(conn.latestComputerRef.current, state.machine);
      syncComputerName(conn.latestComputerRef.current, state.machine);
    }
  });
  const unwatchLocked = conn.link.onStatus((status) => {
    if (status === "locked") clearAttachmentImageCaches(conn.key);
  });
  const connect = () => conn.store.getState().connect();
  if (conn.key !== NO_COMPUTER_KEY) {
    if (background && typeof requestAnimationFrame === "function") {
      pendingStarts.add(connect);
      if (pendingStarts.size === 1) requestAnimationFrame(startNextComputer);
    } else connect();
  }
  return {
    connection: conn,
    activate: () => {
      if (pendingStarts.delete(connect)) connect();
    },
    close: () => {
      pendingStarts.delete(connect);
      unwatchMachine();
      unwatchLocked();
      conn.streams.stop();
      conn.store.getState().disconnect();
    },
  };
}

function createConnectionPool(): ComputerConnectionPool<Connection, Computer> {
  return new ComputerConnectionPool<Connection, Computer>(
    (_key, computer, seeded) => {
      if (seeded) {
        seeded.latestComputerRef.current = computer;
        return startPooledConnection(seeded);
      }
      return startPooledConnection(createConnection(computer, { syncHostHome: false }), true);
    },
    (conn, computer) => {
      conn.latestComputerRef.current = computer;
    },
  );
}

const EMPTY_LAN_HOSTS: never[] = [];

function isAwaitingAccountSelection(
  saved: { selected?: string } | undefined,
  discovery: Record<string, string> | undefined,
  signedIn: boolean,
): boolean {
  const key = saved?.selected;
  if (!key || !signedIn || !discovery || key.startsWith("direct:")) return false;
  const hash = key.indexOf("#");
  if (hash <= 0) return false;
  const gateway = key.slice(0, hash).trim().replace(/\/+$/, "").replace(/^http/, "ws");
  const status = discovery[gateway];
  return status === undefined || status === "loading";
}

export function ClientProvider({ children }: { children: ReactNode }) {
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const lanHosts = useComputers((state) => state.lanHosts) ?? EMPTY_LAN_HOSTS;
  const discovery = useComputers((state) => state.discovery);
  const signedIn = useSyncExternalStore(
    useAccount.subscribe,
    () => Boolean(useAccount.getState?.()?.session),
    () => false,
  );
  const selected = useMemo(() => {
    const resolved = selectedComputer({ saved, live, lanHosts, discovery }, { signedIn });
    if (resolved) return resolved;
    // Wait for account-only computer resolution instead of jumping to a fallback computer on cold start.
    if (isAwaitingAccountSelection(saved, discovery, signedIn)) return PENDING_COMPUTER;
    return fallbackComputer();
  }, [saved, live, lanHosts, discovery, signedIn]);
  const poolRef = useRef<ComputerConnectionPool<Connection, Computer> | null>(null);
  if (!poolRef.current) {
    poolRef.current = createConnectionPool();
  }
  const pool = poolRef.current;
  const [connection, setConnection] = useState(() => {
    const initial = createConnection(selected);
    pool.seed(initial.key, initial);
    return initial;
  });
  const [recovering, setRecovering] = useState(true);
  const [settleWindow, setSettleWindow] = useState<{ quiet: boolean }>(() => ({ quiet: true }));
  const initialRecovery = useRef(true);

  if (selected.key === connection.key) {
    connection.latestComputerRef.current = selected;
  }

  useEffect(() => {
    startRelays();
  }, []);

  // Replace the old store before a newly selected computer can paint or accept input,
  // promoting an already-warm pooled connection in 0ms when available.
  useLayoutEffect(() => {
    if (connectionSignature(selected) !== connectionSignature(connection.computer)) {
      const pooled = pool.get(selected.key);
      if (pooled) {
        pooled.latestComputerRef.current = selected;
        setHostHome(pooled.store.getState().machine?.home);
        setConnection(pooled);
      } else {
        const created = createConnection(selected);
        pool.seed(created.key, created);
        setConnection(created);
      }
    } else {
      connection.latestComputerRef.current = selected;
    }
  }, [selected, connection, pool]);

  useEffect(() => {
    const { store, link } = connection;
    const hasComputer = connection.key !== NO_COMPUTER_KEY;
    setHostHome(store.getState().machine?.home);
    const held = pool.retainExisting(
      connection.key,
      () => startPooledConnection(connection),
      connection.latestComputerRef.current,
      { metadataOnly: !hasComputer },
    );
    const unwatchMachine = store.subscribe((state, previous) => {
      if (state.machine === previous.machine) return;
      setHostHome(state.machine?.home);
      // The computer just said whether it can go direct, and how.
      connection.streams.connect();
    });
    if (hasComputer && store.getState().machine) {
      connection.streams.connect();
    }
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const setQuiet = (quiet: boolean) => {
      setSettleWindow((prev) => (prev.quiet === quiet ? prev : { quiet }));
    };
    const clearRecovering = () => {
      clearTimeout(recoveryTimer);
      clearTimeout(settleTimer);
      setRecovering(false);
      setQuiet(false);
    };
    const recoveringNow = () => {
      clearTimeout(recoveryTimer);
      clearTimeout(settleTimer);
      setRecovering(true);
      setQuiet(true);
      // Reconnection is expected after suspension. Keep the UI completely calm for the first
      // ~2.2s while cached state is readable, then surface a gentle connecting state up to 12s.
      settleTimer = setTimeout(() => setQuiet(false), SILENT_SETTLE_MS);
      recoveryTimer = setTimeout(() => setRecovering(false), 12_000);
    };
    // Never burn the cold-start recovery grace period while waiting for the first real computer.
    if (hasComputer && initialRecovery.current) {
      initialRecovery.current = false;
      recoveringNow();
    } else {
      clearRecovering();
    }
    const unwatchAccount = useAccount.subscribe((state, previous) => {
      if (state.session?.userId === previous.session?.userId) return;
      clearRecovering();
    });
    // Keep the socket alive in the background while active sessions are running or waiting,
    // and reconnect immediately when returning to the foreground.
    const hasActiveWork = () => {
      const st = store.getState();
      return Object.values(st.sessions).some(
        (s) =>
          !s.archived &&
          (s.state === "running" ||
            s.state === "waiting" ||
            s.pendingPermissions > 0 ||
            Boolean(s.asyncQuestions?.length)),
      );
    };
    const roamBackgroundConnections = (switchedInterface: boolean) => {
      for (const other of pool.values()) {
        if (other.key === connection.key || other.key === NO_COMPUTER_KEY) continue;
        if (other.link.status === "locked") continue;
        if (other.link.status === "online" && !switchedInterface) {
          void Promise.resolve(other.link.probe(FOREGROUND_PROBE_MS, { reconnect: false })).then((alive) => {
            if (alive === false) {
              other.link.reconnectNow(true);
            } else {
              void (other.store.getState() as { refresh?: () => Promise<void> | void }).refresh?.();
            }
          });
        } else {
          other.link.reconnectNow(true);
        }
      }
    };
    let latestTimer: ReturnType<typeof setTimeout> | undefined;
    let bgWatchdog: ReturnType<typeof setInterval> | undefined;
    const recoverOffline = () => {
      if (AppState.currentState !== "active" && !hasActiveWork()) return;
      const st = store.getState().status;
      if (st !== "online" && st !== "locked" && st !== "stopped") {
        reconnectRelays();
        link.reconnectNow();
      }
    };
    const updateWatchdog = (status: typeof link.status) => {
      if (!hasComputer || status === "online" || status === "locked" || status === "stopped") {
        clearInterval(bgWatchdog);
        bgWatchdog = undefined;
      } else {
        bgWatchdog ??= setInterval(recoverOffline, 12_000);
      }
    };
    updateWatchdog(link.status);
    const unwatchStatus = link.onStatus((status, error) => {
      updateWatchdog(status);
      if (status === "online" || status === "locked" || status === "stopped" || (status === "reconnecting" && error && !temporaryDisconnect(error))) {
        clearRecovering();
      }
    });
    const normalizeWakeGateway = (raw: string) => raw.trim().replace(/\/+$/, "").replace(/^http/, "ws");
    const wakeIfMatched = (candidate: Connection, gateway: string, machineId?: string) => {
      if (candidate.key === NO_COMPUTER_KEY) return;
      const st = candidate.link.status;
      if (st === "online" || st === "locked" || st === "stopped") return;
      const comp = candidate.latestComputerRef.current;
      const matchesGateway =
        comp.kind === "relay"
          ? normalizeWakeGateway(comp.gateway) === gateway
          : Boolean(comp.fallbackGateway && normalizeWakeGateway(comp.fallbackGateway) === gateway) ||
            Boolean(comp.machine && normalizeWakeGateway(comp.url) === gateway);
      if (!matchesGateway) return;
      if (machineId) {
        const compMachineId = comp.kind === "relay" ? comp.machine.id : comp.machine?.id;
        if (compMachineId && compMachineId !== machineId) return;
      }
      candidate.link.reconnectNow();
    };
    const unwatchPresenceWake = onRelayPresenceWake(({ gateway, machineId }) => {
      wakeIfMatched(connection, gateway, machineId);
      for (const other of pool.values()) {
        if (other.key !== connection.key) wakeIfMatched(other, gateway, machineId);
      }
    });
    let lastAppState: string = AppState.currentState;
    let leftForeground = AppState.currentState === "background";
    setAppBackgrounded(AppState.currentState !== "active");
    const subscription = AppState.addEventListener("change", (state) => {
      const previousAppState = lastAppState;
      lastAppState = state;
      if (state === "background") leftForeground = true;
      setAppBackgrounded(state !== "active");
      if (state !== "active") {
        if (hasComputer) store.getState().flushSnapshot?.();
        for (const other of pool.values()) {
          if (other.key !== connection.key && other.key !== NO_COMPUTER_KEY) {
            other.store.getState().flushSnapshot?.();
          }
        }
      }
      if (state === "active") {
        // Transient inactive overlays (Notification Center, Control Center, Face ID, App Switcher peek)
        // never suspend sockets; skip the aggressive 1.5s probe while online so active streams aren't churned.
        const wasTransientInactive = previousAppState === "inactive" && !leftForeground;
        leftForeground = false;
        if (wasTransientInactive && hasComputer && link.status === "online") return;
        // Back from the background, sessions show their latest turns at once; earlier ones load
        // on scroll. Only for this return: a reconnect later (a network blip while reading)
        // catches up in place.
        clearTimeout(latestTimer);
        latestTimer = setTimeout(() => link.resumeLatest(false), 45_000);
        if (!hasComputer) {
          clearRecovering();
          reconnectRelays();
          probeRelays(FOREGROUND_PROBE_MS);
        } else if (link.status === "online") {
          recoveringNow();
          // While suspended the sockets may have died without a word: probe both gateway and host
          // with a tight 1.5s deadline, then force-redial relays before the tunnel if dead.
          probeRelays(FOREGROUND_PROBE_MS);
          void Promise.resolve(link.probe(FOREGROUND_PROBE_MS, { reconnect: false })).then((alive) => {
            if (alive === false) {
              reconnectRelays({ force: true });
              link.reconnectNow(true);
            } else {
              clearTimeout(latestTimer);
              link.resumeLatest(false);
              clearRecovering();
              // Reconcile any session summary updates (such as answered desktop questions) missed while suspended.
              void (store.getState() as { refresh?: () => Promise<void> | void }).refresh?.();
            }
          });
          connection.streams.connect();
        } else if (link.status === "locked") {
          clearRecovering();
          probeRelays(FOREGROUND_PROBE_MS);
        } else {
          recoveringNow();
          reconnectRelays({ force: true });
          link.reconnectNow(true);
          connection.streams.connect();
        }
        roamBackgroundConnections(false);
      } else if (state === "background") {
        clearTimeout(recoveryTimer);
        clearTimeout(settleTimer);
        setRecovering(true);
        setQuiet(true);
        if (hasComputer) link.resumeLatest();
      }
      if (state === "background" && hasComputer && hasActiveWork() && store.getState().status !== "online") {
        reconnectRelays();
        link.reconnectNow();
      }
    });
    let lastNetworkInterface: string | undefined;
    const subscribeNetwork = Object.prototype.hasOwnProperty.call(socketTransport, "subscribeNetworkPathChange")
      ? socketTransport.subscribeNetworkPathChange
      : undefined;
    const restartLan = Object.prototype.hasOwnProperty.call(socketTransport, "restartLanDiscovery")
      ? socketTransport.restartLanDiscovery
      : undefined;
    const unwatchNetwork =
      typeof subscribeNetwork === "function"
        ? subscribeNetwork((event) => {
            const prevInterface = lastNetworkInterface;
            lastNetworkInterface = event.interface;
            if (event.status === "unsatisfied") return;
            // Wi-Fi <-> 5G / interface transition: wake relays, restart mDNS discovery, and roam immediately.
            const switchedInterface = prevInterface !== undefined && prevInterface !== event.interface;
            reconnectRelays(switchedInterface ? { force: true } : undefined);
            if (typeof restartLan === "function") restartLan();
            if (!hasComputer) return;
            if (link.status === "online" && !switchedInterface) {
              probeRelays(FOREGROUND_PROBE_MS);
              void Promise.resolve(link.probe(FOREGROUND_PROBE_MS, { reconnect: false })).then((alive) => {
                if (alive === false) {
                  reconnectRelays({ force: true });
                  link.reconnectNow(true);
                } else {
                  clearRecovering();
                }
              });
            } else if (link.status !== "locked") {
              recoveringNow();
              link.reconnectNow(true);
            }
            connection.streams.connect();
            roamBackgroundConnections(switchedInterface);
          })
        : () => {};
    return () => {
      clearTimeout(latestTimer);
      clearTimeout(recoveryTimer);
      clearTimeout(settleTimer);
      clearInterval(bgWatchdog);
      unwatchMachine();
      unwatchStatus();
      unwatchPresenceWake();
      unwatchAccount();
      unwatchNetwork();
      subscription.remove();
      held.release();
    };
  }, [connection, pool]);

  const settling = recovering && settleWindow.quiet;
  const value = useMemo<ConnectionContextValue>(
    () => ({
      connection,
      pool,
      recovering,
      settling,
      setUrl(url) {
        const computers = useComputers.getState();
        computers.select(computers.addDirect(url, localText({ zh: "局域网电脑", en: "LAN Computer", ja: "LAN コンピュータ" })));
      },
    }),
    [connection, pool, recovering, settling],
  );

  return <ConnectionContext value={value}>{children}</ConnectionContext>;
}

function useConnectionContext(): ConnectionContextValue {
  const value = use(ConnectionContext);
  if (!value) throw new Error("ClientProvider is missing");
  return value;
}

/** Returns the active connection if inside `ClientProvider`, or undefined in isolated previews/tests. */
export function useOptionalConnection(): Connection | undefined {
  return use(ConnectionContext)?.connection;
}

/** False until the first computer is added (pairing or a member account). */
export function useHasComputer(): boolean {
  return useConnectionContext().connection.key !== NO_COMPUTER_KEY;
}

export function useConnectionRecovering(): boolean {
  return useConnectionContext().recovering;
}

export function useConnectionSettling(): boolean {
  return useConnectionContext().settling;
}

/** Presentation only: permissions and actions continue to use the actual link status. */
export function useConnectionStatus(): ClientState["status"] {
  const status = useClient((state) => state.status);
  const detail = useClient((state) => state.statusDetail);
  const recovering = useConnectionRecovering();
  const hasComputer = useHasComputer();
  return hasComputer && recovering && (status === "idle" || (status === "reconnecting" && (!detail || temporaryDisconnect(detail)))) ? "connecting" : status;
}

export function useConnection() {
  const { connection, setUrl } = useConnectionContext();
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const lanHosts = useComputers((state) => state.lanHosts) ?? EMPTY_LAN_HOSTS;
  const discovery = useComputers((state) => state.discovery);
  const signedIn = useSyncExternalStore(
    useAccount.subscribe,
    () => Boolean(useAccount.getState?.()?.session),
    () => false,
  );
  const selected = useMemo(
    () => selectedComputer({ saved, live, lanHosts, discovery }, { signedIn }),
    [saved, live, lanHosts, discovery, signedIn],
  );
  const computer = selected?.key === connection.key ? selected : connection.latestComputerRef.current;
  const url = computer.kind === "direct" ? computer.url : computer.lanUrl ?? computer.gateway;
  return { url, computer, store: connection.store, link: connection.link, streams: connection.streams, setUrl };
}

/** The path streams opened now would take: peer to peer, or through the gateway. */
export function useStreamPath(): StreamPath {
  const { streams } = useConnectionContext().connection;
  return useSyncExternalStore(
    (notify) => streams.onPath(notify),
    () => streams.path,
  );
}

/** Selects from the client store; the selector must return stable values. */
export function useClient<T>(selector: (state: Client) => T): T {
  return useStore(useConnectionContext().connection.store, selector);
}

function extractActions(store: ClientStore): ClientActions {
  const state = store.getState() as unknown as Record<string, unknown>;
  const actions: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) if (typeof value === "function") actions[key] = value;
  return actions as unknown as ClientActions;
}

/**
 * Store actions, as one object that stays the same for the lifetime of a
 * connection (the state object itself is replaced on every update).
 */
export function useActions(): ClientActions {
  const { store } = useConnectionContext().connection;
  return useMemo(() => extractActions(store), [store]);
}

/**
 * Returns the live pooled connection for `computerKey`, falling back to the active connection
 * when `computerKey` is omitted or not currently retained in the pool.
 */
export function useConnectionFor(computerKey?: string): Connection {
  const { connection, pool } = useConnectionContext();
  const subscribe = useCallback((notify: () => void) => pool.subscribe(notify), [pool]);
  const pooled = useSyncExternalStore(
    subscribe,
    () => (computerKey ? pool.get(computerKey) : undefined),
    () => undefined,
  );
  return pooled ?? connection;
}

/** Store actions scoped to `computerKey` (or the active computer when omitted). */
export function useActionsFor(computerKey?: string): ClientActions {
  const { store } = useConnectionFor(computerKey);
  return useMemo(() => extractActions(store), [store]);
}

/** Selects from `computerKey`'s client store (or the active computer when omitted). */
export function useClientFor<T>(computerKey: string | undefined, selector: (state: Client) => T): T {
  const { store } = useConnectionFor(computerKey);
  return useStore(store, selector);
}

export interface PooledComputerStatus {
  status: ClientState["status"];
  machine?: ClientState["machine"];
}

const EMPTY_POOLED_STATUSES: Record<string, PooledComputerStatus> = {};

/**
 * Live connection status & machine profile for every computer currently in the connection pool,
 * so ComputerList and NewSessionScreen accurately display online/locked/connecting status and
 * hardware artwork for background-retained computers as well as the active one.
 */
export function usePooledComputerStatuses(): Record<string, PooledComputerStatus> {
  const { connection, pool } = useConnectionContext();
  const [statuses, setStatuses] = useState<Record<string, PooledComputerStatus>>(EMPTY_POOLED_STATUSES);

  useEffect(() => {
    const storeUnsubs = new Map<string, { conn: Connection; unsub: () => void }>();

    const readAll = () => {
      const next: Record<string, PooledComputerStatus> = {};
      const entries = new Map<string, Connection>();
      if (connection.key !== NO_COMPUTER_KEY) entries.set(connection.key, connection);
      for (const conn of pool.values()) {
        if (conn.key !== NO_COMPUTER_KEY) entries.set(conn.key, conn);
      }
      for (const [key, conn] of entries) {
        const st = conn.store.getState();
        next[key] = { status: st.status, machine: st.machine };
      }
      setStatuses((prev) => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(next);
        if (
          prevKeys.length === nextKeys.length &&
          nextKeys.every((k) => prev[k]?.status === next[k]?.status && prev[k]?.machine === next[k]?.machine)
        ) {
          return prev;
        }
        return next;
      });
    };

    const syncSubs = () => {
      const entries = new Map<string, Connection>();
      if (connection.key !== NO_COMPUTER_KEY) entries.set(connection.key, connection);
      for (const conn of pool.values()) {
        if (conn.key !== NO_COMPUTER_KEY) entries.set(conn.key, conn);
      }
      for (const [key, existing] of storeUnsubs.entries()) {
        if (entries.get(key) !== existing.conn) {
          existing.unsub();
          storeUnsubs.delete(key);
        }
      }
      for (const [key, conn] of entries) {
        if (storeUnsubs.has(key)) continue;
        const unsub = conn.store.subscribe((next, prev) => {
          if (next.status !== prev.status || next.machine !== prev.machine) {
            readAll();
          }
        });
        storeUnsubs.set(key, { conn, unsub });
      }
      readAll();
    };

    syncSubs();
    const unsubPool = pool.subscribe(syncSubs);
    return () => {
      unsubPool();
      for (const entry of storeUnsubs.values()) entry.unsub();
      storeUnsubs.clear();
    };
  }, [connection, pool]);

  return statuses;
}

const sessionsByApp = new WeakMap<ClientState["sessions"], Map<string, ClientState["sessions"][string]>>();
export function sessionByAppId(sessions: ClientState["sessions"], id?: string) {
  if (!id) return undefined;
  let index = sessionsByApp.get(sessions);
  if (!index) {
    index = new Map();
    for (const session of Object.values(sessions)) {
      if (session.appId && !index.has(session.appId)) index.set(session.appId, session);
    }
    sessionsByApp.set(sessions, index);
  }
  return index.get(id);
}

const waitingCounts = new WeakMap<ClientState["sessions"], number>();
export function waitingCount(sessions: ClientState["sessions"]): number {
  let count = waitingCounts.get(sessions);
  if (count !== undefined) return count;
  count = 0;
  for (const session of Object.values(sessions)) {
    if (!session.archived && sessionNeedsAttention(session)) count++;
  }
  waitingCounts.set(sessions, count);
  return count;
}

type RetainedInterest = "home" | "metadata" | "badge" | "keepAlive";

function subscribeRetained(connection: Connection, interest: RetainedInterest, bump: () => void) {
  if (interest === "keepAlive") return () => {};
  const signature = (state: ClientState) => homeListLiveSignature(state.sessions, state.views, state.promptProgress);
  let live = interest === "home" ? signature(connection.store.getState()) : "";
  return connection.store.subscribe((next, prev) => {
    if (interest === "badge") {
      const badge = (state: ClientState) => state.status === "online" ? waitingCount(state.sessions) : 0;
      if ((next.sessions !== prev.sessions || next.status !== prev.status) && badge(next) !== badge(prev)) bump();
      return;
    }
    const before = live;
    if (interest === "home" &&
        (next.views !== prev.views || next.sessions !== prev.sessions || next.promptProgress !== prev.promptProgress)) {
      live = signature(next);
    }
    if (live !== before || next.status !== prev.status || next.statusDetail !== prev.statusDetail ||
        next.sessionsLoaded !== prev.sessionsLoaded || next.sessions !== prev.sessions ||
        next.sessionsError !== prev.sessionsError || next.projects !== prev.projects || next.machine !== prev.machine ||
        next.sessionsNextBefore !== prev.sessionsNextBefore) bump();
  });
}

interface RetainedEntry {
  connection: Connection;
  release: () => void;
  unsub: () => void;
}

function releaseAllRetained(map: Map<string, RetainedEntry>): void {
  for (const entry of map.values()) {
    entry.unsub();
    entry.release();
  }
  map.clear();
}

export interface RetainedComputersState {
  /** True while this surface is enabled and the app is not backgrounded. */
  active: boolean;
  /** Live pooled connections keyed by `computer.key` (includes active connection when present). */
  connections: Record<string, Connection>;
  /** Connectable computer keys whose pooled connection is being acquired on this commit. */
  pendingKeys: ReadonlySet<string>;
  /** Cached offline snapshots from MMKV for unreachable computers so their sessions remain readable. */
  offlineSnapshots: Record<string, ClientSnapshot | undefined>;
  /** Monotonically bumps when any retained computer's sessions/projects/status/machine metadata updates. */
  version: number;
}

const EMPTY_RETAINED_CONNECTIONS: Record<string, Connection> = {};
const EMPTY_OFFLINE_SNAPSHOTS: Record<string, ClientSnapshot | undefined> = {};

/**
 * Retains lightweight metadata-only connections for all reachable computers when an "All Computers"
 * surface is active (Home, Projects, Archived, or the Sessions tab badge).
 *
 * - Shares one `ComputerConnectionPool` with `ClientProvider`, so tapping any session promotes its
 *   already-online connection in 0ms without reconnecting.
 * - Releases non-selected metadata-only connections while the app is backgrounded to conserve battery.
 * - Supplies cached MMKV snapshots for offline computers (never for locked or signed-out accounts).
 */
export function useRetainedComputers(
  computers: readonly Computer[],
  enabled: boolean,
  interest: RetainedInterest = "home",
): RetainedComputersState {
  const { connection: activeConnection, pool } = useConnectionContext();
  const signedIn = useSyncExternalStore(
    useAccount.subscribe,
    () => Boolean(useAccount.getState?.()?.session),
    () => false,
  );
  const accountId = useSyncExternalStore(
    useAccount.subscribe,
    () => useAccount.getState?.()?.session?.userId,
    () => undefined,
  );
  const [appForeground, setAppForeground] = useState(() => AppState.currentState !== "background");
  useEffect(() => {
    if (!enabled) return;
    setAppForeground(AppState.currentState !== "background");
    const sub = AppState.addEventListener("change", (next) => {
      setAppForeground(next !== "background");
    });
    return () => sub.remove();
  }, [enabled]);
  // Read live AppState synchronously when re-enabling after backgrounding while unfocused.
  const isForeground = enabled ? (AppState.currentState !== "background" && (appForeground || AppState.currentState === "active")) : appForeground;

  const retainedRef = useRef<Map<string, RetainedEntry>>(new Map());
  const mountedRef = useRef<boolean | null>(null);
  const [state, setState] = useState<{ connections: Record<string, Connection>; version: number }>(() => ({
    connections: EMPTY_RETAINED_CONNECTIONS,
    version: 0,
  }));

  useLayoutEffect(() => {
    mountedRef.current = true;
    const retained = retainedRef.current;
    return () => {
      mountedRef.current = false;
      releaseAllRetained(retained);
    };
  }, []);

  useLayoutEffect(() => {
    const retained = retainedRef.current;
    if (!enabled || !isForeground || computers.length === 0) {
      if (retained.size > 0) {
        releaseAllRetained(retained);
      }
      setState((prev) =>
        Object.keys(prev.connections).length === 0
          ? prev
          : { connections: EMPTY_RETAINED_CONNECTIONS, version: prev.version + 1 },
      );
      return;
    }

    const desired = new Map<string, Computer>();
    for (const computer of computers) {
      if (isComputerConnectable(computer, signedIn)) {
        desired.set(computer.key, computer);
      }
    }

    for (const [key, entry] of retained.entries()) {
      const nextComputer = desired.get(key);
      if (!nextComputer) {
        entry.unsub();
        entry.release();
        retained.delete(key);
      } else {
        entry.connection.latestComputerRef.current = nextComputer;
      }
    }

    const bump = () => {
      if (!mountedRef.current) return;
      setState((prev) => ({ connections: prev.connections, version: prev.version + 1 }));
    };

    for (const [key, computer] of desired.entries()) {
      if (retained.has(key)) continue;
      let acquired: AcquiredConnection<Connection>;
      try {
        acquired = pool.acquire(key, computer, { metadataOnly: true });
      } catch {
        continue;
      }
      const unsub = subscribeRetained(acquired.connection, interest, bump);
      retained.set(key, {
        connection: acquired.connection,
        release: acquired.release,
        unsub,
      });
    }

    const nextConnections: Record<string, Connection> = {};
    for (const [key, entry] of retained.entries()) {
      nextConnections[key] = entry.connection;
    }
    if (
      activeConnection.key !== NO_COMPUTER_KEY &&
      computers.some((c) => c.key === activeConnection.key) &&
      !nextConnections[activeConnection.key]
    ) {
      nextConnections[activeConnection.key] = activeConnection;
    }
    setState((prev) => ({ connections: nextConnections, version: prev.version + 1 }));
  }, [computers, enabled, isForeground, signedIn, pool, activeConnection, interest]);

  // Also subscribe to activeConnection if it is present in `computers` while not retained (e.g. currently offline selected host).
  useEffect(() => {
    if (!enabled || activeConnection.key === NO_COMPUTER_KEY) return;
    if (retainedRef.current.has(activeConnection.key)) return;
    if (!computers.some((c) => c.key === activeConnection.key)) return;
    if (!isForeground) return;
    return subscribeRetained(activeConnection, interest, () => {
      setState((prev) => ({ connections: prev.connections, version: prev.version + 1 }));
    });
  }, [enabled, activeConnection, computers, isForeground, signedIn, interest]);

  // Synchronously hydrate warm pooled connections & activeConnection during render so returning
  // from a session or from background never paints a 1-frame empty map (which flashes lock/offline banners).
  const resolvedConnections = useMemo(
    () =>
      resolveRetainedConnections({
        enabled,
        appForeground: isForeground,
        computers,
        stateConnections: state.connections,
        activeConnection,
        noComputerKey: NO_COMPUTER_KEY,
        getPooled: (key) => pool.get(key),
      }),
    [enabled, isForeground, computers, state.connections, activeConnection, pool],
  );

  const pendingKeys = useMemo(
    () =>
      resolveRetainedPendingKeys({
        enabled,
        appForeground: isForeground,
        computers,
        resolvedConnections,
        isConnectable: (computer) => isComputerConnectable(computer, signedIn),
      }),
    [enabled, isForeground, computers, resolvedConnections, signedIn],
  );

  // Read cached offline snapshots only for computers without a live pooled connection.
  const offlineKeySignature = enabled && interest !== "badge" && interest !== "keepAlive"
    ? computers
        .filter((c) => !resolvedConnections[c.key] && !(c.kind === "relay" && (c.machine.locked || (c.machine.via === "account" && !signedIn))))
        .map((c) => c.key)
        .join("\n")
    : "";

  const offlineSnapshots = useMemo<Record<string, ClientSnapshot | undefined>>(() => {
    if (!enabled || !offlineKeySignature) return EMPTY_OFFLINE_SNAPSHOTS;
    const result: Record<string, ClientSnapshot | undefined> = {};
    for (const key of offlineKeySignature.split("\n")) {
      if (!key) continue;
      const snap = snapshotStorage.loadHead(key);
      if (snap && !snap.machine?.locked) {
        result[key] = snap;
      }
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `accountId` invalidates cache on account switch.
  }, [enabled, offlineKeySignature, accountId]);

  return {
    active: enabled && isForeground,
    connections: resolvedConnections,
    pendingKeys,
    offlineSnapshots,
    version: state.version,
  };
}

/** Pull-to-refresh helper across all currently pooled computers + gateway discovery. */
export function useRefreshAllComputers(): () => Promise<void> {
  const { pool } = useConnectionContext();
  return useCallback(async () => {
    retryComputerDiscovery();
    const tasks: Promise<unknown>[] = [];
    for (const conn of pool.values()) {
      if (conn.key === NO_COMPUTER_KEY) continue;
      if (conn.link.status === "online") {
        tasks.push(Promise.resolve(conn.store.getState().refresh()).catch(() => undefined));
      } else if (conn.link.status !== "locked") {
        conn.link.reconnectNow(true);
      }
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }, [pool]);
}

/** The refcounted subscribe, for holders that aren't one screen (the watch follows several sessions). */
export function useSessionSubscriber(): (sessionId: string) => () => void {
  return useConnectionContext().connection.subscribeSession;
}

/** Detail routes also work when opened directly, without stealing the parent screen's subscription. */
export function useSessionSubscription(sessionId: string, enabled = true) {
  const { subscribeSession } = useConnectionContext().connection;
  useEffect(() => {
    if (enabled) return subscribeSession(sessionId);
  }, [subscribeSession, sessionId, enabled]);
}
