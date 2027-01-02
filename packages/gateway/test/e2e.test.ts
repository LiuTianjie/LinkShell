import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { HostLink, pairByLink, TunnelSocket } from "../../client-core/src/index.js";
import { startHost, type RunningHost } from "../../host/src/host.js";
import { connectHost, type HostClient } from "../../host/src/rpc/client.js";
import {
  codeSecret,
  createIdentity,
  decodePairingLink,
  pairingProof,
  publicIdentity,
  RELAY_PATH,
  RelayClient,
  type Identity,
  type MachineEntry,
  type RelaySocket,
} from "@linkshell/wire";
import { Gateway, type GatewayOptions } from "../src/relay.js";

// A real gateway, a real host and a scripted device, all in-process.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ACCOUNTS: Record<string, { userId: string; email: string }> = {
  "token-alice": { userId: "alice", email: "alice@example.com" },
  "token-bob": { userId: "bob", email: "bob@example.com" },
};

async function world(options: { machineToken?: string; heartbeatMs?: number; admit?: GatewayOptions["admit"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lsh-gw-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const routed: string[] = [];
  const gateway = new Gateway({
    port: 0,
    host: "127.0.0.1",
    databasePath: join(dir, "gateway.db"),
    verifyToken: async (token) => ACCOUNTS[token],
    log: () => {},
    onRouted: (frame) => routed.push(frame),
    heartbeatMs: options.heartbeatMs,
    admit: options.admit,
  });
  const port = await gateway.start();
  cleanups.push(() => gateway.stop());
  const url = `ws://127.0.0.1:${port}`;
  const home = join(dir, "host");
  const host: RunningHost = await startHost({
    home,
    version: "test",
    env: { PATH: process.env.PATH, HOME: dir, SHELL: "/bin/sh", ENV: "", PS1: "$ " },
    drivers: () => [],
    log: () => {},
    gateway: { url, name: "Test Mac", token: options.machineToken ? () => options.machineToken : undefined },
  });
  cleanups.push(() => host.stop());
  const local = await connectHost(host.paths.hostSocket);
  cleanups.push(() => local.close());
  await until(async () => (await local.call("gateway.status", {})).status === "online");
  return { gateway, url, host, local, routed };
}

function device(url: string, name: string, token?: string) {
  const identity = createIdentity();
  const relay = new RelayClient({
    url: url + RELAY_PATH,
    identity,
    role: "device",
    name,
    token: token ? () => token : undefined,
    createSocket: (target) => new WebSocket(target) as unknown as RelaySocket,
  });
  relay.start();
  cleanups.push(() => relay.stop());
  return { identity, relay };
}

function connect(relay: RelayClient, identity: Identity, machine: MachineEntry | ReturnType<typeof publicIdentity>) {
  const link = new HostLink({ url: "tunnel", createSocket: () => new TunnelSocket(relay, identity, machine), heartbeatMs: 0 });
  link.start();
  cleanups.push(() => link.stop());
  return link;
}

async function until(check: () => boolean | Promise<boolean>, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function pairByQr(local: HostClient, relay: RelayClient, identity: Identity) {
  const offer = await local.call("pairing.start", {});
  expect(offer.link.length).toBeLessThan(200);
  const link = decodePairingLink(offer.link)!;
  const machine = await pairByLink(relay, identity, link);
  expect(machine.signKey).toBe(link.signKey);
  return { machine, link, offer };
}

describe("gateway v2 end to end", () => {
  it("syncs a machine name across devices without replacing tunnels, and preserves it across a host restart", async () => {
    const { url, host, local } = await world({ machineToken: "token-alice" });
    const phone = device(url, "Phone", "token-alice");
    const tablet = device(url, "Tablet", "token-alice");
    await Promise.all([phone.relay.waitOnline(5000), tablet.relay.waitOnline(5000)]);
    const machine = (await phone.relay.request("machines.list", {})).machines[0]!;
    const phoneLink = connect(phone.relay, phone.identity, machine);
    const tabletLink = connect(tablet.relay, tablet.identity, machine);
    const before = await phoneLink.call("machine.info", {});
    expect(before.naming?.configured).toBe(false);
    expect(machine.namingConfigured).toBeUndefined();
    await tabletLink.call("machine.info", {});
    let remoteName: string | undefined;
    let connected = 0;
    tabletLink.on("machine.changed", (info) => { remoteName = info.hostname; });
    tabletLink.onOnline(() => { connected++; });
    let listsChanged = 0;
    tablet.relay.on("machines.changed", () => { listsChanged++; });

    const renamed = await phoneLink.call("machine.rename", { name: " Office Mac " });
    expect(renamed).toMatchObject({ machineId: before.machineId, hostname: "Office Mac", naming: { customName: "Office Mac", configured: true } });
    await until(() => remoteName === "Office Mac" && listsChanged > 0);
    expect((await tablet.relay.request("machines.list", {})).machines[0]).toMatchObject({ id: machine.id, name: "Office Mac", online: true, namingConfigured: true });
    expect((await tabletLink.call("sessions.list", {})).sessions).toEqual([]);
    expect(connected).toBe(0);
    await expect(phone.relay.request("machines.update", { name: "Cannot rename another peer" })).rejects.toMatchObject({ code: "forbidden" });

    await host.stop();
    const restarted = await startHost({ home: host.paths.home, version: "test", drivers: () => [], log: () => {}, gateway: { url, name: "Test Mac", token: () => "token-alice" } });
    cleanups.push(() => restarted.stop());
    const after = await connectHost(restarted.paths.hostSocket);
    cleanups.push(() => after.close());
    expect(await after.call("machine.info", {})).toMatchObject({ machineId: before.machineId, hostname: "Office Mac" });
    expect((await after.call("machine.rename", { name: "" })).hostname).toBe(before.naming!.defaultName);
    expect((await after.call("machine.info", {})).naming?.customName).toBeUndefined();
    expect((await after.call("machine.info", {})).naming?.configured).toBe(true);
    local.close();
  });

  it.each(["paired", "account"])("automatically reconnects a %s phone after a host upgrade with the same identity", async (mode) => {
    const token = mode === "account" ? "token-alice" : undefined;
    const { url, host, local } = await world({ machineToken: token });
    const phone = device(url, "Existing phone", token);
    await phone.relay.waitOnline(5000);
    const machine = mode === "paired"
      ? (await pairByQr(local, phone.relay, phone.identity)).machine
      : (await phone.relay.request("machines.list", {})).machines[0]!;
    const link = connect(phone.relay, phone.identity, machine);
    const before = await link.call("machine.info", {});
    expect((await link.call("sessions.list", {})).sessions).toEqual([]);
    await host.stop();
    // The phone has no heartbeat in this test: only the host's close frame
    // can move it out of the old encrypted channel without user interaction.
    await until(() => link.status !== "online", 1500);
    const next = await startHost({ home: host.paths.home, version: "upgraded", drivers: () => [], log: () => {}, gateway: { url, token: () => token } });
    cleanups.push(() => next.stop());
    await until(() => link.status === "online");
    expect(await link.call("machine.info", {})).toMatchObject({ machineId: before.machineId, hostVersion: "upgraded" });
    expect(phone.relay.status).toBe("online");
    expect((await phone.relay.request("machines.list", {})).machines).toMatchObject([{ id: machine.id, online: true, via: mode }]);
    expect((await link.call("fs.list", { path: host.paths.home })).path).toBe(host.paths.home);
  });

  it("pairs by QR and runs RPC and a terminal through the tunnel, sealed", async () => {
    const { url, local, routed } = await world();
    const phone = device(url, "iPhone");
    const paired: string[] = [];
    local.on("pairing.done", ({ device: d }) => paired.push(d.name));
    const { machine } = await pairByQr(local, phone.relay, phone.identity);
    await until(() => paired.includes("iPhone"));

    const link = connect(phone.relay, phone.identity, machine);
    const info = await link.call("machine.info", {});
    expect(info.hostname).toBeTruthy();

    let output = "";
    link.on("terminal.output", ({ data }) => (output += data));
    const { terminal } = await link.call("terminals.create", { cols: 80, rows: 24 });
    await link.call("terminals.attach", { terminalId: terminal.id });
    await link.call("terminals.input", { terminalId: terminal.id, data: "echo SECRET-$((40+2))\n" });
    // What was typed has no "42" in it, so this is the command's own output — wherever the
    // prompt landed (a shell slow to start draws it after the tty has echoed the typing).
    await until(() => output.includes("SECRET-42"));

    // Remote devices can't use the terminal shim's methods.
    await expect(link.call("desktop.launch", { agent: "codex", args: [] })).rejects.toThrow(/只能在电脑本机上使用/);

    // The gateway routed plenty, but nothing readable.
    expect(routed.length).toBeGreaterThan(5);
    const everything = routed.join("\n");
    for (const secret of ["machine.info", "terminals.create", "SECRET", info.hostname, "echo"]) expect(everything).not.toContain(secret);
    // (The first test also pays for the cold start: loading the host and its first shell.)
  }, 20_000);

  it("pairs by typed code, and refuses a wrong code", async () => {
    const { url, local } = await world();
    const phone = device(url, "Pixel");
    const offer = await local.call("pairing.start", {});
    const wrong = offer.code === "000000" ? "111111" : "000000";
    await expect(phone.relay.request("pair.claim", { code: wrong, proof: pairingProof(codeSecret(wrong), publicIdentity(phone.identity)) })).rejects.toThrow();
    // Right code, wrong proof: the machine refuses.
    await expect(phone.relay.request("pair.claim", { code: offer.code, proof: pairingProof(codeSecret("999999"), publicIdentity(phone.identity)) })).rejects.toThrow(/拒绝/);
    const fresh = await local.call("pairing.start", {});
    const { machine } = await phone.relay.request("pair.claim", { code: fresh.code, proof: pairingProof(codeSecret(fresh.code), publicIdentity(phone.identity)) });
    const link = connect(phone.relay, phone.identity, machine);
    expect((await link.call("machine.info", {})).hostname).toBeTruthy();
  });

  it("won't route for a device that never paired, and stops after revoking", async () => {
    const { url, local, host } = await world();
    const stranger = device(url, "Stranger");
    await stranger.relay.waitOnline(5000);
    const machineId = host.gateway!.identity.id;
    const errors: string[] = [];
    const socket = new TunnelSocket(stranger.relay, stranger.identity, publicIdentity(host.gateway!.identity));
    socket.onerror = (event) => errors.push(String((event as { code?: string }).code));
    await until(() => errors.length > 0);
    expect(errors[0]).toBe("not_allowed");

    const phone = device(url, "iPhone");
    const { machine } = await pairByQr(local, phone.relay, phone.identity);
    expect(machine.id).toBe(machineId);
    const link = connect(phone.relay, phone.identity, machine);
    await link.call("machine.info", {});
    const { devices } = await local.call("gateway.status", {});
    await local.call("devices.revoke", { deviceId: devices[0]!.id });
    const after = device(url, "iPhone again");
    const again = new TunnelSocket(after.relay, after.identity, machine);
    const reasons: string[] = [];
    again.onerror = (event) => reasons.push(String((event as { code?: string }).code));
    await until(() => reasons.length > 0);
    expect(reasons[0]).toBe("not_allowed");
  });

  it("lets devices on the machine's account in without pairing, and nobody else", async () => {
    const { url, host } = await world({ machineToken: "token-alice" });
    const mine = device(url, "Alice's phone", "token-alice");
    await mine.relay.waitOnline(5000);
    const { machines } = await mine.relay.request("machines.list", {});
    expect(machines).toMatchObject([{ id: host.gateway!.identity.id, via: "account", online: true, name: "Test Mac" }]);
    const link = connect(mine.relay, mine.identity, machines[0]!);
    expect((await link.call("machine.info", {})).hostname).toBeTruthy();

    const other = device(url, "Bob's phone", "token-bob");
    await other.relay.waitOnline(5000);
    expect((await other.relay.request("machines.list", {})).machines).toEqual([]);
  });

  it("shows a computer with an access password as locked, and opens it only with the password or a saved unlock", async () => {
    const { url, host, local } = await world({ machineToken: "token-alice" });
    const mine = device(url, "Alice's phone", "token-alice");
    await mine.relay.waitOnline(5000);
    const id = host.gateway!.identity.id;
    expect((await mine.relay.request("machines.list", {})).machines[0]).not.toHaveProperty("locked");

    await local.call("access.set", { password: "open-sesame" });
    await until(async () => (await mine.relay.request("machines.list", {})).machines.find((machine) => machine.id === id)?.locked === true);
    const [machine] = (await mine.relay.request("machines.list", {})).machines;

    let saved: string | undefined;
    const store = { load: () => saved, save: (token: string | undefined) => (saved = token) };
    const link = new HostLink({ url: "tunnel", createSocket: () => new TunnelSocket(mine.relay, mine.identity, machine!), heartbeatMs: 0, accessToken: store });
    link.start();
    cleanups.push(() => link.stop());
    await until(() => link.status === "locked");
    await expect(link.call("sessions.list", {})).rejects.toMatchObject({ data: { code: "locked" } });
    await expect(link.unlock("nope")).rejects.toMatchObject({ data: { code: "wrong_password" } });
    expect(link.status).toBe("locked");
    await link.unlock("open-sesame");
    expect(link.status).toBe("online");
    expect(saved).toBeTruthy();
    expect((await link.call("sessions.list", {})).sessions).toEqual([]);

    // A later connection from this phone uses the saved unlock: no password asked.
    const again = new HostLink({ url: "tunnel", createSocket: () => new TunnelSocket(mine.relay, mine.identity, machine!), heartbeatMs: 0, accessToken: store });
    again.start();
    cleanups.push(() => again.stop());
    await until(() => again.status === "online");
    expect((await again.call("sessions.list", {})).sessions).toEqual([]);

    await local.call("access.set", {});
    await until(async () => !(await mine.relay.request("machines.list", {})).machines.find((entry) => entry.id === id)?.locked);
  });

  it("takes a computer that is gone off the account when a device on it says so, and not one that is there", async () => {
    const { url, host } = await world({ machineToken: "token-alice" });
    const mine = device(url, "Alice's phone", "token-alice");
    await mine.relay.waitOnline(5000);
    const id = host.gateway!.identity.id;

    // Signed in and connected: forgetting it would only see it straight back, so it stays.
    await mine.relay.request("machines.forget", { machineId: id });
    expect((await mine.relay.request("machines.list", {})).machines).toMatchObject([{ id, via: "account", online: true }]);

    // Someone else's phone can't take it off Alice's account, whatever it asks.
    const other = device(url, "Bob's phone", "token-bob");
    await other.relay.waitOnline(5000);
    await host.stop();
    await until(async () => (await mine.relay.request("machines.list", {})).machines[0]?.online === false);
    await other.relay.request("machines.forget", { machineId: id });
    expect((await mine.relay.request("machines.list", {})).machines).toMatchObject([{ id, via: "account", online: false }]);

    // Gone (reinstalled, given away), and its owner's phone says so: the list no longer has it.
    await mine.relay.request("machines.forget", { machineId: id });
    expect((await mine.relay.request("machines.list", {})).machines).toEqual([]);
  });

  it("reconnects a phone's tunnel after its gateway connection is renewed, instead of sending into a closed channel", async () => {
    const { url, local } = await world();
    const phone = device(url, "iPhone");
    await phone.relay.waitOnline(5000);
    const { machine } = await pairByQr(local, phone.relay, phone.identity);
    const link = connect(phone.relay, phone.identity, machine);
    await link.call("machine.info", {});
    // A login, a network change: the gateway sees a new device session and the computer drops the old channel.
    phone.relay.reauthenticate();
    await until(() => phone.relay.status === "online");
    const info = await link.call("machine.info", {}, 4000);
    expect(info.machineId).toBeTruthy();
  });

  it("keeps healthy connections across heartbeats", async () => {
    const { url, local } = await world({ heartbeatMs: 60 });
    const phone = device(url, "iPhone");
    let drops = 0;
    phone.relay.onStatus((status) => status === "offline" && drops++);
    await phone.relay.waitOnline(5000);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(drops).toBe(0);
    expect((await local.call("gateway.status", {})).status).toBe("online");
  });

  it("keeps a phone on its account through a failed token, and takes it off when it signs out", async () => {
    const { url, host } = await world({ machineToken: "token-alice" });
    let token: string | undefined = "token-alice";
    const identity = createIdentity();
    const phone = new RelayClient({
      url: url + RELAY_PATH,
      identity,
      role: "device",
      name: "Alice's phone",
      token: () => token,
      createSocket: (target) => new WebSocket(target) as unknown as RelaySocket,
    });
    phone.start();
    cleanups.push(() => phone.stop());
    await phone.waitOnline(5000);
    const [machine] = (await phone.request("machines.list", {})).machines;
    expect(machine).toMatchObject({ id: host.gateway!.identity.id, via: "account" });
    const link = connect(phone, identity, machine!);
    expect((await link.call("machine.info", {})).hostname).toBeTruthy();

    // Installed apps send no token while a refresh fails: as before, they stay on the account.
    token = undefined;
    phone.reauthenticate();
    await phone.waitOnline(5000);
    expect(phone.account?.userId).toBe("alice");
    expect((await phone.request("machines.list", {})).machines).toHaveLength(1);

    // Signing out says so: the account's computers are out of reach at once, and stay so.
    await phone.request("account.leave", {});
    expect((await phone.request("machines.list", {})).machines).toEqual([]);
    await until(() => link.status !== "online");
    phone.reauthenticate();
    await phone.waitOnline(5000);
    expect(phone.account).toBeUndefined();
    expect((await phone.request("machines.list", {})).machines).toEqual([]);

    // Signing in again brings it back.
    token = "token-alice";
    phone.reauthenticate();
    await phone.waitOnline(5000);
    expect((await phone.request("machines.list", {})).machines).toHaveLength(1);
  });

  it("rejects a bad account token instead of connecting anonymously", async () => {
    const { url } = await world();
    const phone = device(url, "iPhone", "token-forged");
    await until(() => phone.relay.lastError?.code === "token_invalid");
  });

  it("revokes a computer's account on explicit logout without reviving it on a tokenless reconnect", async () => {
    const { url, gateway, host, local } = await world({ machineToken: "token-alice" });
    const identity = host.gateway!.identity;
    const phone = device(url, "Alice's phone", "token-alice");
    await phone.relay.waitOnline(5000);
    const [machine] = (await phone.relay.request("machines.list", {})).machines;
    const link = connect(phone.relay, phone.identity, machine!);
    await link.call("machine.info", {});

    await local.call("gateway.account.leave", {});
    expect(gateway.store.peer(identity.id)?.userId).toBeUndefined();
    expect((await phone.relay.request("machines.list", {})).machines).toEqual([]);
    await until(() => link.status !== "online");
    host.gateway!.stop();

    let token: string | undefined;
    const returning = new RelayClient({
      url: url + RELAY_PATH, identity, role: "machine", name: "Test Mac", token: () => token,
      createSocket: (target) => new WebSocket(target) as unknown as RelaySocket,
    });
    cleanups.push(() => returning.stop());
    returning.start();
    expect(await returning.waitOnline(5000)).toBe(true);
    expect(returning.account).toBeUndefined();
    expect((await phone.relay.request("machines.list", {})).machines).toEqual([]);

    // A new, valid login still restores normal same-account discovery without pairing.
    token = "token-alice";
    returning.reauthenticate();
    expect(await returning.waitOnline(5000)).toBe(true);
    expect((await phone.relay.request("machines.list", {})).machines).toMatchObject([{ id: identity.id, via: "account" }]);
  });

  it("admits computers only through the admission check (a subscription on the official gateway)", async () => {
    const subscribed = new Set(["alice"]);
    const admit: GatewayOptions["admit"] = async ({ role, userId }) =>
      role === "machine" && !(userId && subscribed.has(userId)) ? "需要 Pro 订阅" : undefined;
    // Subscribed: the computer comes online, and a device may connect without an account.
    const { url } = await world({ machineToken: "token-alice", admit });
    const phone = device(url, "iPhone");
    await phone.relay.waitOnline(5000);
    // Not subscribed: refused with the reason.
    const bob = createIdentity();
    const machine = new RelayClient({
      url: url + RELAY_PATH,
      identity: bob,
      role: "machine",
      name: "Bob's Mac",
      token: () => "token-bob",
      createSocket: (target) => new WebSocket(target) as unknown as RelaySocket,
    });
    machine.start();
    cleanups.push(() => machine.stop());
    await until(() => machine.lastError?.code === "not_admitted");
    expect(machine.lastError?.message).toBe("需要 Pro 订阅");
  });

  it("does not resurrect an account revoked while a tokenless handshake is awaiting admission", async () => {
    let hold = false;
    let resume!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const { url, gateway, host, local } = await world({
      machineToken: "token-alice",
      admit: async ({ role }) => {
        if (role === "machine" && hold) {
          hold = false;
          started();
          await new Promise<void>((resolve) => { resume = resolve; });
        }
        return undefined;
      },
    });
    const identity = host.gateway!.identity;
    hold = true;
    const returning = new RelayClient({
      url: url + RELAY_PATH, identity, role: "machine", name: "Test Mac",
      createSocket: (target) => new WebSocket(target) as unknown as RelaySocket,
    });
    cleanups.push(() => returning.stop());
    returning.start();
    await waiting;
    try {
      await local.call("gateway.account.leave", {});
      expect(gateway.store.peer(identity.id)?.userId).toBeUndefined();
    } finally {
      resume();
    }
    await until(() => returning.lastError?.code === "token_invalid");
    expect(gateway.store.peer(identity.id)?.userId).toBeUndefined();
  });

  it("drops only a slow receiver on backpressure without pausing the sender or starving healthy devices", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lsh-gw-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const limit = 256 * 1024;
    const gateway = new Gateway({
      port: 0,
      host: "127.0.0.1",
      databasePath: join(dir, "gateway.db"),
      verifyToken: async (token) => ACCOUNTS[token],
      log: () => {},
      maxBufferedBytes: limit,
    });
    const url = `ws://127.0.0.1:${await gateway.start()}`;
    cleanups.push(() => gateway.stop());
    const sender = new RelayClient({
      url: url + RELAY_PATH,
      identity: createIdentity(),
      role: "machine",
      name: "Mac",
      token: () => "token-alice",
      createSocket: (target) => new WebSocket(target) as unknown as RelaySocket,
    });
    const undeliverable: { to: string; reason: string }[] = [];
    sender.onUndeliverable((to, reason) => undeliverable.push({ to, reason }));
    sender.start();
    cleanups.push(() => sender.stop());

    let slowSocket: WebSocket | undefined;
    const slowIdentity = createIdentity();
    const slowReceiver = new RelayClient({
      url: url + RELAY_PATH,
      identity: slowIdentity,
      role: "device",
      name: "Slow iPhone",
      token: () => "token-alice",
      createSocket: (target) => (slowSocket = new WebSocket(target)) as unknown as RelaySocket,
    });
    let slowReceived = 0;
    slowReceiver.onFrame(() => slowReceived++);
    slowReceiver.start();
    cleanups.push(() => slowReceiver.stop());

    const healthyIdentity = createIdentity();
    const healthyReceiver = new RelayClient({
      url: url + RELAY_PATH,
      identity: healthyIdentity,
      role: "device",
      name: "Healthy iPad",
      token: () => "token-alice",
      createSocket: (target) => new WebSocket(target) as unknown as RelaySocket,
    });
    let healthyReceived = 0;
    healthyReceiver.onFrame(() => healthyReceived++);
    healthyReceiver.start();
    cleanups.push(() => healthyReceiver.stop());

    await Promise.all([sender.waitOnline(5000), slowReceiver.waitOnline(5000), healthyReceiver.waitOnline(5000)]);

    const slowClosed = new Promise<{ code: number; reason: string }>((resolve) => {
      slowSocket!.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    slowSocket!.pause();
    const payload = "x".repeat(64 * 1024);
    for (let i = 0; i < 256; i++) sender.send(slowIdentity.id, { k: "data", ch: "c", box: payload });
    // Even while the slow receiver is backed up, the shared machine sender keeps delivering to healthy devices.
    for (let i = 0; i < 10; i++) sender.send(healthyIdentity.id, { k: "data", ch: "c", box: `ok-${i}` });

    await until(() => healthyReceived === 10 && undeliverable.some((entry) => entry.to === slowIdentity.id));
    expect(slowReceived).toBe(0);
    expect(undeliverable.some((entry) => entry.to === slowIdentity.id && (entry.reason === "backpressure" || entry.reason === "offline"))).toBe(true);
    expect(gateway.bufferedBytes).toBeLessThan(limit * 4);

    // Resume the paused socket first so it drains the server's 1013 close frame before RelayClient stops.
    const socketToResume = slowSocket!;
    socketToResume.resume();
    await expect(slowClosed).resolves.toEqual({ code: 1013, reason: "backpressure" });
    slowReceiver.stop();
  });

  it("follows a login, a gateway change and a logout on a running host", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lsh-gw-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const gateway = new Gateway({
      port: 0,
      host: "127.0.0.1",
      databasePath: join(dir, "gateway.db"),
      verifyToken: async (token) => ACCOUNTS[token],
      log: () => {},
      admit: async ({ role, userId }) => (role === "machine" && !userId ? "需要登录" : undefined),
    });
    const url = `ws://127.0.0.1:${await gateway.start()}`;
    cleanups.push(() => gateway.stop());
    // What `linkshell login` / `logout` / `host --gateway` change on the computer.
    const computer: { gateway?: string; token?: string } = {};
    const host = await startHost({
      home: join(dir, "host"),
      version: "test",
      env: { PATH: process.env.PATH, HOME: dir, SHELL: "/bin/sh", ENV: "", PS1: "$ " },
      drivers: () => [],
      log: () => {},
      gateway: { url: () => computer.gateway, token: () => computer.token, name: "Test Mac" },
    });
    cleanups.push(() => host.stop());
    const local = await connectHost(host.paths.hostSocket);
    cleanups.push(() => local.close());
    const changes: string[] = [];
    local.on("gateway.changed", (status) => changes.push(status.status));
    expect((await local.call("gateway.status", {})).status).toBe("off");

    // A gateway is chosen before logging in: refused, with the reason.
    computer.gateway = url;
    await local.call("gateway.refresh", {});
    await until(async () => (await local.call("gateway.status", {})).error?.code === "not_admitted");

    // Logging in brings the same host online, on the account.
    computer.token = "token-alice";
    await local.call("gateway.refresh", {});
    await until(async () => (await local.call("gateway.status", {})).status === "online");
    expect((await local.call("gateway.status", {})).account).toMatchObject({ userId: "alice" });
    const phone = device(url, "Alice's phone", "token-alice");
    await phone.relay.waitOnline(5000);
    const { machines } = await phone.relay.request("machines.list", {});
    expect(machines).toMatchObject([{ via: "account", online: true }]);
    expect((await connect(phone.relay, phone.identity, machines[0]!).call("machine.info", {})).hostname).toBeTruthy();

    // Once its Ed25519 key is bound to Alice's account, a reconnect without a fresh OAuth token
    // still comes back online on Alice's account.
    computer.token = undefined;
    await local.call("gateway.refresh", {});
    await until(async () => (await local.call("gateway.status", {})).status === "online");
    expect((await local.call("gateway.status", {})).account).toMatchObject({ userId: "alice" });

    // Logging out takes it off the gateway.
    computer.gateway = undefined;
    expect((await local.call("gateway.refresh", {})).status).toBe("off");
    await until(async () => (await phone.relay.request("machines.list", {})).machines.every((machine) => !machine.online));
    await until(() => changes.at(-1) === "off");
    expect((await local.call("gateway.status", {})).status).toBe("off");
  });

  it("notifies Account A devices with offline presence and machines.changed when a machine switches directly to Account B", async () => {
    const { url, host } = await world({ machineToken: "token-alice" });
    const machineIdentity = host.gateway!.identity;
    const alicePhone = device(url, "Alice's phone", "token-alice");
    await alicePhone.relay.waitOnline(5000);
    expect((await alicePhone.relay.request("machines.list", {})).machines).toMatchObject([
      { id: machineIdentity.id, online: true, via: "account" },
    ]);

    const aliceEvents: Array<{ kind: string; id?: string; online?: boolean }> = [];
    alicePhone.relay.on("presence", ({ id, online }) => aliceEvents.push({ kind: "presence", id, online }));
    alicePhone.relay.on("machines.changed", () => aliceEvents.push({ kind: "machines.changed" }));

    // Same machine identity re-authenticates directly under Account B ("token-bob").
    const bobMachine = new RelayClient({
      url: url + RELAY_PATH,
      identity: machineIdentity,
      role: "machine",
      name: "Switched Mac",
      token: () => "token-bob",
      createSocket: (target) => new WebSocket(target) as unknown as RelaySocket,
    });
    cleanups.push(() => bobMachine.stop());
    bobMachine.start();
    expect(await bobMachine.waitOnline(5000)).toBe(true);

    await until(() =>
      aliceEvents.some((ev) => ev.kind === "presence" && ev.id === machineIdentity.id && ev.online === false) &&
      aliceEvents.some((ev) => ev.kind === "machines.changed"),
    );
    expect((await alicePhone.relay.request("machines.list", {})).machines).toEqual([]);
  });
});
