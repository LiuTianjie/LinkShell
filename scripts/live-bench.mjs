#!/usr/bin/env node
/**
 * Standalone empirical latency benchmark for LinkShell Live (`models/gemini-4-live`).
 * Reads API key silently from `GEMINI_API_KEY` or `~/.linkshell/live-gemini.key`.
 * NEVER prints or logs the API key!
 *
 * Usage:
 *   node scripts/live-bench.mjs [models/gemini-4-live]
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { createRequire } from "node:module";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const WebSocket = require("../packages/host/node_modules/ws");

const execFileAsync = promisify(execFile);
const MODEL = process.argv[2] || "models/gemini-4-live";
const WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

function loadKey() {
  if (process.env.GEMINI_API_KEY?.trim()) return process.env.GEMINI_API_KEY.trim();
  const home = process.env.LINKSHELL_HOME || join(homedir(), ".linkshell");
  const keyFile = join(home, "live-gemini.key");
  if (existsSync(keyFile)) {
    const raw = readFileSync(keyFile, "utf8").trim();
    if (raw) return raw;
  }
  return undefined;
}

async function detectProxy() {
  const fromEnv =
    process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy;
  if (fromEnv) {
    const u = new URL(fromEnv.includes("://") ? fromEnv : `http://${fromEnv}`);
    return { host: u.hostname, port: Number(u.port || 7890) };
  }
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("/usr/sbin/scutil", ["--proxy"], { timeout: 1500 });
      const get = (k) => new RegExp(`${k}\\s*:\\s*(.+)`).exec(stdout)?.[1]?.trim();
      if (get("HTTPSEnable") === "1" && get("HTTPSProxy") && get("HTTPSPort")) {
        return { host: get("HTTPSProxy"), port: Number(get("HTTPSPort")) };
      }
      if (get("HTTPEnable") === "1" && get("HTTPProxy") && get("HTTPPort")) {
        return { host: get("HTTPProxy"), port: Number(get("HTTPPort")) };
      }
    } catch {}
  }
  return undefined;
}

class HttpsConnectAgent extends https.Agent {
  constructor(proxy) {
    super({ keepAlive: false });
    this.proxy = proxy;
  }
  createConnection(options, cb) {
    const host = String(options.hostname || options.host || "").replace(/:\d+$/, "");
    const port = Number(options.port || 443);
    const servername = options.servername || host;
    const raw = net.connect({ host: this.proxy.host, port: this.proxy.port });
    let buf = "";
    const onData = (chunk) => {
      buf += chunk.toString("latin1");
      if (!buf.includes("\r\n\r\n")) return;
      raw.removeListener("data", onData);
      const status = buf.slice(0, buf.indexOf("\r\n"));
      if (!/^HTTP\/1\.[01]\s+2\d\d\b/i.test(status)) {
        raw.destroy();
        return cb(new Error(`proxy CONNECT failed: ${status}`));
      }
      const sock = tls.connect({ socket: raw, servername, ALPNProtocols: ["http/1.1"] });
      cb(null, sock);
    };
    raw.on("error", (err) => cb(err));
    raw.on("data", onData);
    raw.once("connect", () => raw.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`));
    return undefined;
  }
}

// Minimal valid 1x1 JPEG for deterministic multimodal wire benchmark.
const TINY_JPEG_B64 =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

async function main() {
  const apiKey = loadKey();
  if (!apiKey) {
    console.error("ERROR: No GEMINI_API_KEY env or ~/.linkshell/live-gemini.key found.");
    process.exit(1);
  }
  const proxy = await detectProxy();
  console.log(`[bench] model=${MODEL} proxy=${proxy ? `${proxy.host}:${proxy.port}` : "direct"} key=present`);

  const t0 = performance.now();
  const ws = new WebSocket(`${WS_BASE}?key=${encodeURIComponent(apiKey)}`, {
    agent: proxy ? new HttpsConnectAgent(proxy) : undefined,
    perMessageDeflate: false,
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), 25_000);
    let tPrompt = 0;
    let firstToolMs = null;
    let firstAudioMs = null;
    let firstTextMs = null;
    let setupMs = null;
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      console.log(
        JSON.stringify(
          { model: MODEL, setupMs, firstToolMs, firstAudioMs, firstTextMs },
          null,
          2,
        ),
      );
      if (err) reject(err);
      else resolve();
    };

    ws.once("error", finish);
    ws.once("close", (code, reason) => {
      if (!done) finish(new Error(`WS closed early: ${code} ${reason?.toString() || ""}`));
    });
    ws.once("open", () => {
      ws.send(
        JSON.stringify({
          setup: {
            model: MODEL,
            generationConfig: { responseModalities: ["AUDIO"], mediaResolution: "MEDIA_RESOLUTION_MEDIUM" },
            systemInstruction: {
              parts: [{ text: "When asked to click Run, immediately call ax_click with id='e1' and say 'Done'." }],
            },
            tools: [
              {
                functionDeclarations: [
                  {
                    name: "ax_click",
                    description: "Click an AX element by id.",
                    behavior: "NON_BLOCKING",
                    parameters: { type: "OBJECT", properties: { id: { type: "STRING" } }, required: ["id"] },
                  },
                ],
              },
            ],
            contextWindowCompression: { triggerTokens: "24000", slidingWindow: { targetTokens: "12000" } },
            sessionResumption: {},
          },
        }),
      );
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.setupComplete && setupMs === null) {
        setupMs = Math.round(performance.now() - t0);
        // Pre-warm KV cache with 1 frame + compact AX snapshot, then send prompt.
        ws.send(JSON.stringify({ realtimeInput: { video: { mimeType: "image/jpeg", data: TINY_JPEG_B64 } } }));
        ws.send(
          JSON.stringify({
            clientContent: {
              turns: [{ role: "user", parts: [{ text: '[AX#1 app=com.apple.dt.Xcode win="LinkShell"]\ne1 btn "Run" [0.11,0.06,0.03,0.03] ax=press' }] }],
              turnComplete: false,
            },
          }),
        );
        tPrompt = performance.now();
        ws.send(
          JSON.stringify({
            clientContent: { turns: [{ role: "user", parts: [{ text: "Click Run now." }] }], turnComplete: true },
          }),
        );
        return;
      }
      if (msg.toolCall?.functionCalls?.length && firstToolMs === null) {
        firstToolMs = Math.round(performance.now() - tPrompt);
        const fc = msg.toolCall.functionCalls[0];
        console.log(`[bench] toolCall name=${fc.name} args=${JSON.stringify(fc.args)} latency=${firstToolMs}ms`);
        ws.send(
          JSON.stringify({
            toolResponse: {
              functionResponses: [{ id: fc.id, name: fc.name, response: { result: { ok: true }, scheduling: "WHEN_IDLE" } }],
            },
          }),
        );
      }
      const parts = msg.serverContent?.modelTurn?.parts || [];
      for (const p of parts) {
        if (p.inlineData?.mimeType?.startsWith("audio/pcm") && firstAudioMs === null) {
          firstAudioMs = Math.round(performance.now() - tPrompt);
        } else if (p.text && firstTextMs === null) {
          firstTextMs = Math.round(performance.now() - tPrompt);
        }
      }
      if (msg.serverContent?.turnComplete && (firstToolMs !== null || firstAudioMs !== null)) {
        finish();
      }
    });
  });
}

main().catch((err) => {
  console.error("[bench] FAILED:", err.message);
  process.exit(1);
});
