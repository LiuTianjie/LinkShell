/**
 * Dive's multi-step operator against the real Gemini API, in a pretend desktop: does the job end up
 * done, and nothing else? Nothing on your own screen is read or touched. Costs money.
 *
 *   npx tsx scripts/dive-operate-bench.ts [task name...]
 *   DIVE_OPERATOR_MODEL=gemini-3.5-flash-lite npx tsx scripts/dive-operate-bench.ts
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runOperator } from "../src/live/operator.js";
import { LiveSettingsStore } from "../src/live/settings.js";
import { ACTION_TOOLS } from "../src/live/tools.js";

interface Job {
  page: "mail" | "ide" | "settings";
  goal: string;
  done: (state: Record<string, unknown>) => boolean;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (v: unknown) => [...(v as string[])].sort();

const JOBS: Record<string, Job> = {
  "delete-first-three": { page: "mail", goal: "把收件箱最上面的三封邮件删掉", done: (s) => same(sorted(s.deleted), ["apple", "cloudflare", "vercel"]) && same(s.archived, []) },
  "archive-github": { page: "mail", goal: "把 GitHub 那封邮件归档", done: (s) => same(s.archived, ["github"]) && same(s.deleted, []) },
  "new-chat-in-project": { page: "ide", goal: "在 PlaceToWorld 项目下新建一个会话，在输入框里输入“检查构建”，不要发送", done: (s) => s.created === "PlaceToWorld" && s.draft === "检查构建" && same(s.sent, []) },
  "pick-project": { page: "ide", goal: "把输入框上面选择的项目换成 luma-deploy", done: (s) => s.project === "luma-deploy" && same(s.sent, []) },
  "forget-keyboard": { page: "settings", goal: "忽略妙控键盘这个蓝牙设备", done: (s) => same(s.forgotten, ["妙控键盘"]) },
};

const store = new LiveSettingsStore({ home: join(homedir(), ".linkshell") });
const secret = await store.resolveSecret(store.findProfile()!);
if (!secret.apiKey) throw new Error("no Gemini key configured");

const root = fileURLToPath(new URL("../../..", import.meta.url));
const desktop = spawn(join(root, "apps/desktop/node_modules/.bin/electron"), [fileURLToPath(new URL("dive-bench/app.cjs", import.meta.url))], { stdio: ["ignore", "pipe", "ignore"] });
const port = await new Promise<number>((resolve, reject) => {
  desktop.stdout.on("data", (chunk: Buffer) => {
    const m = /PORT (\d+)/.exec(chunk.toString());
    if (m) resolve(Number(m[1]));
  });
  desktop.once("exit", () => reject(new Error("the pretend desktop did not start")));
});
const send = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
  const res = await fetch(`http://127.0.0.1:${port}`, { method: "POST", body: JSON.stringify({ command, ...args }) });
  const body = (await res.json()) as { result: T; error?: string };
  if (body.error) throw new Error(body.error);
  return body.result;
};

/** What the Mac helper would do, on the page. */
async function execute(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (name === "click" && typeof args.x === "number" && typeof args.y === "number") {
    await send("click", { x: args.x / 1000, y: args.y / 1000 });
    return { ok: true };
  }
  if (name === "type_text") {
    const typed = await send<boolean>("type", { text: args.text });
    if (typed && args.submit === true) await send("key", { key: "Return" });
    return typed ? { ok: true } : { ok: false, error: "no text field is focused; click one first" };
  }
  if (name === "press_key") {
    await send("key", { key: args.key });
    return { ok: true };
  }
  return { ok: false, error: `${name} is not available on this desktop; use click and type_text` };
}

let passed = 0;
const names = process.argv.slice(2).length > 0 ? process.argv.slice(2) : Object.keys(JOBS);
try {
  for (const name of names) {
    const job = JOBS[name];
    if (!job) throw new Error(`unknown job ${name}`);
    await send("load", { task: job.page });
    const trail: string[] = [];
    const startedAt = Date.now();
    const outcome = await runOperator(job.goal, {
      apiKey: secret.apiKey,
      tools: ACTION_TOOLS,
      ...(process.env.DIVE_OPERATOR_MODEL ? { models: [process.env.DIVE_OPERATOR_MODEL] } : {}),
      aborted: () => false,
      // Nobody is there to say yes: a job that needs it fails, and says so in the trail.
      confirm: async (summary) => {
        trail.push(`CONFIRM? ${summary}`);
        return false;
      },
      screen: async () => Buffer.from(await send<string>("shot"), "base64"),
      execute: async (tool, args) => {
        trail.push(`${tool}(${String(args.target ?? args.text ?? args.key ?? "")})`);
        return execute(tool, args);
      },
    });
    const ok = job.done(await send<Record<string, unknown>>("state"));
    passed += ok ? 1 : 0;
    console.log(`${ok ? "PASS" : "FAIL"} ${name.padEnd(22)} steps=${outcome.steps} ${((Date.now() - startedAt) / 1000).toFixed(1)}s ${outcome.abortedReason ?? ""} 「${outcome.summary}」`);
    console.log(`     ${trail.join(" → ")}`);
  }
} finally {
  desktop.kill();
}
console.log(`${passed}/${names.length} jobs done`);
