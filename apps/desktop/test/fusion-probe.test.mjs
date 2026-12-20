import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { fusionSlug, isFusionSlug, pickDirectFusionHost, quoteWindowsCommandArg, sanitizeFusionPathSegment } from "../dist/main/fusion-probe.js";

function fakeSocket(behavior) {
  const emitter = new EventEmitter();
  emitter.destroyed = false;
  emitter.destroy = () => {
    emitter.destroyed = true;
  };
  behavior(emitter);
  return emitter;
}

test("pickDirectFusionHost resolves preferred first candidate immediately without waiting for slow tails", async () => {
  const started = Date.now();
  const winner = await pickDirectFusionHost(["192.168.1.10", "100.121.94.123", "10.0.0.8"], 47391, {
    timeoutMs: 500,
    graceMs: 80,
    connect: (host) =>
      fakeSocket((sock) => {
        if (host === "192.168.1.10") setTimeout(() => sock.emit("connect"), 5);
      }),
  });
  assert.equal(winner, "192.168.1.10");
  assert.ok(Date.now() - started < 120);
});

test("pickDirectFusionHost falls through dead blackholed primary IP to reachable Tailscale IP within graceMs", async () => {
  const started = Date.now();
  const winner = await pickDirectFusionHost(["192.168.99.9", "100.121.94.123", "172.16.0.4"], 47391, {
    timeoutMs: 600,
    graceMs: 40,
    connect: (host) =>
      fakeSocket((sock) => {
        if (host === "100.121.94.123") setTimeout(() => sock.emit("connect"), 8);
      }),
  });
  assert.equal(winner, "100.121.94.123");
  assert.ok(Date.now() - started < 180);
});

test("pickDirectFusionHost bounds multi-host unreachable probe to single parallel timeout", async () => {
  const started = Date.now();
  const winner = await pickDirectFusionHost(["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"], 47391, {
    timeoutMs: 90,
    graceMs: 25,
    connect: () => fakeSocket(() => {}),
  });
  assert.equal(winner, undefined);
  assert.ok(Date.now() - started < 250);
});

test("fusionSlug matches the Swift side's shared vector and never derives from a display name", () => {
  // Same vector as apps/mac/Tests/LinkShellTests/FusionWireTests.swift (`sharedVector`).
  assert.equal(fusionSlug("wss://gateway.example#machine-1"), "25b8b967c6e4");
  assert.notEqual(fusionSlug("a"), fusionSlug("b"));
  assert.ok(isFusionSlug(fusionSlug("anything")));
  assert.equal(isFusionSlug("../etc"), false);
  assert.equal(isFusionSlug("m4"), false);
});

test("pickDirectFusionHost rejects an address that accepts TCP but never answers TLS, as a proxy TUN does", async () => {
  // A proxy accepts locally, fails to dial onward, and closes: the old TCP-only probe took that as reachable.
  const fake = createServer((sock) => sock.once("data", () => sock.end()));
  // FusionRemote answers a ClientHello with a TLS record (here an alert: handshake failure).
  const real = createServer((sock) => sock.once("data", (hello) => {
    assert.equal(hello[0], 0x16);
    sock.end(Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x28]));
  }));
  await Promise.all([fake, real].map((server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))));
  try {
    const fakePort = fake.address().port;
    const realPort = real.address().port;
    assert.equal(await pickDirectFusionHost(["127.0.0.1"], fakePort, { timeoutMs: 500 }), undefined);
    assert.equal(await pickDirectFusionHost(["127.0.0.1"], realPort, { timeoutMs: 500 }), "127.0.0.1");
  } finally {
    fake.close();
    real.close();
  }
});

test("sanitizeFusionPathSegment blocks traversal while preserving normal computer and app names", () => {
  assert.equal(sanitizeFusionPathSegment("MacBook Pro"), "MacBook Pro");
  assert.equal(sanitizeFusionPathSegment("开发机 01 (Studio)"), "开发机 01 (Studio)");
  assert.equal(sanitizeFusionPathSegment("work.mac"), "work.mac");
  assert.equal(sanitizeFusionPathSegment("..", "fallback"), "fallback");
  assert.equal(sanitizeFusionPathSegment(".", "fallback"), "fallback");
  assert.equal(sanitizeFusionPathSegment("...", "fallback"), "fallback");
  assert.equal(sanitizeFusionPathSegment("   ", "fallback"), "fallback");
  assert.equal(sanitizeFusionPathSegment("../etc/passwd"), ".._etc_passwd");
  assert.equal(sanitizeFusionPathSegment("..\\..\\Startup"), ".._.._Startup");
  assert.equal(sanitizeFusionPathSegment("bad\x00name\x1f."), "badname");
});

test("quoteWindowsCommandArg escapes embedded quotes and trailing backslashes for CommandLineToArgvW", () => {
  assert.equal(quoteWindowsCommandArg("com.apple.Safari"), "com.apple.Safari");
  assert.equal(quoteWindowsCommandArg("com.apple.Safari", true), '"com.apple.Safari"');
  assert.equal(quoteWindowsCommandArg(""), '""');
  assert.equal(quoteWindowsCommandArg("C:\\Program Files\\LinkShell\\"), '"C:\\Program Files\\LinkShell\\\\"');
  assert.equal(quoteWindowsCommandArg('x" --gpu-launcher="calc.exe'), '"x\\" --gpu-launcher=\\"calc.exe"');
  assert.equal(quoteWindowsCommandArg('foo\\"'), '"foo\\\\\\""');
  assert.equal(quoteWindowsCommandArg('a\\b\\', true), '"a\\b\\\\"');
});
