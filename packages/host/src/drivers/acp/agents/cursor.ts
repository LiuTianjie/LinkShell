import { z } from "zod";
import type { AcpAgentAdapter } from "../adapter.js";
import { invalidQuestion, questionUpdate, requireUnique, type AcpQuestionMapper } from "../questions.js";

const questionSchema = z.object({
  toolCallId: z.string().min(1), title: z.string().optional(),
  questions: z.array(z.object({
    id: z.string().min(1), prompt: z.string().min(1), allowMultiple: z.boolean().optional(),
    options: z.array(z.object({ id: z.string().min(1), label: z.string().min(1) })).min(1),
  })).min(1),
});

/** Cursor's `cursor/ask_question`: questions with options, answered by option id. */
export function cursorQuestion(method: string, params: unknown): AcpQuestionMapper | undefined {
  if (method !== "cursor/ask_question" && method !== "_cursor/ask_question") return undefined;
  return (requestId) => {
    const parsed = questionSchema.safeParse(params);
    if (!parsed.success) throw invalidQuestion();
    const request = parsed.data;
    requireUnique(request.questions.map((question) => question.id));
    for (const question of request.questions) requireUnique(question.options.map((option) => option.id));
    return {
      update: questionUpdate(requestId, request.title ?? "Cursor 有问题需要你回答", request.questions.map((question) => ({
        id: question.id, text: question.prompt, kind: question.allowMultiple ? "choices" : "choice",
        options: question.options.map((option) => ({ value: option.id, label: option.label })),
      })), request.toolCallId),
      answer: (answers) => ({ outcome: { outcome: "answered", answers: answers.filter((answer) => answer.values.length).map((answer) => ({ questionId: answer.id, selectedOptionIds: answer.values })) } }),
      respond: (optionId) => ({ outcome: { outcome: optionId === "cancel" ? "cancelled" : "skipped" } }),
    };
  };
}

export const cursorAdapter = (): AcpAgentAdapter => ({
  question: cursorQuestion,
  // Cursor's documented question request carries a toolCallId and no sessionId.
  questionsOmitSession: true,
});
