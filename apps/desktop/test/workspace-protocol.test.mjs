import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkspaceProtocolHandler } from "../dist/main/workspace.js";
import { WORKSPACE_APP_ORIGIN } from "../dist/main/policy.js";

const here = dirname(fileURLToPath(import.meta.url));

test("linkshell-app://workspace serves static assets, injects sidecar auth, isolates /preview, and aborts upstream SSE sockets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "linkshell-proto-test-"));
  const assetsDir = join(dir, "assets");
  mkdirSync(join(assetsDir, "assets"), { recursive: true });
  mkdirSync(join(assetsDir, "preview"), { recursive: true });
  writeFileSync(join(assetsDir, "index.html"), "<!doctype html><title>Workspace</title>");
  writeFileSync(join(assetsDir, "assets", "app.js"), "console.log('ok');");
  writeFileSync(join(assetsDir, "preview", "worker.js"), "self.preview = true;");
  writeFileSync(join(dir, "secret.txt"), "top-secret");
  if (process.platform !== "win32") {
    symlinkSync(join(dir, "secret.txt"), join(assetsDir, "leak.txt"));
  }

  const secretToken = "cap_token_12345678901234567890123456789012";
  const seenRequests = [];
  let activeSseStreams = 0;
  let sseClosedResolve;
  const sseClosed = new Promise((resolveDone) => { sseClosedResolve = resolveDone; });

  const sidecar = createServer((req, res) => {
    seenRequests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      origin: req.headers.origin,
    });
    if (req.headers.authorization !== `Bearer ${secretToken}` || req.headers.origin !== WORKSPACE_APP_ORIGIN) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden" }));
      return;
    }
    if (req.url === "/desktop/snapshot" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ status: "running", revision: 7 }));
      return;
    }
    if (req.url === "/desktop/ws-ticket" && req.method === "POST") {
      const addr = sidecar.address();
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({
        ticket: "one-time-ticket-xyz",
        expiresAt: Date.now() + 30_000,
        wsUrl: `ws://127.0.0.1:${addr.port}/desktop/host?ticket=one-time-ticket-xyz`,
      }));
      return;
    }
    if (req.url === "/desktop/events" && req.method === "GET") {
      activeSseStreams += 1;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
      });
      res.flushHeaders();
      res.write(`event: snapshot\ndata: ${JSON.stringify({ status: "running", revision: 8 })}\n\n`);
      req.on("close", () => {
        activeSseStreams -= 1;
        sseClosedResolve();
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise((done) => sidecar.listen(0, "127.0.0.1", done));
  const port = sidecar.address().port;

  try {
    const handler = createWorkspaceProtocolHandler({
      assetsDir,
      platform: "darwin",
      getEndpoint: () => ({
        hostname: "127.0.0.1",
        port,
        origin: `http://127.0.0.1:${port}`,
        previewOrigin: `http://localhost:${port}`,
        token: secretToken,
      }),
    });

    // 1. Static workspace assets
    const indexRes = await handler(new Request(`${WORKSPACE_APP_ORIGIN}/`));
    assert.equal(indexRes.status, 200);
    assert.equal(await indexRes.text(), "<!doctype html><title>Workspace</title>");
    assert.equal(indexRes.headers.get("x-frame-options"), "DENY");

    const jsRes = await handler(new Request(`${WORKSPACE_APP_ORIGIN}/assets/app.js`));
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /javascript/);

    // 2. Preview routes & symlink/traversal stay blocked on linkshell-app://workspace
    assert.equal((await handler(new Request(`${WORKSPACE_APP_ORIGIN}/preview/worker.js`))).status, 404);
    assert.equal((await handler(new Request(`${WORKSPACE_APP_ORIGIN}/..%2fsecret.txt`))).status, 404);
    if (process.platform !== "win32") {
      assert.equal((await handler(new Request(`${WORKSPACE_APP_ORIGIN}/leak.txt`))).status, 404);
    }

    // 3. /config.js exposes isolated previewOrigin and zero secrets
    const cfgRes = await handler(new Request(`${WORKSPACE_APP_ORIGIN}/config.js`));
    assert.equal(cfgRes.status, 200);
    const cfgText = await cfgRes.text();
    assert.ok(cfgText.includes(`"previewOrigin":"http://localhost:${port}"`));
    assert.ok(!cfgText.includes(secretToken));

    // 4. /desktop/* proxy injects Authorization + Origin in main process without renderer holding capability
    const snapRes = await handler(new Request(`${WORKSPACE_APP_ORIGIN}/desktop/snapshot`));
    assert.equal(snapRes.status, 200);
    assert.deepEqual(await snapRes.json(), { status: "running", revision: 7 });

    const ticketRes = await handler(new Request(`${WORKSPACE_APP_ORIGIN}/desktop/ws-ticket`, { method: "POST" }));
    assert.equal(ticketRes.status, 200);
    const ticketBody = await ticketRes.json();
    assert.equal(ticketBody.ticket, "one-time-ticket-xyz");
    assert.equal(ticketBody.wsUrl, `ws://127.0.0.1:${port}/desktop/host?ticket=one-time-ticket-xyz`);

    // 5. Streaming SSE forwards events and aborts upstream socket cleanly on request.signal abort
    const abort = new AbortController();
    const sseRes = await handler(new Request(`${WORKSPACE_APP_ORIGIN}/desktop/events`, { signal: abort.signal }));
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.equal(activeSseStreams, 1);

    const reader = sseRes.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    const firstText = new TextDecoder().decode(first.value);
    assert.ok(firstText.includes("event: snapshot"));
    assert.ok(firstText.includes('"revision":8'));

    // Aborting request.signal destroys the upstream sidecar request immediately (zero socket leak).
    abort.abort();
    await Promise.race([
      sseClosed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("upstream SSE socket leaked on abort")), 2_000)),
    ]);
    assert.equal(activeSseStreams, 0);
    await reader.cancel().catch(() => undefined);

    assert.equal(seenRequests.length, 3);
    assert.ok(seenRequests.every((entry) => entry.authorization === `Bearer ${secretToken}` && entry.origin === WORKSPACE_APP_ORIGIN));
  } finally {
    sidecar.closeAllConnections();
    await new Promise((done) => sidecar.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main.ts wires privileged linkshell-app scheme, hostMode quit actions, and crash logging", () => {
  const mainSource = readFileSync(resolve(here, "../src/main/main.ts"), "utf8");
  assert.match(mainSource, /protocol\.registerSchemesAsPrivileged\(/);
  assert.match(mainSource, /protocol\.handle\(WORKSPACE_SCHEME,/);
  assert.match(mainSource, /server\.handOffQuit\(action\)/);
  assert.match(mainSource, /const action = stopAll \? "quit-all" : "quit-host"/);
  assert.match(mainSource, /quitAll:\s*requestQuitAll/);
  assert.match(mainSource, /"set-host-mode":\s*60_000/);
  assert.match(mainSource, /recordRendererCrash\(runtime\.home,\s*details/);
  assert.match(mainSource, /recordChildProcessCrash\(runtime\.home,\s*details/);
  assert.match(mainSource, /server\.policy\.sidecarOrigin\.port/);
  assert.doesNotMatch(mainSource, /settings\.set\("home"/);
  assert.match(mainSource, /updater\.relaunching[\s\S]*Promise\.resolve\(true\)/);
  assert.match(mainSource, /case "hostMode":/);
  assert.match(mainSource, /allowsRedirect\(details\.url,\s*details\.isMainFrame\)/);
});
