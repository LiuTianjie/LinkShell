import { z } from "zod";
import { invalidQuestion, questionUpdate, requireUnique, type AcpQuestionMapper } from "./questions.js";

const interactionSchema = z.object({
  sessionId: z.string().optional(),
  toolCall: z.object({
    toolCallId: z.string().min(1),
    title: z.string().optional(),
  }),
  options: z.array(z.object({
    optionId: z.string().min(1),
    name: z.string().min(1),
    kind: z.string().optional(),
  })).min(1),
});

/**
 * Antigravity (the desktop app and `agy` alike) asks the user a question as a
 * permission request for a tool call named `interaction_…`: its options are
 * the answers, not ways to allow or refuse something.
 */
export function antigravityInteraction(method: string, params: unknown): AcpQuestionMapper | undefined {
  if (method !== "session/request_permission") return undefined;
  const toolCallId = (params as { toolCall?: { toolCallId?: unknown } } | undefined)?.toolCall?.toolCallId;
  if (typeof toolCallId !== "string" || !toolCallId.startsWith("interaction_")) return undefined;
  return (requestId) => {
    const parsed = interactionSchema.safeParse(params);
    if (!parsed.success) throw invalidQuestion();
    const request = parsed.data;
    requireUnique(request.options.map((option) => option.optionId));
    const prompt = request.toolCall.title?.trim() || "Antigravity 有问题需要你回答";
    return {
      update: questionUpdate(requestId, "Antigravity 有问题需要你回答", [{
        id: request.toolCall.toolCallId,
        header: "提问",
        text: prompt,
        kind: "choice",
        options: request.options.map((option) => ({
          value: option.optionId,
          label: option.name,
        })),
      }], request.toolCall.toolCallId),
      answer: (answers) => {
        const picked = answers.find((entry) => entry.id === request.toolCall.toolCallId)?.values[0]
          ?? answers[0]?.values[0];
        if (!picked || !request.options.some((option) => option.optionId === picked)) throw invalidQuestion();
        return { outcome: { outcome: "selected", optionId: picked } };
      },
      respond: (optionId) => {
        if (request.options.some((option) => option.optionId === optionId)) {
          return { outcome: { outcome: "selected", optionId } };
        }
        return { outcome: { outcome: "cancelled" } };
      },
    };
  };
}
