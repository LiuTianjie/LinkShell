import { describe, expect, it } from "vitest";
import { RPC_METHOD_NOT_FOUND, RpcError } from "@linkshell/wire";
import { actionErrorText, errorCode, isFeatureUnsupportedError } from "@/lib/action-error";

describe("actionErrorText", () => {
  it("never shows the RPC method or its limit for a timeout or a dropped connection", () => {
    const timeout = RpcError.app("timeout", "请求超时（sessions.archive，30000 ms）");
    const closed = RpcError.app("closed", "连接已断开 (fs.read)");
    expect(actionErrorText(timeout, "zh")).toBe("电脑没有及时响应，请稍后再试");
    expect(actionErrorText(closed, "zh")).toBe("连接断开了，连上后再试");
    expect(actionErrorText(timeout, "en")).not.toMatch(/sessions|ms|[一-鿿]/);
    // A peer that rejected with the bare message, no code attached.
    expect(actionErrorText(new Error("请求超时（fs.read，20000 ms）"), "zh")).toBe("电脑没有及时响应，请稍后再试");
    expect(actionErrorText(new Error("正在重新连接 (terminals.create)"), "zh")).toBe("连接断开了，连上后再试");
  });

  it("keeps what the computer itself said", () => {
    const host = RpcError.app("not_found", "找不到文件夹：/tmp/gone");
    expect(actionErrorText(host, "zh")).toBe("找不到文件夹：/tmp/gone");
    expect(errorCode(host)).toBe("not_found");
    expect(actionErrorText(RpcError.app("offline", "没有连上电脑"), "ja")).toContain("PC");
  });

  it("localizes structured v5 AppErrorCode values and detects unsupported features", () => {
    const methodMissing = new RpcError(RPC_METHOD_NOT_FOUND, "Method not found");
    const outdated = RpcError.app("host_outdated", "old");
    const notSupported = RpcError.app("not_supported", "no");

    expect(isFeatureUnsupportedError(methodMissing)).toBe(true);
    expect(isFeatureUnsupportedError(outdated)).toBe(true);
    expect(isFeatureUnsupportedError(notSupported)).toBe(true);
    expect(isFeatureUnsupportedError(RpcError.app("not_found", "missing"))).toBe(false);

    expect(actionErrorText(methodMissing, "en")).toContain("older");
    expect(actionErrorText(RpcError.app("handoff_timeout", ""), "zh")).toContain("接管");
    expect(actionErrorText(RpcError.app("policy_incompatible", ""), "en")).toContain("launch restrictions");
    expect(actionErrorText(RpcError.app("worktree_unknown", ""), "ja")).toContain("Worktree");
    expect(actionErrorText(RpcError.app("busy", "too many"), "en", { context: "unlock" })).toContain("Too many attempts");
  });

  it("has something to say when the failure carries no words", () => {
    expect(actionErrorText(undefined, "zh")).toBe("操作没有完成，请重试");
    expect(actionErrorText(new Error(""), "en")).toBe("That didn't go through. Try again.");
  });
});
