import { describe, expect, it, vi } from "vitest";
import { OPERATOR_MODELS, OPERATOR_TOOL_NAMES, runOperator, unaskedStep, type OperatorDeps } from "../src/live/operator.js";
import { ACTION_TOOLS } from "../src/live/tools.js";

type Call = [name: string, args?: Record<string, unknown>];
interface Sent {
  contents: { parts: { inlineData?: { data: string }; functionResponse?: object; thoughtSignature?: string }[] }[];
  tools: { functionDeclarations: { name: string }[] }[];
}
const turn = (...calls: Call[]) => ({
  status: 200,
  body: JSON.stringify({ candidates: [{ content: { parts: calls.map(([name, args], i) => ({ functionCall: { name, args, id: `f${i}` }, thoughtSignature: "sig" })) } }] }),
});

function deps(replies: { status: number; body: string }[], overrides: Partial<OperatorDeps> = {}) {
  const sent: { url: string; body: Sent }[] = [];
  let shot = 0;
  const execute = vi.fn<OperatorDeps["execute"]>(async () => ({ ok: true }));
  const d: OperatorDeps = {
    apiKey: "k",
    screen: async () => Buffer.from([++shot]),
    execute,
    aborted: () => false,
    confirm: async () => true,
    tools: ACTION_TOOLS,
    request: async (url, options) => {
      sent.push({ url, body: JSON.parse(String(options?.body)) });
      return replies.shift() ?? turn(["finish", { success: true, summary: "完成" }]);
    },
    ...overrides,
  };
  return { d, sent, execute };
}

const images = (body: Sent) => body.contents.flatMap((c) => c.parts.flatMap((p) => (p.inlineData ? [p.inlineData.data] : [])));

describe("Dive operator", () => {
  it("acts, looks again after each step, and returns what it saw", async () => {
    const { d, sent, execute } = deps([turn(["click", { target: "第一封的复选框", x: 1, y: 2 }]), turn(["finish", { success: true, summary: "已删除" }])]);
    await expect(runOperator("删掉第一封邮件", d)).resolves.toEqual({ ok: true, summary: "已删除", steps: 1 });
    expect(execute).toHaveBeenCalledWith("click", { target: "第一封的复选框", x: 1, y: 2 });
    // Only the newest screenshot travels; the model's own turn goes back with its signature.
    expect(images(sent[1]!.body)).toEqual([Buffer.from([2]).toString("base64")]);
    expect(sent[1]!.body.contents[1]!.parts[0]!.thoughtSignature).toBe("sig");
    expect(sent[1]!.body.contents[2]!.parts[0]!.functionResponse).toMatchObject({ name: "click", id: "f0", response: { ok: true } });
  });

  it("offers on-screen tools only", async () => {
    const { d, sent } = deps([]);
    await runOperator("x", d);
    const names = sent[0]!.body.tools[0]!.functionDeclarations.map((t) => t.name);
    expect(names.sort()).toEqual([...OPERATOR_TOOL_NAMES, "ask_user", "finish"].sort());
    expect(names).not.toContain("shell");
    expect(JSON.stringify(sent[0]!.body.tools)).not.toContain('"say"');
  });

  it("skips the rest of a batch after a failed step and ignores its finish", async () => {
    const { d, execute, sent } = deps([turn(["click"], ["type_text", { text: "a" }], ["finish", { success: true, summary: "好了" }]), turn(["finish", { success: false, summary: "没找到" }])], {});
    execute.mockResolvedValueOnce({ ok: false });
    await expect(runOperator("x", d)).resolves.toMatchObject({ ok: false, summary: "没找到", steps: 1 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(sent[1]!.body.contents[2]!.parts.filter((p) => p.functionResponse)).toHaveLength(3);
  });

  it("stops the moment the user interrupts, including while the model is thinking", async () => {
    let interrupted = false;
    const { d, execute } = deps([], {
      aborted: () => interrupted,
      request: async () => {
        interrupted = true;
        return turn(["click", { x: 1, y: 1 }]);
      },
    });
    await expect(runOperator("x", d)).resolves.toMatchObject({ abortedReason: "barge_in", steps: 0 });
    expect(execute).not.toHaveBeenCalled();
  });

  it("stops when the user refuses a confirmation, and returns its question", async () => {
    const refused = deps([turn(["click"])]);
    refused.execute.mockResolvedValueOnce({ ok: false, abortedReason: "denied_by_user" });
    await expect(runOperator("x", refused.d)).resolves.toMatchObject({ ok: false, steps: 1 });
    expect(refused.sent).toHaveLength(1);

    const asking = deps([turn(["ask_user", { question: "删哪一封？" }])]);
    await expect(runOperator("x", asking.d)).resolves.toMatchObject({ ok: false, question: "删哪一封？" });
  });

  it("falls to the next model when one is refused, and gives up on a rate limit", async () => {
    const fallback = deps([{ status: 404, body: "{}" }]);
    await expect(runOperator("x", fallback.d)).resolves.toMatchObject({ ok: true });
    expect(fallback.sent.map((s) => s.url.includes(OPERATOR_MODELS[1]))).toEqual([false, true]);

    const limited = deps([{ status: 429, body: "{}" }]);
    await expect(runOperator("x", limited.d)).resolves.toMatchObject({ abortedReason: "model_unavailable" });
    expect(limited.sent).toHaveLength(1);
  });

  it("does nothing when it may not look at the screen", async () => {
    const { d, sent } = deps([], { screen: async () => undefined });
    await expect(runOperator("x", d)).resolves.toMatchObject({ abortedReason: "screen_unavailable" });
    expect(sent).toHaveLength(0);
  });

  it("asks before a consequential step the job never mentioned", async () => {
    expect(unaskedStep("把前三封邮件删掉", "click", { target: "工具栏的删除图标" })).toBeUndefined();
    expect(unaskedStep("打开那封邮件", "click", { target: "删除按钮" })).toContain("删除");
    expect(unaskedStep("帮我写个回复草稿", "click", { text: "Send", target: "发送按钮" })).toBeUndefined();
    expect(unaskedStep("在输入框写上检查构建", "type_text", { text: "检查构建", submit: true })).toBeDefined();

    const confirm = vi.fn(async () => false);
    const { d, execute } = deps([turn(["click", { target: "删除全部邮件按钮", x: 1, y: 1 }])], { confirm });
    await expect(runOperator("把 GitHub 那封归档", d)).resolves.toMatchObject({ ok: false, steps: 0 });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it("retries one dropped connection, not a second in a row", async () => {
    let failures = 1;
    const flaky = deps([], {
      request: async () => {
        if (failures-- > 0) throw new Error("ECONNRESET");
        return turn(["finish", { success: true, summary: "好" }]);
      },
    });
    await expect(runOperator("x", flaky.d)).resolves.toMatchObject({ ok: true });
    failures = 2;
    await expect(runOperator("x", flaky.d)).resolves.toMatchObject({ abortedReason: "model_unavailable" });
  });

  it("is bounded in steps", async () => {
    const { d } = deps(Array.from({ length: 30 }, () => turn(["press_key", { key: "Down" }])));
    await expect(runOperator("x", d)).resolves.toMatchObject({ abortedReason: "step_limit", steps: 20 });
  });
});
