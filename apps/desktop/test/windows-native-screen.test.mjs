import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { readFileSync } from "node:fs";
import {
  WindowsNativeScreenManager,
  isFatalWindowsNativeScreenError,
  parseNativeHwnd,
  scaleWindowsRect,
} from "../dist/main/windows-native-screen.js";

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.killed = false;
  child.written = [];
  child.stdin.on("data", (chunk) => {
    for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
      child.written.push(JSON.parse(line));
    }
  });
  child.kill = () => {
    child.killed = true;
    child.exitCode = 0;
  };
  return child;
}

test("parseNativeHwnd decodes 64-bit and 32-bit little-endian window handles", () => {
  const buf64 = Buffer.alloc(8);
  buf64.writeBigUInt64LE(0x000000000012ab34n, 0);
  assert.equal(parseNativeHwnd(buf64), String(0x12ab34));

  const buf32 = Buffer.alloc(4);
  buf32.writeUInt32LE(0x00445566, 0);
  assert.equal(parseNativeHwnd(buf32), String(0x445566));

  assert.equal(parseNativeHwnd(Buffer.alloc(8)), undefined);
  assert.equal(parseNativeHwnd(Buffer.alloc(2)), undefined);
});

test("scaleWindowsRect applies physical DPI scaling and clamps dimensions", () => {
  assert.deepEqual(
    scaleWindowsRect({ x: 10, y: 20, width: 1000, height: 600 }, 1.5),
    { x: 15, y: 30, width: 1500, height: 900 },
  );
  assert.deepEqual(
    scaleWindowsRect({ x: 0, y: 0, width: -10, height: 50 }, 2),
    { x: 0, y: 0, width: 0, height: 100 },
  );
});

test("WindowsNativeScreenManager emits immediate fallback error when viewer binary is absent", () => {
  const events = [];
  const mgr = new WindowsNativeScreenManager(undefined, () => false);
  const hwnd = Buffer.alloc(8);
  hwnd.writeBigUInt64LE(0x1234n, 0);

  mgr.start(hwnd, "C:\\LinkShell\\LinkShell.Viewer.exe", { id: "s1", type: "start" }, 1.25, (ev) => events.push(ev));
  assert.equal(events.length, 1);
  assert.equal(events[0].id, "s1");
  assert.equal(events[0].type, "error");
  assert.equal(events[0].code, "native_unavailable");
  assert.equal(events[0].fallbackImmediately, true);
  assert.equal(events[0].recoverable, true);
});

test("WindowsNativeScreenManager queues signals until ready, scales rects, and routes events", async () => {
  let spawnedChild;
  let spawnedArgs;
  const mgr = new WindowsNativeScreenManager(
    (_bin, args) => {
      spawnedArgs = args;
      spawnedChild = makeFakeChild();
      return spawnedChild;
    },
    () => true,
  );
  const hwnd = Buffer.alloc(8);
  hwnd.writeBigUInt64LE(0x55aa10n, 0);
  const events = [];

  mgr.start(
    hwnd,
    "C:\\LinkShell\\LinkShell.Viewer.exe",
    {
      id: "win-1",
      type: "start",
      rect: { x: 20, y: 40, width: 800, height: 500 },
      holes: [{ x: 100, y: 100, width: 200, height: 120 }],
      smooth: false,
      preferH264: false,
      overlayOpen: true,
    },
    1.5,
    (ev) => events.push(ev),
  );
  assert.deepEqual(spawnedArgs, ["--parent-pid", String(process.pid)]);

  // Send a signal before ready: must be buffered until `ready`.
  mgr.message({ id: "win-1", type: "signal", message: { native: { t: "offer", offer: "{}" } } }, 1.5);
  assert.equal(spawnedChild.written.length, 1);
  assert.equal(spawnedChild.written[0].type, "start");
  assert.equal(spawnedChild.written[0].parentHwnd, String(0x55aa10));
  assert.equal(spawnedChild.written[0].overlayOpen, true);
  assert.deepEqual(spawnedChild.written[0].rect, { x: 30, y: 60, width: 1200, height: 750 });
  assert.deepEqual(spawnedChild.written[0].holes, [{ x: 150, y: 150, width: 300, height: 180 }]);

  // Child signals ready -> visible + buffered signal flush.
  spawnedChild.stdout.write(`${JSON.stringify({ type: "ready" })}\n`);
  spawnedChild.stdout.write(
    `${JSON.stringify({ type: "status", status: { live: true, renderer: "DXGI", transport: "native-udp" } })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(spawnedChild.written[1].type, "visible");
  assert.equal(spawnedChild.written[2].type, "signal");
  assert.equal(events.length, 1);
  assert.equal(events[0].id, "win-1");
  assert.equal(events[0].type, "status");
  assert.equal(events[0].status.renderer, "DXGI");

  // Phase 6B: native.config, native.candidate, and native.path signals relay cleanly in both directions.
  const turnServers = [{ urls: ["turn:turn.example.com:3478?transport=udp"], username: "u", credential: "p" }];
  const hostCand = "{\"ip\":\"203.0.113.10\",\"port\":49152,\"relayed\":true}";
  const peerCand = "{\"ip\":\"198.51.100.7\",\"port\":51234,\"relayed\":false}";
  mgr.message({ id: "win-1", type: "signal", message: { native: { t: "config", turnServers, relayKbps: 3000 } } }, 1.5);
  mgr.message({ id: "win-1", type: "signal", message: { native: { t: "candidate", candidate: hostCand } } }, 1.5);
  mgr.message({ id: "win-1", type: "signal", message: { native: { t: "path", relayed: true } } }, 1.5);
  assert.deepEqual(spawnedChild.written.slice(-3), [
    { type: "signal", message: { native: { t: "config", turnServers, relayKbps: 3000 } } },
    { type: "signal", message: { native: { t: "candidate", candidate: hostCand } } },
    { type: "signal", message: { native: { t: "path", relayed: true } } },
  ]);

  spawnedChild.stdout.write(`${JSON.stringify({ type: "signal", message: { t: "native.candidate", candidate: peerCand } })}\n`);
  spawnedChild.stdout.write(`${JSON.stringify({ type: "signal", message: { t: "native.path", relayed: true } })}\n`);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events.slice(-2), [
    { id: "win-1", type: "signal", message: { t: "native.candidate", candidate: peerCand } },
    { id: "win-1", type: "signal", message: { t: "native.path", relayed: true } },
  ]);

  mgr.stop();
  assert.equal(spawnedChild.killed, true);
});

test("WindowsNativeScreenManager keeps viewer alive on non-fatal errors and stops on fatal errors", async () => {
  const hwnd = Buffer.alloc(8);
  hwnd.writeBigUInt64LE(0x77cc20n, 0);

  // 1. Non-fatal config_failed must forward error without tearing down LinkShell.Viewer.exe.
  let child1;
  const events1 = [];
  const mgr1 = new WindowsNativeScreenManager(
    () => {
      child1 = makeFakeChild();
      return child1;
    },
    () => true,
  );
  mgr1.start(hwnd, "C:\\LinkShell\\LinkShell.Viewer.exe", { id: "win-nf", type: "start" }, 1, (ev) =>
    events1.push(ev),
  );
  child1.stdout.write(`${JSON.stringify({ type: "ready" })}\n`);
  child1.stdout.write(
    `${JSON.stringify({
      type: "error",
      code: "config_failed",
      recoverable: true,
      fallbackImmediately: false,
      error: "所选屏幕不可用",
    })}\n`,
  );
  child1.stdout.write(
    `${JSON.stringify({ type: "status", status: { live: true, renderer: "DXGI" } })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(child1.killed, false);
  assert.equal(mgr1.currentId, "win-nf");
  assert.equal(events1.length, 2);
  assert.equal(events1[0].type, "error");
  assert.equal(events1[0].code, "config_failed");
  assert.equal(events1[1].type, "status");
  assert.equal(events1[1].status.live, true);

  // Subsequent fullscreen, audio/mute, and cross-DPI scale updates still reach the still-running child.
  mgr1.message({ id: "win-nf", type: "fullscreen", enabled: true }, 1);
  assert.equal(child1.written.at(-1).type, "fullscreen");
  assert.equal(child1.written.at(-1).enabled, true);
  mgr1.message({ id: "win-nf", type: "fullscreen", enabled: false }, 1);
  assert.equal(child1.written.at(-1).type, "fullscreen");
  assert.equal(child1.written.at(-1).enabled, false);

  mgr1.message(
    {
      id: "win-nf",
      type: "layout",
      rect: { x: 10, y: 20, width: 1000, height: 600 },
      holes: [{ x: 50, y: 60, width: 120, height: 80 }],
      overlayOpen: true,
    },
    1,
  );
  const countBeforeSameScale = child1.written.length;
  mgr1.updateScaleFactor(1);
  assert.equal(child1.written.length, countBeforeSameScale);
  mgr1.updateScaleFactor(1.5);
  assert.equal(child1.written.at(-1).type, "layout");
  assert.deepEqual(child1.written.at(-1).rect, { x: 15, y: 30, width: 1500, height: 900 });
  assert.deepEqual(child1.written.at(-1).holes, [{ x: 75, y: 90, width: 180, height: 120 }]);
  assert.equal(child1.written.at(-1).overlayOpen, true);

  mgr1.message({ id: "win-nf", type: "audio", muted: true, enabled: false }, 1);
  assert.equal(child1.written.at(-1).type, "audio");
  assert.equal(child1.written.at(-1).muted, true);

  // Now emit a fatal transport_disconnected error on the same session: must tear down child.
  child1.stdout.write(
    `${JSON.stringify({
      type: "error",
      code: "transport_disconnected",
      recoverable: true,
      fallbackImmediately: false,
      error: "原生 UDP 直连已断开",
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(child1.killed, true);
  assert.equal(mgr1.currentId, undefined);
  assert.equal(events1.length, 3);
  assert.equal(events1[2].code, "transport_disconnected");

  // 2. Verify all fatal trigger categories (fallbackImmediately, recoverable=false, fatal codes).
  const fatalCases = [
    { code: "unknown", recoverable: true, fallbackImmediately: true, error: "immediate fallback" },
    { code: "taken_over", recoverable: false, fallbackImmediately: false, error: "屏幕画面被另一台设备接手了" },
    { code: "transport_timeout", recoverable: true, fallbackImmediately: false, error: "timeout" },
    { code: "native_unavailable", recoverable: true, fallbackImmediately: false, error: "no dxgi" },
    { code: "decoder_unsupported", recoverable: true, fallbackImmediately: false, error: "no d3d11va" },
    { code: "rtc_unsupported_fallback", recoverable: true, fallbackImmediately: false, error: "fallback" },
  ];

  for (const [idx, payload] of fatalCases.entries()) {
    let child;
    const events = [];
    const mgr = new WindowsNativeScreenManager(
      () => {
        child = makeFakeChild();
        return child;
      },
      () => true,
    );
    const id = `win-fatal-${idx}`;
    mgr.start(hwnd, "C:\\LinkShell\\LinkShell.Viewer.exe", { id, type: "start" }, 1, (ev) =>
      events.push(ev),
    );
    child.stdout.write(`${JSON.stringify({ type: "ready" })}\n`);
    child.stdout.write(`${JSON.stringify({ type: "error", ...payload })}\n`);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(child.killed, true, `expected child killed for ${JSON.stringify(payload)}`);
    assert.equal(mgr.currentId, undefined, `expected currentId cleared for ${JSON.stringify(payload)}`);
    assert.equal(events.length, 1);
    assert.equal(events[0].code, payload.code);
  }

  // 3. Direct classifier and main.ts integration invariants.
  assert.equal(
    isFatalWindowsNativeScreenError({ id: "x", type: "error", code: "config_failed", recoverable: true, fallbackImmediately: false }),
    false,
  );
  assert.equal(
    isFatalWindowsNativeScreenError({ id: "x", type: "error", code: "config_failed", recoverable: false, fallbackImmediately: false }),
    true,
  );
  const mainSrc = readFileSync(new URL("../src/main/main.ts", import.meta.url), "utf8");
  assert.match(
    mainSrc,
    /detail\.type === "error" && isFatalWindowsNativeScreenError\(detail\) && activeNativeScreenId === screenId/,
  );
  assert.doesNotMatch(mainSrc, /nativeModule\?\.screenWarm\(/);
  assert.match(mainSrc, /prepareLocalMediaShutdown/);
  assert.match(mainSrc, /runHostAction:\s*\(name,\s*input\)\s*=>\s*runManagementAction\(name,\s*input\)/);
  assert.match(mainSrc, /currentWindowDisplayFps/);
  assert.match(mainSrc, /display-metrics-changed/);
  assert.match(mainSrc, /syncWindowsNativeScreenScale/);
  const preloadSrc = readFileSync(new URL("../src/preload/preload.cts", import.meta.url), "utf8");
  assert.match(preloadSrc, /displayFps/);
  assert.match(preloadSrc, /getDisplayFps/);
  const updaterSrc = readFileSync(new URL("../src/main/updater-controller.ts", import.meta.url), "utf8");
  assert.match(updaterSrc, /prepareLocalMediaShutdown\(\)/);
  assert.match(mainSrc, /windowsNativeScreen\.raise\(\)/);
});

test("WindowsNativeScreenManager.raise() sends raise IPC only when ready and visible", async () => {
  const child = makeFakeChild();
  const mgr = new WindowsNativeScreenManager(() => child, () => true);
  const hwnd = Buffer.alloc(8);
  hwnd.writeBigUInt64LE(0x2222n, 0);

  mgr.start(hwnd, "C:\\LinkShell\\LinkShell.Viewer.exe", { id: "raise-1", type: "start" }, 1, () => {});
  // Not ready yet -> raise is a no-op
  mgr.raise();
  child.stdout.write(`${JSON.stringify({ type: "ready" })}\n`);
  await new Promise((r) => setTimeout(r, 20));
  const beforeCount = child.written.length;
  mgr.raise();
  assert.equal(child.written.length, beforeCount + 1);
  assert.deepEqual(child.written.at(-1), { type: "raise" });

  // Hidden -> raise is suppressed
  mgr.setVisible(false);
  const hiddenCount = child.written.length;
  mgr.raise();
  assert.equal(child.written.length, hiddenCount);
  mgr.stop();
});
