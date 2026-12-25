import { describe, expect, it } from "vitest";
import { normalizeAcpUpdate, toAcpPrompt, toConfigOptions, toHistory, withContext } from "../src/drivers/acp/mapper.js";

describe("toConfigOptions", () => {
  it("lists a repeated value once (Copilot sends auto three times)", () => {
    const [model] = toConfigOptions({
      configOptions: [
        {
          type: "select",
          id: "model",
          name: "Model",
          category: "model",
          currentValue: "auto",
          options: [
            { value: "auto", name: "Auto", description: "Let Copilot pick the best model" },
            { value: "auto", name: "Auto", description: "Auto" },
            { value: "gpt-6", name: "GPT-6" },
            { value: "auto", name: "Auto", description: "Auto" },
          ],
        },
      ],
    });
    expect(model!.values.map((value) => value.value)).toEqual(["auto", "gpt-6"]);
    expect(model!.values[0]!.description).toBe("Let Copilot pick the best model");
  });
});

describe("available commands", () => {
  it("maps Claude's native Goal extension, including clearing and invalid payloads", () => {
    const update = (goal: unknown) => ({ sessionUpdate: "session_info_update", _meta: { jetbrains: { air: { version: 1, goal } } } });
    expect(normalizeAcpUpdate(update({ objective: "完成测试", status: "active", iterations: 3, lastReason: "还有一个失败" }))).toMatchObject({ sessionUpdate: "ls_goal", goal: { objective: "完成测试", iterations: 3 } });
    expect(normalizeAcpUpdate(update(null))).toEqual({ sessionUpdate: "ls_goal", goal: null });
    expect(normalizeAcpUpdate(update({ objective: "bad", status: "unknown" }))).toBeUndefined();
  });
  it("keeps each command once, with a line about it rather than the skill's whole description", () => {
    const update = normalizeAcpUpdate({
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "deploy", description: `Deploys the app.\n${"Use when asked to ship. ".repeat(40)}` },
        { name: "compact", description: "Free up context", input: { hint: "what to keep" } },
        { name: "deploy", description: "Deploys the app." },
      ],
    });
    expect(update).toMatchObject({ availableCommands: [{ name: "deploy" }, { name: "compact", description: "Free up context", hint: "what to keep" }] });
    const [deploy] = update?.sessionUpdate === "available_commands_update" ? update.availableCommands : [];
    expect(deploy!.description).toHaveLength(160);
    expect(deploy!.description.startsWith("Deploys the app. Use when asked to ship.")).toBe(true);
  });
});

describe("Claude compaction over ACP", () => {
  it("is the same card as everywhere else", () => {
    const call = normalizeAcpUpdate({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Compact conversation", kind: "think", status: "in_progress" });
    expect(call).toMatchObject({ sessionUpdate: "tool_call", detail: { type: "compaction" } });
    const other = normalizeAcpUpdate({ sessionUpdate: "tool_call", toolCallId: "c2", title: "Thinking it over", kind: "think", status: "in_progress" });
    expect(other).toMatchObject({ sessionUpdate: "tool_call" });
    expect(other && "detail" in other ? other.detail : undefined).toBeUndefined();
  });
});

describe("context carried with a prompt", () => {
  it("goes to the agent ahead of the message, and isn't shown as the user's when the agent replays it", () => {
    const [context, message] = withContext([{ type: "text", text: "go on" }], "User: first");
    expect(message).toEqual({ type: "text", text: "go on" });
    expect(normalizeAcpUpdate({ sessionUpdate: "user_message_chunk", messageId: "u1", content: context })).toBeUndefined();
    // Some agents replay a prompt as one text.
    const joined = { type: "text", text: `${(context as { text: string }).text}\n\ngo on` };
    expect(normalizeAcpUpdate({ sessionUpdate: "user_message_chunk", messageId: "u1", content: joined })).toMatchObject({ content: { type: "text", text: "go on" } });
    expect(withContext([{ type: "text", text: "hi" }], undefined)).toEqual([{ type: "text", text: "hi" }]);
  });
});

describe("history from a replay", () => {
  it("keeps more about a call that already ended as history, not as something under way", () => {
    const unfinished: unknown[] = [];
    const history = toHistory(
      [
        { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run the build in the background", kind: "execute", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" },
        { sessionUpdate: "tool_call", toolCallId: "t2", title: "Still running", kind: "execute", status: "in_progress" },
        // The background task reports back long after its call returned.
        { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" },
        { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" },
      ],
      undefined,
      undefined,
      unfinished as never,
    );
    expect(history.map((item) => [item.itemId, item.updates.length])).toEqual([
      ["tool:t1", 2],
      ["tool:t1+1", 1],
      ["tool:t1+2", 1],
    ]);
    expect(unfinished).toEqual([{ sessionUpdate: "tool_call", toolCallId: "t2", title: "Still running", kind: "execute", status: "in_progress" }]);
  });
});

describe("toAcpPrompt", () => {
  it("normalizes local filesystem paths to RFC 3986 file:// URIs and strips internal resource_link kind", () => {
    const mapped = toAcpPrompt([
      { type: "text", text: "review these" },
      {
        type: "resource_link",
        uri: "/Users/me/Desktop/my report.pdf",
        name: "my report.pdf",
        mimeType: "application/pdf",
        kind: "file",
      },
      {
        type: "resource_link",
        uri: "C:\\Users\\me\\My Docs\\spec.docx",
        name: "spec.docx",
      },
      {
        type: "resource_link",
        uri: "file:///already/encoded.txt",
        name: "encoded.txt",
      },
      {
        type: "resource",
        resource: {
          uri: "attachment:notes.md",
          mimeType: "text/markdown",
          text: "# Notes",
        },
      },
      {
        type: "resource",
        resource: {
          uri: "/Users/me/src/index.ts",
          mimeType: "text/typescript",
          text: "export {};",
        },
      },
    ]);

    expect(mapped).toEqual([
      { type: "text", text: "review these" },
      {
        type: "resource_link",
        uri: "file:///Users/me/Desktop/my%20report.pdf",
        name: "my report.pdf",
        mimeType: "application/pdf",
      },
      {
        type: "resource_link",
        uri: "file:///C:/Users/me/My%20Docs/spec.docx",
        name: "spec.docx",
      },
      {
        type: "resource_link",
        uri: "file:///already/encoded.txt",
        name: "encoded.txt",
      },
      {
        type: "resource",
        resource: {
          uri: "attachment:notes.md",
          mimeType: "text/markdown",
          text: "# Notes",
        },
      },
      {
        type: "resource",
        resource: {
          uri: "file:///Users/me/src/index.ts",
          mimeType: "text/typescript",
          text: "export {};",
        },
      },
    ]);
  });
});
