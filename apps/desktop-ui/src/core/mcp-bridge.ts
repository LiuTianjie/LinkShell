// Host-side MCP App bridge (SEP-1865 / `@modelcontextprotocol/ext-apps`):
// Thin Desktop iframe `postMessage` adapter delegating protocol negotiation (M1), CSP,
// HTML head injection, and JSON-RPC dispatch to `@linkshell/client-core`'s `McpAppBridgeCore`.

import {
  MCP_APP_PROTOCOL,
  MCP_APP_SUPPORTED_VERSIONS,
  McpAppBridgeCore,
  McpBridgeError,
  appCsp,
  appResourceMeta,
  buildAppDocument,
  decodeBase64Utf8,
  isAppPage,
  isMcpAppsCapable,
  isSafeExternalUrl,
  mcpAppTabId,
  mcpAppTitle,
  mcpContentBlocks as extractCoreMcpContentBlocks,
  negotiateMcpAppProtocolVersion,
  type AppCsp,
  type AppHostContext as CoreAppHostContext,
  type AppSizeNotification,
  type McpAppBridgeHandlers,
  type McpJsonRpcMessage,
  type McpProtocolNegotiation,
} from "@linkshell/client-core";

export {
  MCP_APP_PROTOCOL,
  MCP_APP_SUPPORTED_VERSIONS,
  McpAppBridgeCore,
  McpBridgeError,
  appCsp,
  appResourceMeta,
  buildAppDocument,
  decodeBase64Utf8,
  isAppPage,
  isMcpAppsCapable,
  isSafeExternalUrl,
  mcpAppTabId,
  mcpAppTitle,
  negotiateMcpAppProtocolVersion,
  type AppCsp,
  type AppSizeNotification,
  type McpAppBridgeHandlers,
  type McpJsonRpcMessage,
  type McpProtocolNegotiation,
};

export interface AppTab {
  id: string;
  server: string;
  uri: string;
  title: string;
  toolName?: string;
  callId?: string;
  input?: Record<string, unknown>;
  result?: unknown;
}

export function appTabId(server: string, uri: string, callId?: string): string {
  return mcpAppTabId(server, uri, callId);
}

export function appDocument(html: string, csp: string): string {
  return buildAppDocument(html, csp);
}

export interface McpExtractedBlock {
  type: "text" | "image";
  text?: string;
  mimeType?: string;
  data?: string;
}

export function mcpContentBlocks(content: unknown[]): McpExtractedBlock[] {
  const extracted = extractCoreMcpContentBlocks(content);
  const out: McpExtractedBlock[] = [];
  for (const item of extracted) {
    if (item.type === "text" && item.text.trim()) {
      out.push({ type: "text", text: item.text });
    } else if (item.type === "image") {
      out.push({ type: "image", data: item.data, mimeType: item.mimeType });
    }
  }
  return out;
}

export interface AppHostContext extends Omit<CoreAppHostContext, "platform"> {
  platform: "desktop";
}

export type AppBridgeHandlers = McpAppBridgeHandlers;

export class AppBridge {
  private readonly core: McpAppBridgeCore;

  private readonly listener = (event: MessageEvent) => {
    if (event.source !== this.frame.contentWindow) return;
    void this.core.receiveMessage(event.data);
  };

  constructor(
    private readonly frame: HTMLIFrameElement,
    handlers: AppBridgeHandlers,
    context: AppHostContext,
    hostInfo: { name: string; version: string },
  ) {
    this.core = new McpAppBridgeCore(
      {
        post: (message) => {
          this.frame.contentWindow?.postMessage(message, "*");
        },
      },
      handlers,
      context,
      hostInfo,
    );
    if (typeof window !== "undefined") {
      window.addEventListener("message", this.listener);
    }
  }

  dispose(): void {
    if (typeof window !== "undefined") {
      window.removeEventListener("message", this.listener);
    }
    this.core.dispose();
  }

  get ready(): boolean {
    return this.core.ready;
  }

  get negotiation(): McpProtocolNegotiation | undefined {
    return this.core.negotiation;
  }

  notify(method: string, params: unknown = {}): void {
    this.core.notify(method, params);
  }

  request(
    method: string,
    params: unknown = {},
    timeout = 1500,
  ): Promise<McpJsonRpcMessage | undefined> {
    return this.core.request(method, params, timeout);
  }

  setContext(next: Partial<AppHostContext>): void {
    this.core.setContext(next);
  }

  async teardown(): Promise<void> {
    await this.core.teardown();
  }
}
