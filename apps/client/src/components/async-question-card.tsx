import type { AsyncQuestion } from "@linkshell/wire";
import { useActions } from "@/lib/client";
import { useLocale } from "@/lib/locale";
import { QuestionCard } from "./question-card";

/** Async questions stay within reach while the conversation keeps moving. */
export function AsyncQuestionCard({ sessionId, questions, agentName, disabled }: {
  sessionId: string;
  questions: AsyncQuestion[];
  agentName: string;
  disabled: boolean;
}) {
  const actions = useActions();
  const { pick } = useLocale();
  const question = questions[0];
  if (!question) return null;
  return <QuestionCard
    key={question.id}
    sessionId={sessionId}
    contained
    request={{
      requestId: `async:${question.id}`,
      title: question.title,
      detail: pick({ zh: "回答会立即发送到当前会话", en: "Your answer is sent to this session right away", ja: "回答はすぐにこのセッションへ送信されます" }),
      ts: 0,
      options: [{ optionId: "skip", name: pick({ zh: "跳过", en: "Skip", ja: "スキップ" }), kind: "reject_once" }],
      questions: [{
        id: question.id, text: question.title,
        kind: question.options.length ? "choice" : "text",
        options: question.options.length ? question.options.map((option) => ({ value: option, label: option })) : undefined,
        other: question.options.length > 0,
        required: true,
      }],
    }}
    count={questions.length}
    agentName={agentName}
    disabled={disabled}
    onAnswer={async (_requestId, answers) => {
      const answer = answers[0];
      if (!answer) return;
      await actions.answerAsync(sessionId, question, [...answer.values, ...(answer.other ? [answer.other] : [])].join("\n"));
    }}
    onChoose={() => actions.answerAsync(sessionId, question, "")}
  />;
}
