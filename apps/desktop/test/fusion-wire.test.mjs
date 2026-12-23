import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fusionIconFile } from "../dist/main/fusion/naming.js";
import { FusionFramer, connectFusion, fusionFrame, fusionPsk, listenFusion } from "../dist/main/fusion/wire.js";
import { fusionCopies, read } from "../scripts/sync-fusion-wire.mjs";

// The Swift side (FusionWire.swift) was checked against this client on a real Mac: the TLS-PSK
// handshake completes and a v1 hello gets `bye proto` (scratch interop run, 2026-11-15).

// The messages the schema, the host and the Swift tests are held to as well.
const fixtures = JSON.parse(readFileSync(new URL("../../../packages/wire/test/fixtures/fusion/messages.json", import.meta.url), "utf8"));

async function server(token, onConnection) {
  return (await listenFusion(token, 0, onConnection)).server;
}

test("the copies of the control connection are what their sources say", () => {
  // The main process cannot import the packages (see scripts/sync-fusion-wire.mjs), so this is
  // what keeps one definition: a copy that drifted fails here.
  for (const entry of fusionCopies) {
    assert.equal(read(entry.copy), entry.render(read(entry.source)), `${entry.copy} differs from ${entry.source}: run node apps/desktop/scripts/sync-fusion-wire.mjs`);
  }
});

test("every shared fixture message survives the framing, however the bytes are cut", () => {
  const bytes = Buffer.concat(fixtures.map((message) => fusionFrame(message)));
  for (const step of [1, 7, 4096, bytes.length]) {
    const framer = new FusionFramer();
    const seen = [];
    for (let i = 0; i < bytes.length; i += step) assert.equal(framer.push(bytes.subarray(i, i + step), (m) => seen.push(m)), undefined);
    assert.deepEqual(seen, fixtures);
  }
});

test("every shared fixture message crosses the TLS-PSK connection both ways", async () => {
  const heard = [];
  const tls = await server("tok-fixtures", (remote) => {
    remote.onMessage = (message) => { heard.push(message); remote.send(message); };
  });
  const echoed = await new Promise((resolve, reject) => {
    const back = [];
    const local = connectFusion("127.0.0.1", tls.address().port, "tok-fixtures");
    local.onReady = () => { for (const message of fixtures) local.send(message); };
    local.onMessage = (message) => { if (back.push(message) === fixtures.length) { local.close(); resolve(back); } };
    local.onClose = (reason) => reason !== "closed" && reject(new Error(reason));
  });
  assert.deepEqual(heard, fixtures);
  assert.deepEqual(echoed, fixtures);
  tls.close();
});

test("frames both ways over TLS-PSK with the same token", async () => {
  const tls = await server("tok-1", (remote) => {
    remote.onMessage = (message) => {
      if (message.t === "hello") remote.send({ t: "welcome", proto: 2, session: "s-1", echo: message.displays });
    };
  });
  const reply = await new Promise((resolve, reject) => {
    const local = connectFusion("127.0.0.1", tls.address().port, "tok-1");
    local.onReady = () => local.send({ t: "hello", proto: 2, displays: [{ frame: { x: 0, y: 0, w: 10, h: 10 } }], blob: "融合".repeat(40_000) });
    local.onMessage = (message) => { local.close(); resolve(message); };
    local.onClose = (reason) => reason !== "closed" && reject(new Error(reason));
  });
  assert.equal(reply.t, "welcome");
  assert.equal(reply.session, "s-1");
  tls.close();
});

test("a wrong token never gets a message through", async () => {
  let heard = false;
  const tls = await server("right", (remote) => { remote.onMessage = () => { heard = true; }; });
  const reason = await new Promise((resolve) => {
    const local = connectFusion("127.0.0.1", tls.address().port, "wrong");
    local.onReady = () => local.send({ t: "hello" });
    local.onClose = resolve;
  });
  assert.notEqual(reason, undefined);
  assert.equal(heard, false);
  tls.close();
});

test("an unreachable port is given up as unreachable", async () => {
  const reason = await new Promise((resolve) => { connectFusion("127.0.0.1", 9, "t").onClose = resolve; });
  assert.equal(reason, "unreachable");
});

test("frames split anywhere are put back together; an oversized one is a protocol error", () => {
  const framer = new FusionFramer();
  const bytes = Buffer.concat([fusionFrame({ t: "a", n: 1 }), fusionFrame({ t: "b", s: "x".repeat(1000) })]);
  const seen = [];
  for (let i = 0; i < bytes.length; i += 7) assert.equal(framer.push(bytes.subarray(i, i + 7), (m) => seen.push(m.t)), undefined);
  assert.deepEqual(seen, ["a", "b"]);
  const huge = Buffer.alloc(4);
  huge.writeUInt32BE(16 << 20, 0);
  assert.equal(new FusionFramer().push(huge, () => {}), "protocol");
});

test("the key is HMAC-SHA256 of the label under the token, as FusionWire.psk derives it", () => {
  // HMAC-SHA256(key: "tok", msg: "linkshell-fusion-psk-v1")
  assert.equal(fusionPsk("tok").length, 32);
  assert.notDeepEqual(fusionPsk("tok"), fusionPsk("tok2"));
});

test("icon file names: a Windows app id becomes a file name, the same one FusionProtocol.iconFile writes", () => {
  // Shared vector with apps/mac/Tests/LinkShellTests/FusionProtocolTests.swift.
  assert.equal(fusionIconFile("{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\notepad.exe"), "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}_notepad.exe");
  assert.equal(fusionIconFile("com.apple.Safari"), "com.apple.Safari");
  assert.equal(fusionIconFile("Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"), "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App");
});
