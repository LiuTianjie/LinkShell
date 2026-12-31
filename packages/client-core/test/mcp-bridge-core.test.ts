import { describe, expect, it, vi } from "vitest";
import {
  MCP_APP_PROTOCOL,
  McpAppBridgeCore,
  appCsp,
  buildAppDocument,
  decodeBase64Utf8,
  isAppPage,
  isSafeExternalUrl,
  mcpContentBlocks,
  mcpAppKey,
  resolveMcpApp,
  negotiateMcpAppProtocolVersion,
  type McpJsonRpcMessage,
} from "../src/index.js";

describe("MCP App bridge core (SEP-1865 / M1)", () => {
  it("keeps a chosen application bound to its connector and entry tool when the catalog changes", () => {
    const app = { server: "codex_apps", connector: "one", resourceUri: "ui://panel", tool: "view", title: "App", entrypoints: ["thread"] };
    const other = { ...app, connector: "two" };
    const edit = { ...app, tool: "edit" };
    const key = mcpAppKey(app);
    expect(resolveMcpApp([app], undefined)).toBeUndefined();
    expect(resolveMcpApp([other, edit, app], key)).toBe(app);
    expect(resolveMcpApp([other, edit], key)).toBeUndefined();
    expect(resolveMcpApp([app, other], "codex_apps::ui://panel")).toBeUndefined();
    expect(resolveMcpApp([app], "codex_apps::ui://panel")).toBe(app);
  });

  it("negotiates only supported protocol versions and never blindly echoes unknown versions", () => {
    expect(negotiateMcpAppProtocolVersion(MCP_APP_PROTOCOL)).toEqual({
      protocolVersion: MCP_APP_PROTOCOL,
      matched: true,
      requested: MCP_APP_PROTOCOL,
    });
    expect(negotiateMcpAppProtocolVersion("2027-09-01")).toEqual({
      protocolVersion: MCP_APP_PROTOCOL,
      matched: false,
      requested: "2027-09-01",
    });
    expect(negotiateMcpAppProtocolVersion(undefined)).toEqual({
      protocolVersion: MCP_APP_PROTOCOL,
      matched: false,
    });
  });

  it("handles ui/initialize version negotiation, mismatch callback, tools/call, resources/read, open-link, and size-changed", async () => {
    const sent: McpJsonRpcMessage[] = [];
    const onProtocolMismatch = vi.fn();
    const onSizeChanged = vi.fn();
    const openLink = vi.fn();
    const ready = vi.fn();
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => ({
      content: [{ type: "text", text: `${name}:${String(args.q)}` }],
    }));
    const readResource = vi.fn(async (uri: string) => ({ uri, text: "ok" }));

    const bridge = new McpAppBridgeCore(
      { post: (msg) => sent.push(msg) },
      { callTool, readResource, openLink, onSizeChanged, onProtocolMismatch, ready },
      {
        theme: "dark",
        displayMode: "fullscreen",
        availableDisplayModes: ["fullscreen"],
        platform: "desktop",
        locale: "en",
      },
      { name: "LinkShell", version: "0.10.135" },
    );

    await bridge.receiveMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    await bridge.receiveMessage({ jsonrpc: "2.0", id: "early", method: "tools/call", params: { name: "search" } });
    expect(ready).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
    expect(sent.pop()).toMatchObject({ id: "early", error: { code: -32002 } });

    // Unknown version must return MCP_APP_PROTOCOL (NOT "2099-01-01") and fire onProtocolMismatch
    await bridge.receiveMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/initialize",
      params: { protocolVersion: "2099-01-01" },
    });
    expect(onProtocolMismatch).toHaveBeenCalledWith({
      protocolVersion: MCP_APP_PROTOCOL,
      matched: false,
      requested: "2099-01-01",
    });
    expect(sent[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: MCP_APP_PROTOCOL },
    });

    // Notifications before ready don't post; initialized flips ready
    bridge.notify("ui/notifications/host-context-changed", { theme: "light" });
    expect(sent).toHaveLength(1);
    await bridge.receiveMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    await bridge.receiveMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(bridge.ready).toBe(true);
    expect(ready).toHaveBeenCalledTimes(1);

    // Size notification ignores invalid numbers
    await bridge.receiveMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { width: 480, height: -10 },
    });
    expect(onSizeChanged).toHaveBeenCalledWith({ width: 480, height: undefined });

    // tools/call & resources/read
    await bridge.receiveMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "search", arguments: { q: "rust" } },
    });
    expect(callTool).toHaveBeenCalledWith("search", { q: "rust" });
    expect(sent.at(-1)).toMatchObject({ id: 2, result: { content: [{ type: "text", text: "search:rust" }] } });

    await bridge.receiveMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: "ui://panel" },
    });
    expect(readResource).toHaveBeenCalledWith("ui://panel");

    // ui/open-link blocks javascript: and allows https:
    await bridge.receiveMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "ui/open-link",
      params: { url: "javascript:alert(1)" },
    });
    expect(openLink).not.toHaveBeenCalled();
    expect(sent.at(-1)).toMatchObject({ id: 4, error: { code: -32602 } });

    await bridge.receiveMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "ui/open-link",
      params: { url: "https://example.com/docs" },
    });
    expect(openLink).toHaveBeenCalledWith("https://example.com/docs");
    expect(sent.at(-1)).toMatchObject({ id: 5, result: {} });

    bridge.dispose();
  });

  it("enforces strict CSP origin filtering, safe document head injection, and content helpers", () => {
    const csp = appCsp({
      connectDomains: ["https://api.example.com/", "http://insecure.example.com", "https://bad host/"],
      resourceDomains: ["https://*.cdn.example.com:8443"],
      frameDomains: ["wss://socket.example.com"],
    });
    expect(csp).toContain("connect-src https://api.example.com");
    expect(csp).not.toContain("insecure.example.com");
    expect(csp).toContain("img-src data: blob: https://*.cdn.example.com:8443");
    expect(csp).toContain("frame-src wss://socket.example.com");

    const doc = buildAppDocument("<!doctype html><html><head><title>App</title></head><body>Hi</body></html>", csp);
    expect(doc).toContain('<head><meta http-equiv="Content-Security-Policy"');
    expect(isAppPage("text/html; profile=mcp-app")).toBe(true);
    expect(isAppPage("application/json")).toBe(false);
    expect(isSafeExternalUrl("https://itool.tech")).toBe(true);
    expect(isSafeExternalUrl("file:///etc/passwd")).toBe(false);
    expect(decodeBase64Utf8(btoa("hello"))).toBe("hello");
    expect(
      mcpContentBlocks([
        { type: "text", text: "a" },
        { type: "image", data: "x", mimeType: "image/png" },
        { type: "audio" },
      ]),
    ).toEqual([
      { type: "text", text: "a" },
      { type: "image", data: "x", mimeType: "image/png" },
      { type: "other" },
    ]);
  });
});
