import { describe, expect, it } from "vitest";
import { RPC_METHOD_NOT_FOUND, RpcError } from "@linkshell/wire";
import {
  connectionErrorKind,
  extractRpcErrorCode,
  formatActionError,
  isConnectionActionError,
  isFeatureUnsupportedError,
} from "../src/index.js";

describe("action errors", () => {
  it("extracts structured rpcCode and appCode from RpcError and plain objects", () => {
    const appErr = RpcError.app("handoff_timeout", "desktop still running");
    expect(extractRpcErrorCode(appErr)).toEqual({ rpcCode: -32000, appCode: "handoff_timeout" });

    const plain = { code: RPC_METHOD_NOT_FOUND, data: { code: "not_supported" } };
    expect(extractRpcErrorCode(plain)).toEqual({
      rpcCode: RPC_METHOD_NOT_FOUND,
      appCode: "not_supported",
    });

    expect(extractRpcErrorCode("boom")).toEqual({});
    expect(extractRpcErrorCode(null)).toEqual({});
  });

  it("identifies unsupported feature errors cleanly", () => {
    expect(isFeatureUnsupportedError(new RpcError(RPC_METHOD_NOT_FOUND, "missing"))).toBe(true);
    expect(isFeatureUnsupportedError(RpcError.app("not_supported", "no"))).toBe(true);
    expect(isFeatureUnsupportedError(RpcError.app("host_outdated", "old"))).toBe(true);
    expect(isFeatureUnsupportedError(RpcError.app("timeout", "timed out"))).toBe(false);
    expect(isFeatureUnsupportedError(new Error("method not found"))).toBe(false);
  });

  it("localizes transport, auth, outdated, and new v5 errors across zh / en / ja", () => {
    expect(formatActionError(RpcError.app("timeout", "raw timeout"), "zh")).toContain("没有及时响应");
    expect(formatActionError(RpcError.app("timeout", "raw timeout"), "en")).toContain("didn't respond in time");
    expect(formatActionError(RpcError.app("timeout", "raw timeout"), "ja")).toContain("応答がありませんでした");

    expect(formatActionError(RpcError.app("wrong_password", "bad"), "en")).toBe(
      "Incorrect access password. Try again.",
    );
    expect(formatActionError(RpcError.app("busy", "rate limited"), "zh", { context: "unlock" })).toBe(
      "尝试过于频繁，请稍后再试",
    );
    expect(formatActionError(RpcError.app("busy", "rate limited"), "en", { context: "unlock" })).toBe(
      "Too many attempts. Wait a moment and try again.",
    );

    expect(formatActionError(new RpcError(RPC_METHOD_NOT_FOUND, "no such method"), "en")).toContain(
      "older and doesn't support",
    );
    expect(formatActionError(RpcError.app("policy_incompatible", "restricted"), "en")).toContain(
      "launch restrictions",
    );
    expect(formatActionError(RpcError.app("worktree_unknown", "git probe failed"), "ja")).toContain(
      "Git 状態",
    );
  });

  it("never drops unknown English errors via CJK script regexes", () => {
    const englishError = new Error("ENOSPC: no space left on device");
    expect(formatActionError(englishError, "zh")).toBe("ENOSPC: no space left on device");
    expect(formatActionError(englishError, "en")).toBe("ENOSPC: no space left on device");

    const customApp = RpcError.app("git_failed", "fatal: invalid reference: foo");
    expect(formatActionError(customApp, "zh")).toBe("fatal: invalid reference: foo");
    expect(formatActionError(customApp, "en")).toBe("fatal: invalid reference: foo");
  });

  it("handles legacy peer Chinese timeout/closed prefixes and falls back cleanly on empty errors", () => {
    expect(formatActionError(new Error("请求超时（sessions.prompt）"), "en")).toContain(
      "didn't respond in time",
    );
    expect(formatActionError(new Error("连接已断开（sessions.list）"), "ja")).toContain("接続が切れました");
    expect(formatActionError(new Error("电脑没有响应 (sessions.prompt)"), "zh")).toBe("连接断开了，连上后再试");
    expect(formatActionError(new Error("发送失败 (sessions.prompt)"), "zh")).toBe("连接断开了，连上后再试");
    expect(formatActionError(undefined, "en", { fallback: "Custom fallback" })).toBe("Custom fallback");
    expect(formatActionError(undefined, "zh")).toBe("操作没有完成，请重试");
  });

  it("classifies transient disconnect and timeout errors separately from non-connection failures", () => {
    expect(connectionErrorKind(RpcError.app("closed", "连接已断开 (sessions.prompt)"))).toBe("disconnect");
    expect(connectionErrorKind(RpcError.app("offline", "没有连上电脑"))).toBe("disconnect");
    expect(connectionErrorKind(RpcError.app("timeout", "请求超时（sessions.prompt，30000 ms）"))).toBe("timeout");
    expect(connectionErrorKind("正在重新连接 (sessions.prompt)")).toBe("disconnect");
    expect(connectionErrorKind("电脑没有响应 (sessions.prompt)")).toBe("disconnect");
    expect(connectionErrorKind("发送失败 (sessions.prompt)")).toBe("disconnect");
    expect(connectionErrorKind("请求超时（sessions.prompt，30000 ms）")).toBe("timeout");

    expect(isConnectionActionError(RpcError.app("closed", "dropped"))).toBe(true);
    expect(isConnectionActionError(RpcError.app("timeout", "slow"))).toBe(true);
    expect(isConnectionActionError(RpcError.app("busy", "desktop locked"))).toBe(false);
    expect(isConnectionActionError(RpcError.app("forbidden", "no"))).toBe(false);
    expect(isConnectionActionError(new Error("ENOSPC"))).toBe(false);
  });
});
