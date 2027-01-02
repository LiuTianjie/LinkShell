import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { createIdentity, decodePairingLink, openTunnel, pairingProof, publicIdentity, type Identity, type TunnelFrame } from "@linkshell/wire";
import { GatewayLink } from "../src/gateway.js";
import type { RpcTransport } from "../src/rpc/server.js";

// GatewayLink against a scripted gateway: it signs every peer in to one account and lets the test
// deliver frames "from" any device and read what the host sends back.

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function world(options: {
  dir?: string;
  token?: () => string | undefined;
  update?: (name: string, reply: (error?: { code: string; message: string }) => void) => void;
  onReq?: (method: string, params: Record<string, unknown>, reply: (result?: unknown, error?: { code: string; message: string }) => void) => boolean;
  onPaired?: (device: { id: string; name: string }) => void;
} = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "lsh-gateway-link-"));
  if (!options.dir) cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await new Promise((resolve) => server.once("listening", resolve));
  const sent: { to: string; frame: TunnelFrame }[] = [];
  const names: string[] = [];
  const signedInNames: string[] = [];
  const reqs: { method: string; params: Record<string, unknown> }[] = [];
  let machine: WebSocket | undefined;
  server.on("connection", (socket) => {
    socket.send(JSON.stringify({ t: "challenge", nonce: "n" }));
    socket.on("message", (data) => {
      const frame = JSON.parse(String(data));
      if (frame.t === "auth") {
        machine = socket;
        signedInNames.push(frame.name);
        socket.send(JSON.stringify({ t: "ready", userId: "owner" }));
      } else if (frame.t === "req") {
        reqs.push({ method: frame.method, params: frame.params ?? {} });
        const reply = (result?: unknown, error?: { code: string; message: string }) =>
          socket.send(JSON.stringify({ t: "res", id: frame.id, ...(error ? { error } : { result: result ?? {} }) }));
        if (options.onReq?.(frame.method, frame.params ?? {}, reply)) return;
        if (frame.method === "machines.update") {
          names.push(frame.params.name);
          const updateReply = (error?: { code: string; message: string }) => reply({}, error);
          if (options.update) options.update(frame.params.name, updateReply);
          else updateReply();
        } else reply(frame.method === "devices.list" ? { devices: [] } : {});
      } else if (frame.t === "to") {
        sent.push({ to: frame.to, frame: JSON.parse(frame.d) });
      }
    });
  });
  const transports: { transport: RpcTransport; closed: boolean }[] = [];
  const address = server.address();
  const link = new GatewayLink({
    url: `ws://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`,
    home: dir,
    token: options.token ?? (() => "account"),
    name: "Test Mac",
    serve: (transport) => {
      const entry = { transport, closed: false };
      transports.push(entry);
      transport.onClose(() => (entry.closed = true));
    },
    onPaired: options.onPaired,
    log: () => {},
  });
  link.start();
  cleanups.push(() => link.stop());
  await until(() => link.status().status === "online");
  const machineIdentity = publicIdentity(link.identity);
  const deliver = (device: Identity, frame: TunnelFrame, via: "paired" | "account" = "account") =>
    machine!.send(JSON.stringify({ t: "from", from: publicIdentity(device), via, d: JSON.stringify(frame) }));
  const emitEvent = (name: string, data: unknown) =>
    machine!.send(JSON.stringify({ t: "event", name, data }));
  const dropMachine = () => machine?.terminate();
  const hello = (device: Identity, ch: string) => deliver(device, openTunnel(device, machineIdentity, ch).hello);
  return { dir, link, sent, transports, deliver, emitEvent, dropMachine, hello, names, signedInNames, reqs };
}

describe("GatewayLink channels", () => {
  it("serializes rapid renames and sends only the latest choice after a delayed acknowledgement", async () => {
    let finishFirst: (() => void) | undefined;
    const { link, names, signedInNames } = await world({ update: (_name, reply) => {
      if (!finishFirst) finishFirst = reply;
      else reply();
    } });
    const first = link.rename("First");
    await until(() => names.length === 1);
    const second = link.rename("Second");
    const latest = link.rename("Latest");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(names).toEqual(["First"]);
    finishFirst!();
    await Promise.all([first, second, latest]);
    await until(() => names.length === 2);
    expect(names).toEqual(["First", "Latest"]);
    expect(signedInNames).toEqual(["Test Mac"]);
  });

  it("retries an unacknowledged metadata write while the connection stays online", async () => {
    let attempted = 0;
    const { link, names, signedInNames } = await world({ update: (_name, reply) => {
      if (++attempted > 1) reply();
    } });
    void link.rename("Office");
    await until(() => names.length === 2, 8000);
    expect(names).toEqual(["Office", "Office"]);
    expect(link.status().status).toBe("online");
    expect(signedInNames).toEqual(["Test Mac"]);
  }, 10_000);

  it("retries ordinary gateway failures with the newest name and cancels retries when stopped", async () => {
    let attempts = 0;
    const { link, names } = await world({ update: (_name, reply) => {
      if (++attempts === 1 || attempts === 3) reply({ code: "internal", message: "temporarily busy" });
      else reply();
    } });
    await link.rename("Before");
    await link.rename("After");
    await until(() => names.length === 2);
    expect(names).toEqual(["Before", "After"]);
    await link.rename("Stop pending retry");
    await until(() => names.length === 3);
    link.stop();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(names).toHaveLength(3);
  });

  it("uses the latest name when an old gateway requires reauthentication", async () => {
    const { link, names, signedInNames } = await world({ update: (_name, reply) => reply({ code: "unknown_method", message: "old gateway" }) });
    await link.rename("Office");
    await until(() => signedInNames.length === 2 && link.status().status === "online");
    await link.rename("Home");
    await until(() => signedInNames.length === 3 && link.status().status === "online");
    expect(signedInNames).toEqual(["Test Mac", "Office", "Home"]);
    expect(names).toEqual(["Office"]);
  });

  it("answers a frame on a channel it doesn't have with close, a limited number of times", async () => {
    const { sent, deliver } = await world();
    const phone = createIdentity();
    deliver(phone, { k: "data", ch: "gone", box: "0.AAAA" });
    await until(() => sent.length === 1);
    expect(sent[0]).toEqual({ to: phone.id, frame: { k: "close", ch: "gone", reason: "unknown channel" } });
    // Again on the same channel: it was told already.
    deliver(phone, { k: "data", ch: "gone", box: "0.AAAA" });
    // A flood over many channels gets a few replies, not one each.
    for (let i = 0; i < 20; i++) deliver(phone, { k: "data", ch: `flood-${i}`, box: "0.AAAA" });
    // A device that couldn't have had a channel here (not paired, not on the account) gets nothing.
    deliver(createIdentity(), { k: "data", ch: "stranger", box: "0.AAAA" }, "paired");
    // A close for an unknown channel is never answered: two sides that both forgot would loop.
    deliver(phone, { k: "close", ch: "other" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sent.map(({ frame }) => frame.ch)).toEqual(["gone", ...Array.from({ length: 7 }, (_, i) => `flood-${i}`)]);
    expect(sent.every(({ to, frame }) => to === phone.id && frame.k === "close")).toBe(true);
  });

  it("keeps at most four channels per device, closing the oldest", async () => {
    const { sent, transports, hello } = await world();
    const watch = createIdentity();
    const phone = createIdentity();
    hello(phone, "phone-1");
    for (let i = 1; i <= 4; i++) hello(watch, `watch-${i}`);
    await until(() => transports.length === 5);
    expect(transports.every((entry) => !entry.closed)).toBe(true);
    hello(watch, "watch-5");
    await until(() => transports.length === 6);
    await until(() => transports[1]!.closed);
    expect(transports.filter((entry) => entry.closed)).toHaveLength(1);
    // The phone's channel is its own.
    expect(transports[0]!.closed).toBe(false);
    expect(sent).toContainEqual({ to: watch.id, frame: { k: "close", ch: "watch-1", reason: "superseded by a newer channel" } });
    // Reopening a channel it holds replaces it and doesn't count twice.
    hello(watch, "watch-5");
    await until(() => transports.length === 7);
    expect(transports.filter((entry) => entry.closed)).toHaveLength(2);
    expect(transports[5]!.closed).toBe(true);
    expect(transports.slice(2, 5).every((entry) => !entry.closed)).toBe(true);
  });

  it("commits paired-devices.json and fires onPaired ONLY on Gateway pair.done(accepted: true)", async () => {
    const pairedEvents: { id: string; name: string }[] = [];
    const { dir, link, emitEvent, reqs } = await world({
      onPaired: (device) => pairedEvents.push(device),
      onReq: (method, _params, reply) => {
        if (method === "pair.offer") {
          reply({ code: "123456", expiresAt: Date.now() + 60_000 });
          return true;
        }
        return false;
      },
    });
    const offer = await link.startPairing();
    const secret = decodePairingLink(offer.link)!.secret;
    const phone = createIdentity();
    const device = { ...publicIdentity(phone), name: "iPhone" };
    const proof = pairingProof(secret, device);

    // Case 1: pair.decide accepted by host, but Gateway rejects (pair.done accepted: false) -> NOT saved!
    emitEvent("pair.request", { requestId: "req-fail", device, proof, code: "123456" });
    await until(() => reqs.some((r) => r.method === "pair.decide" && r.params.requestId === "req-fail"));
    expect(link.status().devices).toEqual([]);
    expect(pairedEvents).toEqual([]);
    expect(existsSync(join(dir, "paired-devices.json"))).toBe(false);

    emitEvent("pair.done", { requestId: "req-fail", accepted: false });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(link.status().devices).toEqual([]);
    expect(pairedEvents).toEqual([]);

    // Case 2: pair.decide accepted, then Gateway confirms pair.done(accepted: true) -> committed & onPaired fires!
    emitEvent("pair.request", { requestId: "req-ok", device, proof, code: "123456" });
    await until(() => reqs.some((r) => r.method === "pair.decide" && r.params.requestId === "req-ok"));
    // Still staged before pair.done!
    expect(link.status().devices).toEqual([]);
    expect(pairedEvents).toEqual([]);

    emitEvent("pair.done", { requestId: "req-ok", accepted: true, device: { ...device, online: true, pairedAt: 12345 } });
    await until(() => pairedEvents.length === 1);
    expect(pairedEvents).toEqual([{ id: phone.id, name: "iPhone" }]);
    expect(link.status().devices).toEqual([{ id: phone.id, name: "iPhone", pairedAt: 12345, online: true }]);
    const saved = JSON.parse(readFileSync(join(dir, "paired-devices.json"), "utf8")) as { id: string }[];
    expect(saved.map((entry) => entry.id)).toEqual([phone.id]);
  });

  it("persists pending-revocations.json (0600), flushes on reconnect, and clears an id if re-paired", async () => {
    let failRevoke = true;
    const revokedOnGateway: string[] = [];
    const { dir, link, emitEvent, dropMachine, reqs } = await world({
      onReq: (method, params, reply) => {
        if (method === "pair.offer") {
          reply({ code: "654321", expiresAt: Date.now() + 60_000 });
          return true;
        }
        if (method === "devices.revoke") {
          if (failRevoke) {
            reply(undefined, { code: "internal", message: "gateway temporarily unavailable" });
          } else {
            revokedOnGateway.push(String(params.deviceId));
            reply({});
          }
          return true;
        }
        return false;
      },
    });

    const pairDevice = async (phone: Identity, requestId: string) => {
      const offer = await link.startPairing();
      const secret = decodePairingLink(offer.link)!.secret;
      const device = { ...publicIdentity(phone), name: `Phone-${requestId}` };
      emitEvent("pair.request", { requestId, device, proof: pairingProof(secret, device), code: "654321" });
      await until(() => reqs.some((r) => r.method === "pair.decide" && r.params.requestId === requestId));
      emitEvent("pair.done", { requestId, accepted: true, device: { ...device, online: true, pairedAt: Date.now() } });
      await until(() => link.status().devices.some((d) => d.id === phone.id));
    };

    const phoneA = createIdentity();
    const phoneB = createIdentity();
    await pairDevice(phoneA, "pair-a");
    await pairDevice(phoneB, "pair-b");

    // Revoke both while gateway devices.revoke fails: local removal is immediate, pending-revocations.json persisted (0600).
    await link.revoke(phoneA.id);
    await link.revoke(phoneB.id);
    expect(link.status().devices).toEqual([]);
    const revocationsPath = join(dir, "pending-revocations.json");
    expect(existsSync(revocationsPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(revocationsPath).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(revocationsPath, "utf8"))).toEqual([phoneA.id, phoneB.id]);

    // Re-pairing phoneB clears phoneB from pending-revocations.json so reconnect won't revoke it.
    await pairDevice(phoneB, "pair-b-again");
    expect(JSON.parse(readFileSync(revocationsPath, "utf8"))).toEqual([phoneA.id]);

    // Gateway recovers and host reconnects -> pending revocation for phoneA flushes automatically, NOT phoneB.
    failRevoke = false;
    dropMachine();
    await until(() => revokedOnGateway.includes(phoneA.id), 6000);
    expect(revokedOnGateway).toEqual([phoneA.id]);
    await until(() => (JSON.parse(readFileSync(revocationsPath, "utf8")) as string[]).length === 0);
    expect(link.status().devices.map((d) => d.id)).toEqual([phoneB.id]);

    // Also verify pending-revocations.json survives a full GatewayLink stop/restart cycle.
    failRevoke = true;
    await link.revoke(phoneB.id);
    expect(JSON.parse(readFileSync(revocationsPath, "utf8"))).toEqual([phoneB.id]);
    link.stop();
    failRevoke = false;
    const restarted = await world({
      dir,
      onReq: (method, params, reply) => {
        if (method === "devices.revoke") {
          revokedOnGateway.push(String(params.deviceId));
          reply({});
          return true;
        }
        return false;
      },
    });
    await until(() => revokedOnGateway.includes(phoneB.id), 6000);
    expect(restarted.link.status().devices).toEqual([]);
    await until(() => (JSON.parse(readFileSync(revocationsPath, "utf8")) as string[]).length === 0);
  }, 10_000);

  it("persists pending-account-leave.json on failed logout, blocks account resurrection, auto-flushes on reconnect, and restores on fresh sign-in", async () => {
    let failLeave = true;
    let leaveAttempts = 0;
    let currentToken: string | undefined = "account";
    const { dir, link, hello, transports, sent, dropMachine } = await world({
      token: () => currentToken,
      onReq: (method, _params, reply) => {
        if (method === "account.leave") {
          leaveAttempts += 1;
          if (failLeave) {
            reply(undefined, { code: "internal", message: "gateway error" });
          } else {
            reply({});
          }
          return true;
        }
        return false;
      },
    });
    // Simulate offline/failing logout (local token cleared): marker persisted, Account A tunnels MUST be refused.
    const phone = createIdentity();
    const markerPath = join(dir, "pending-account-leave.json");
    currentToken = undefined;
    await expect(link.leaveAccount()).rejects.toThrow("gateway error");
    expect(existsSync(markerPath)).toBe(true);

    hello(phone, "blocked-while-pending-leave");
    await until(() => sent.some((item) => item.to === phone.id && item.frame.k === "refuse" && item.frame.ch === "blocked-while-pending-leave"));
    expect(transports).toHaveLength(0);

    // When gateway becomes reachable again on tokenless reconnect, GatewayLink automatically flushes
    // account.leave and removes pending-account-leave.json.
    failLeave = false;
    dropMachine();
    await until(() => leaveAttempts >= 2 && !existsSync(markerPath), 6_000);
    expect(existsSync(markerPath)).toBe(false);

    // Once the post-flush reauthenticate settles and the user signs back in, accountLeaving is NOT stuck.
    currentToken = "fresh-token";
    await until(() => link.status().status === "online", 6_000);
    hello(phone, "after-fresh-login");
    await until(() => transports.length === 1);
    await until(() => sent.some((item) => item.to === phone.id && item.frame.k === "welcome" && item.frame.ch === "after-fresh-login"));
  }, 10_000);
});
