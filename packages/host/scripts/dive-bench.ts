/**
 * Dive grounding benchmark against the real Gemini API: how often does a click land on the
 * control the user asked for? Synthetic scenes only; no screen of yours is sent.
 *
 *   apps/desktop/node_modules/.bin/electron packages/host/scripts/dive-bench/render.cjs /tmp/dive-bench
 *   npx tsx scripts/dive-bench.ts /tmp/dive-bench dive live:clean ground:gemini-3.8-flash:low
 *
 * `dive` is the product path (voice model, then Dive's own click code and grounder, no AX tree);
 * `live:` is the voice model alone; `ground:` is one pointing model alone.
 *
 * The key is the one Dive itself uses (Keychain, GEMINI_API_KEY or ~/.linkshell). Costs money.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildGeminiSetupMessage } from "../src/live/adapters/gemini-live.js";
import { openProxiedWebSocket } from "../src/live/adapters/ws-connect.js";
import { resolveLiveEnginePolicy } from "../src/live/adapters/engine-strategy.js";
import type { GeminiThinkingLevel } from "../src/live/adapters/types.js";
import { AxDeltaEncoder } from "../src/live/ax-delta.js";
import { Grounder } from "../src/live/grounder.js";
import { LiveActionGuard } from "../src/live/guard.js";
import { LiveSettingsStore } from "../src/live/settings.js";
import { ACTION_TOOLS, executeLiveTool, type LiveToolContext } from "../src/live/tools.js";

interface Target {
  scene: string;
  id: string;
  ask: string;
  /** [x, y, w, h] in 0..1 */
  rect: [number, number, number, number];
}

interface Trial {
  condition: string;
  target: string;
  hit: boolean;
  outcome: "point" | "text-only" | "no-call" | "error";
  errPx?: number;
  ms: number;
  detail?: string;
}

const W = 1600;
const H = 900;
const [dir, ...conditions] = process.argv.slice(2);
if (!dir || conditions.length === 0) throw new Error("usage: dive-bench.ts <framesDir> <condition...>");

const manifest = JSON.parse(readFileSync(join(dir, "targets.json"), "utf8")) as Record<string, Omit<Target, "scene">[]>;
const perScene = Number(process.env.DIVE_BENCH_PER_SCENE ?? 14);
const targets: Target[] = Object.entries(manifest).flatMap(([scene, list]) => {
  // Evenly spread over the scene so rows, toolbars and corners are all sampled, the same way each run.
  const step = Math.max(1, list.length / perScene);
  return Array.from({ length: Math.min(perScene, list.length) }, (_, i) => ({ scene, ...list[Math.floor(i * step)]! }));
});

const store = new LiveSettingsStore({ home: join(homedir(), ".linkshell") });
const secret = await store.resolveSecret(store.findProfile()!);
if (!secret.apiKey) throw new Error("no Gemini key configured");
const apiKey = secret.apiKey;

const frame = (scene: string, ruler: boolean) => readFileSync(join(dir, `${scene}${ruler ? "-ruler" : ""}.jpg`)).toString("base64");

function score(t: Target, x: number, y: number): { hit: boolean; errPx: number } {
  const [rx, ry, rw, rh] = t.rect;
  const tolX = 2 / W;
  const tolY = 2 / H;
  const hit = x >= rx - tolX && x <= rx + rw + tolX && y >= ry - tolY && y <= ry + rh + tolY;
  return { hit, errPx: Math.round(Math.hypot((x - rx - rw / 2) * W, (y - ry - rh / 2) * H)) };
}

/** `live:<ruler|clean>[:thinking][:model]` — a frame as Dive streams it, then the request as realtime input. */
async function liveTrial(condition: string, t: Target, onClick?: (args: Record<string, unknown>) => Promise<Omit<Trial, "condition" | "target" | "ms">>): Promise<Trial> {
  const [, variant, thinking, model] = condition.split(":");
  const options = {
    apiKey,
    model: model || "models/gemini-4-live",
    ...(thinking ? { thinkingLevel: thinking.toUpperCase() as GeminiThinkingLevel } : {}),
    systemInstruction: resolveLiveEnginePolicy({ provider: "gemini-live", model: "" }).systemPrompt,
    tools: ACTION_TOOLS,
  };
  const url = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${apiKey}`;
  const ws = await openProxiedWebSocket(url, {});
  let sentAt = 0;
  let said = "";
  // Set once a click is being executed, so the turn ending meanwhile doesn't decide the trial.
  let executing = false;
  return new Promise<Trial>((resolve) => {
    const done = (r: Omit<Trial, "condition" | "target" | "ms">) => {
      clearTimeout(timer);
      ws.close();
      resolve({ condition, target: `${t.scene}/${t.id}`, ms: sentAt ? Date.now() - sentAt : 0, ...r });
    };
    const timer = setTimeout(() => done({ hit: false, outcome: "no-call", detail: "timeout" }), 20_000);
    const send = () => ws.send(JSON.stringify(buildGeminiSetupMessage(options)));
    if (ws.readyState === 1) send();
    else ws.once("open", send);
    ws.on("error", (e) => done({ hit: false, outcome: "error", detail: e.message.replaceAll(apiKey, "***") }));
    ws.on("close", (code, reason) => !executing && done({ hit: false, outcome: "error", detail: `${code} ${reason.toString().slice(0, 120)}` }));
    ws.on("message", async (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.setupComplete) {
        ws.send(JSON.stringify({ realtimeInput: { video: { mimeType: "image/jpeg", data: frame(t.scene, variant === "ruler") } } }));
        await new Promise((r) => setTimeout(r, 900));
        sentAt = Date.now();
        ws.send(JSON.stringify({ realtimeInput: { text: t.ask } }));
        return;
      }
      if (executing) return;
      said += msg.serverContent?.outputTranscription?.text ?? "";
      const call = msg.toolCall?.functionCalls?.find((c: { name: string }) => /click|pointer_action/.test(c.name));
      if (call) {
        const a = call.args ?? {};
        if (onClick && call.name === "click") {
          clearTimeout(timer);
          executing = true;
          done(await onClick(a).catch((e: Error) => ({ hit: false, outcome: "error" as const, detail: e.message })));
          return;
        }
        const px = a.x ?? a.near?.[0];
        const py = a.y ?? a.near?.[1];
        if (typeof px === "number" && typeof py === "number") {
          const s = score(t, px / 1000, py / 1000);
          done({ ...s, outcome: "point", detail: JSON.stringify(a) });
        } else {
          done({ hit: false, outcome: "text-only", detail: JSON.stringify(a) });
        }
        return;
      }
      if (msg.toolCall) done({ hit: false, outcome: "no-call", detail: JSON.stringify(msg.toolCall).slice(0, 160) });
      else if (msg.serverContent?.turnComplete) done({ hit: false, outcome: "no-call", detail: `said: ${said.slice(0, 120)}` });
    });
  });
}

/** `ground:<model>[:thinking]` — one still picture to a generateContent model that answers with a point. */
async function groundTrial(condition: string, t: Target): Promise<Trial> {
  const [, model, thinking] = condition.split(":");
  const startedAt = Date.now();
  const base = { condition, target: `${t.scene}/${t.id}` };
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: "image/jpeg", data: frame(t.scene, false) } },
            {
              text: `This is a screenshot of a Mac. The user said: "${t.ask}". Point at the exact control to click. Answer with JSON {"point":[y,x]} on a 0-1000 grid.`,
            },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
        mediaResolution: "MEDIA_RESOLUTION_HIGH",
        ...(thinking ? { thinkingConfig: { thinkingLevel: thinking } } : {}),
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json()) as { error?: { message: string }; candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
  const ms = Date.now() - startedAt;
  const text = body.candidates?.[0]?.content?.parts?.filter((p) => !p.thought).map((p) => p.text ?? "").join("") ?? "";
  const m = /\[\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\]/.exec(text);
  if (!m) return { ...base, ms, hit: false, outcome: "error", detail: (body.error?.message ?? text).slice(0, 160) };
  return { ...base, ms, ...score(t, Number(m[2]) / 1000, Number(m[1]) / 1000), outcome: "point", detail: text.slice(0, 80) };
}

const grounder = new Grounder();

/** The product path: whatever `click` the voice model emits goes through Dive's own execution code. */
async function diveTrial(condition: string, t: Target): Promise<Trial> {
  return liveTrial(condition, t, async (args) => {
    let clicked: [number, number] | undefined;
    const ctx: LiveToolContext = {
      mode: () => "copilot",
      epoch: () => 0,
      axDelta: new AxDeltaEncoder(),
      guard: new LiveActionGuard(1, "gemini-live", "bench"),
      execActions: async (actions, epoch) => {
        for (const a of actions) if (a.kind === "click") clicked = [a.x, a.y];
        return { ok: true, completed: actions.length, epoch };
      },
      clickText: async () => ({ ok: false, completed: 0, epoch: 0 }),
      requestRoi: async () => true,
      setOverlay: () => {},
      awaitConfirm: async () => true,
      onActionTranscript: () => {},
      ground: (target, hint) => grounder.locate({ apiKey, jpeg: Buffer.from(frame(t.scene, false), "base64"), target, ...(hint ? { hint } : {}) }),
    };
    await executeLiveTool({ id: "bench", name: "click", args }, ctx);
    const detail = JSON.stringify(args);
    return clicked ? { ...score(t, clicked[0], clicked[1]), outcome: "point" as const, detail } : { hit: false, outcome: "no-call" as const, detail };
  });
}

const all: Trial[] = [];
for (const condition of conditions) {
  const run = condition === "dive" ? diveTrial : condition.startsWith("live:") ? liveTrial : groundTrial;
  const queue = [...targets];
  const results: Trial[] = [];
  await Promise.all(
    Array.from({ length: Number(process.env.DIVE_BENCH_CONCURRENCY ?? 2) }, async () => {
      for (let t = queue.shift(); t; t = queue.shift()) {
        results.push(
          await run(condition, t).catch((e: Error) => ({ condition, target: `${t!.scene}/${t!.id}`, hit: false, outcome: "error" as const, ms: 0, detail: e.message.replaceAll(apiKey, "***").slice(0, 160) })),
        );
      }
    }),
  );
  all.push(...results);
  const points = results.filter((r) => r.outcome === "point");
  const ms = results.filter((r) => r.outcome !== "error").map((r) => r.ms).sort((a, b) => a - b);
  const err = points.map((r) => r.errPx!).sort((a, b) => a - b);
  const count = (o: Trial["outcome"]) => results.filter((r) => r.outcome === o).length;
  console.log(
    `${condition.padEnd(44)} n=${results.length} hit=${((100 * results.filter((r) => r.hit).length) / results.length).toFixed(0)}% ` +
      `pointHit=${points.length ? ((100 * points.filter((r) => r.hit).length) / points.length).toFixed(0) : "-"}% (point=${points.length} text=${count("text-only")} none=${count("no-call")} err=${count("error")}) ` +
      `medErrPx=${err[err.length >> 1] ?? "-"} p50=${ms[ms.length >> 1] ?? "-"}ms p90=${ms[Math.floor(ms.length * 0.9)] ?? "-"}ms`,
  );
  const firstError = results.find((r) => r.outcome === "error");
  if (firstError) console.log(`  first error: ${firstError.detail}`);
}
writeFileSync(join(dir, `results-${Date.now()}.json`), JSON.stringify(all, null, 1));
