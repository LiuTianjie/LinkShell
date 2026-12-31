import { describe, expect, it } from "vitest";
import type { PendingPermissionSummary } from "@linkshell/wire";
import { commandApproval, permissionContent } from "../src/permission-content.js";

const request = (tool: PendingPermissionSummary["tool"], detail?: string): PendingPermissionSummary => ({
  requestId: "approve-plan", title: "ExitPlanMode", detail, tool,
  options: [{ optionId: "allow", name: "允许", kind: "allow_once" }],
});

describe("plan approval content", () => {
  it("renders the plan once while retaining requested command permissions and warnings", () => {
    const plan = "# 修改计划\n\n- 先检查\n- 再修改\n\n```sh\npnpm build\n```";
    const allowedPrompts = [{ tool: "Bash", prompt: "run the build" }];
    const approval = request({ rawInput: { plan, allowedPrompts }, content: [{ type: "content", content: { type: "text", text: plan } }] }, "需要允许构建命令");
    expect(permissionContent(approval)).toEqual({ markdown: plan, detail: approval.detail, rawInput: { allowedPrompts }, content: [] });
    expect(approval.tool?.rawInput).toEqual({ plan, allowedPrompts });
  });

  it("reads ACP mode-switch Markdown while preserving non-text tool content", () => {
    const plan = "## Plan\n\n1. Inspect\n2. Fix";
    const diff = { type: "diff" as const, path: "plan.md", oldText: "", newText: plan };
    expect(permissionContent(request({ kind: "switch_mode", content: [{ type: "content", content: { type: "text", text: plan } }, diff] }, plan)))
      .toEqual({ markdown: plan, detail: undefined, rawInput: undefined, content: [diff] });
  });

  it("keeps ordinary command and file approvals as exact text", () => {
    const approval = request({ kind: "execute", rawInput: { command: "printf '# literal'" }, content: [{ type: "content", content: { type: "text", text: "# command output" } }] }, "运行命令");
    expect(permissionContent(approval)).toEqual({ markdown: undefined, detail: approval.detail, rawInput: approval.tool?.rawInput, content: approval.tool?.content });
  });
});

describe("approving from a notification", () => {
  const options: PendingPermissionSummary["options"] = [
    { optionId: "accept", name: "Allow", kind: "allow_once" },
    { optionId: "acceptForSession", name: "Allow for this session", kind: "allow_always" },
    { optionId: "decline", name: "Decline", kind: "reject_once" },
  ];
  const ask = (over: Partial<PendingPermissionSummary>): PendingPermissionSummary => ({ requestId: "r1", title: "Run command", options, ...over });

  it("offers once-only Allow and Deny for a command shown whole", () => {
    const codex = ask({ detail: "npm test\n目录：/repo", tool: { kind: "execute" } });
    expect(commandApproval(codex, "zh")).toEqual({ requestId: "r1", text: "npm test\n目录：/repo", allow: { optionId: "accept", label: "允许" }, reject: { optionId: "decline", label: "拒绝" } });
    // ACP's Claude adapter: the description as content, the command in the input.
    const claude = ask({ detail: "rm -rf build", tool: { kind: "execute", rawInput: { command: "rm -rf build", description: "Clean" }, content: [{ type: "content", content: { type: "text", text: "Clean" } }] } });
    expect(commandApproval(claude)?.text).toBe("rm -rf build");
  });

  it("leaves everything it cannot show whole to the app", () => {
    expect(commandApproval(ask({ detail: "x".repeat(241), tool: { kind: "execute" } }))).toBeUndefined();
    expect(commandApproval(ask({ title: "Apply file changes", detail: "授权写入目录：/repo" }))).toBeUndefined();
    expect(commandApproval(ask({ tool: { kind: "edit", rawInput: { file_path: "a.ts", new_string: "x" } } }))).toBeUndefined();
    expect(commandApproval(ask({ detail: "npm test", tool: { kind: "execute", content: [{ type: "diff", path: "a.ts", oldText: "", newText: "x" }] } }))).toBeUndefined();
    expect(commandApproval(ask({ detail: "npm test", tool: { kind: "execute" }, questions: [{ id: "q", text: "?", kind: "text" }] }))).toBeUndefined();
  });
});
