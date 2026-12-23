import { answeredQuestions, type AsyncQuestion } from "@linkshell/wire";
import { asyncQuestions } from "./mapper.js";
import { readRolloutTail, resolveRollout, type RolloutFile, type RolloutTail } from "./rollout-file.js";

export interface CodexAttention { running: boolean; questions: AsyncQuestion[] }

/**
 * Read only the current turn, so list badges work without taking ownership of the thread.
 * `rollout`: the path Codex reports, or the file found for it. Undefined is "can't say" (no
 * file, a compressed one this Node can't read, no turn boundary within `limit`): never that
 * the thread is idle or has nothing pending.
 */
export async function rolloutAttention(rollout: string | RolloutFile, chunk = 256 * 1024, limit = 16 * 1024 * 1024): Promise<CodexAttention | undefined> {
  const file = typeof rollout === "string" ? resolveRollout(rollout) : rollout;
  return file && readRolloutTail(file, limit, (tail) => attentionIn(tail, chunk, limit));
}

function attentionIn(tail: RolloutTail, chunk: number, limit: number): CodexAttention | undefined {
  const size = tail.size;
  let end = size;
  let prefix = Buffer.alloc(0);
  const questions: AsyncQuestion[] = [];
  const answered = new Set<string>();
  while (end > 0 && size - end < limit) {
    const start = Math.max(0, end - Math.min(chunk, limit - (size - end)));
    let data = Buffer.concat([tail.read(start, end), prefix]);
    // A writer may still be appending the last record.
    if (end === size) data = data.subarray(0, data.lastIndexOf(10) + 1);
    end = start;
    const first = start === 0 ? 0 : data.indexOf(10) + 1;
    if (first === 0 && start > 0) { prefix = data; continue; }
    const lines = data.subarray(first).toString("utf8").split("\n");
    prefix = data.subarray(0, first);
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index]!;
      if (!line.includes('"task_') && !line.includes('"turn_aborted"') && !line.includes("request_user_input_async") && !line.includes("send_user_message_question_reply")) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const payload = entry.payload;
      if (!payload || typeof payload !== "object") continue;
      if (entry.type === "event_msg" && (payload.type === "task_complete" || payload.type === "turn_aborted")) return { running: false, questions: [] };
      if (entry.type === "event_msg" && payload.type === "task_started") {
        return { running: true, questions: questions.filter((question) => !answered.has(question.id)) };
      }
      if (entry.type !== "response_item") continue;
      if (payload.type === "function_call" && typeof payload.name === "string" && /(?:^|\.)request_user_input_async$/.test(payload.name)) {
        try {
          const args = JSON.parse(payload.arguments);
          questions.unshift(...(asyncQuestions({ id: payload.call_id, delivery: "async", questions: args.questions }) ?? []));
        } catch { /* Incomplete arguments cannot make an actionable question. */ }
      }
      if (payload.type === "message" && payload.role === "user" && Array.isArray(payload.content)) {
        for (const block of payload.content) {
          if (typeof block?.text === "string") for (const [id] of answeredQuestions(block.text)) answered.add(id);
        }
      }
    }
  }
  // Unknown is not idle: do not clear a known pending question on a bounded read.
  return undefined;
}
