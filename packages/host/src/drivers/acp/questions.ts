import { z } from "zod";
import { RpcError, type Question, type QuestionAnswer, type SessionUpdate } from "@linkshell/wire";
import { QUESTION_OPTIONS, formContent, formQuestions } from "../../questions.js";

type PermissionUpdate = Extract<SessionUpdate, { sessionUpdate: "ls_permission" }>;
export interface AcpQuestionRequest {
  update: PermissionUpdate;
  answer(answers: QuestionAnswer[]): unknown;
  respond(optionId: string): unknown;
}

/**
 * Shows a request already recognised as a question. Recognising is cheap and
 * comes first; the request's shape is only checked here, once the session it
 * belongs to is known. The UI gets one question model; only the mapper knows
 * the agent's response format.
 */
export type AcpQuestionMapper = (requestId: string) => AcpQuestionRequest;

export const invalidQuestion = () => new RpcError(-32602, "Agent 的提问格式不受支持，未提交任何回答");

export function requireUnique(values: string[]): void {
  if (new Set(values).size !== values.length) throw invalidQuestion();
}

export function questionUpdate(requestId: string, title: string, questions: Question[], toolCallId?: string, detail?: string): PermissionUpdate {
  return { sessionUpdate: "ls_permission", requestId, title, questions, toolCallId, detail, options: QUESTION_OPTIONS };
}

const urlSchema = z.object({ mode: z.literal("url"), message: z.string(), elicitationId: z.string(), url: z.url(), toolCallId: z.string().nullish(), serverName: z.string().nullish() });
const formSchema = z.object({ mode: z.literal("form"), message: z.string().nullish(), requestedSchema: z.unknown().optional(), toolCallId: z.string().nullish(), serverName: z.string().nullish() });

/** ACP's own `elicitation/create`: a page to open, or a form to fill in. */
export function elicitationQuestion(method: string, params: unknown): AcpQuestionMapper | undefined {
  if (method !== "elicitation/create") return undefined;
  return (requestId) => {
    const url = urlSchema.safeParse(params);
    if (!url.success) return formQuestion(params, requestId);
    if (!["https:", "http:"].includes(new URL(url.data.url).protocol)) throw invalidQuestion();
    return {
      update: {
        sessionUpdate: "ls_permission",
        requestId,
        title: url.data.message,
        ...(url.data.toolCallId ? { toolCallId: url.data.toolCallId } : {}),
        ...(url.data.serverName ? { detail: `来自 MCP 服务 ${url.data.serverName}` } : {}),
        url: { url: url.data.url, elicitationId: url.data.elicitationId },
        options: [
          { optionId: "accept", name: "打开授权页面", kind: "allow_once" },
          { optionId: "decline", name: "拒绝", kind: "reject_once" },
          { optionId: "cancel", name: "取消", kind: "reject_once" },
        ],
      },
      answer: () => { throw invalidQuestion(); },
      respond: (optionId) => ({ action: optionId === "accept" ? "accept" : optionId === "cancel" ? "cancel" : "decline" }),
    };
  };
}

/** A form elicitation. `responseKey`: the field the agent reads what the user did from (ACP's is `action`). */
export function formQuestion(params: unknown, requestId: string, responseKey: "action" | "outcome" = "action"): AcpQuestionRequest {
  const parsed = formSchema.safeParse(params);
  if (!parsed.success) throw invalidQuestion();
  const request = parsed.data;
  const message = request.message ?? undefined;
  const toolCallId = request.toolCallId ?? undefined;
  const serverName = request.serverName ?? undefined;
  const form = formQuestions(request.requestedSchema, message);
  if (!form) throw invalidQuestion();
  const outcome = (action: string, content?: unknown) => ({ [responseKey]: action, ...(content === undefined ? {} : { content }) });
  return {
    update: questionUpdate(requestId, message ?? form.questions[0]!.text, form.questions, toolCallId, serverName ? `来自 MCP 服务 ${serverName}` : undefined),
    answer: (answers) => outcome("accept", formContent(form, answers)),
    respond: (optionId) => outcome(optionId === "cancel" ? "cancel" : "decline"),
  };
}
