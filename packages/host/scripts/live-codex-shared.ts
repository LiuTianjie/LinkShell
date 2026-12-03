// Two actual app-server clients with a loopback model. No personal account, desktop thread or daemon is touched.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { ABANDON } from "@linkshell/wire";
import { startHost, type RunningHost } from "../src/host.js";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import { CodexSharedServer, sharedServerSocket } from "../src/drivers/codex/app-server.js";
import { connectHost } from "../src/rpc/client.js";

const home = mkdtempSync("/tmp/lsh-shared-");
const cmd = process.env.LINKSHELL_CHECK_CODEX || "codex";
const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: join(home, "codex"), LANG: "en_US.UTF-8" };
mkdirSync(env.CODEX_HOME);
const api = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(': model intentionally held open\n\n'); });
let host: RunningHost | undefined, client: Awaited<ReturnType<typeof connectHost>> | undefined, owner: CodexSharedServer | undefined;
let interrupted = false, turnId = "";
try {
  api.listen(0, "127.0.0.1"); await once(api, "listening");
  writeFileSync(join(env.CODEX_HOME, "config.toml"), `model = "gpt-5.4"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "Fixture"\nbase_url = "http://127.0.0.1:${(api.address() as { port: number }).port}/v1"\nwire_api = "responses"\nsupports_websockets = false\nrequires_openai_auth = false\n`);
  execFileSync(cmd, ["app-server", "daemon", "start"], { env, timeout: 30_000, stdio: "pipe" });
  owner = new CodexSharedServer({ socketPath: sharedServerSocket(env), clientVersion: "0.0.1", onDown() {}, onRequest: () => ABANDON,
    onNotification(method, raw) { const p = raw as { turn?: { id: string; status: string } }; if (method === "turn/completed" && p.turn?.id === turnId && p.turn.status === "interrupted") interrupted = true; } });
  assert(await owner.connect());
  host = await startHost({ home: join(home, "host"), env, version: "shared-check", iceServers: false, discoveryIntervalMs: 0,
    drivers: paths => [new CodexDriver({ command: cmd, socketPath: paths.codexSocket, env, hostVersion: "check", desktopBusPath: false })] });
  const { thread } = await owner.request<{thread: {id: string}}>("thread/start", { cwd: home });
  const sessionId = `codex:${thread.id}`;
  const { turn } = await owner.request<{turn: {id: string}}>("turn/start", { threadId: thread.id, input: [{ type: "text", text: "hold", text_elements: [] }] });
  turnId = turn.id;
  await host.hub.refreshDiscovery();
  client = await connectHost(host.paths.hostSocket);
  await client.call("sessions.subscribe", { sessionId, fromSeq: 0 });
  const { delivery } = await client.call("sessions.prompt", { sessionId, whenBusy: "steer", clientMessageId: "first", content: [{ type: "text", text: "change direction now" }] });
  assert.equal(delivery, "steered");
  const queued = await client.call("sessions.prompt", { sessionId, whenBusy: "queue", clientMessageId: "second", content: [{ type: "text", text: "later" }] });
  assert.equal(queued.delivery, "queued");
  await client.call("sessions.cancel", { sessionId });
  const deadline = Date.now() + 10_000;
  while (!interrupted && Date.now() < deadline) await new Promise(r => setTimeout(r, 75));
  assert(interrupted, "original owner did not receive interruption of the same turn");
  console.log("PASS: indexed external thread, immediate steer, ordinary queue, original owner received same-turn interrupt");
} finally {
  client?.close(); await host?.stop(); owner?.close();
  try { execFileSync(cmd, ["app-server", "daemon", "stop"], { env, timeout: 30_000, stdio: "pipe" }); } finally {
    api.closeAllConnections(); api.close(); rmSync(home, { recursive: true, force: true });
  }
}
