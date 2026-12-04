import {
  appCsp,
  appResourceMeta,
  buildAppDocument,
  decodeBase64Utf8,
  isAppPage,
  isMcpAppsCapable,
  isSafeExternalUrl,
  MCP_APP_PROTOCOL,
  MCP_APP_SUPPORTED_VERSIONS,
  McpAppBridgeCore,
  mcpAppTabId,
  mcpAppTitle,
  mcpContentBlocks,
  negotiateMcpAppProtocolVersion,
  type AppCsp,
  type AppHostContext,
  type AppSizeNotification,
  type McpAppBridgeHandlers,
  type McpJsonRpcMessage,
  type McpProtocolNegotiation,
} from "@linkshell/client-core";

export {
  appCsp,
  appResourceMeta,
  decodeBase64Utf8,
  isAppPage,
  isMcpAppsCapable,
  isSafeExternalUrl,
  MCP_APP_PROTOCOL,
  MCP_APP_SUPPORTED_VERSIONS,
  mcpAppTabId,
  mcpAppTitle,
  mcpContentBlocks,
  negotiateMcpAppProtocolVersion,
  type AppCsp,
  type AppHostContext,
  type AppSizeNotification,
  type McpAppBridgeHandlers,
  type McpJsonRpcMessage,
  type McpProtocolNegotiation,
};

const MOBILE_VIEWPORT_META =
  '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">';
const MOBILE_BRIDGE_SHIM =
  '<script>(function(){if(window.__linkshellMcpBridgeInit)return;window.__linkshellMcpBridgeInit=true;var origPost=typeof window.postMessage==="function"?window.postMessage.bind(window):null;window.postMessage=function(msg,target,transfer){if(msg&&typeof msg==="object"&&msg.jsonrpc==="2.0"){if(window.ReactNativeWebView&&typeof window.ReactNativeWebView.postMessage==="function"){window.ReactNativeWebView.postMessage(JSON.stringify({__linkshellMcp:true,payload:msg}));}return;}if(origPost)return origPost(msg,target||"*",transfer);};window.__linkshellMcpDeliver=function(payload){try{var ev=new MessageEvent("message",{data:payload,origin:window.location&&window.location.origin?window.location.origin:""});window.dispatchEvent(ev);}catch(_){if(typeof window.onmessage==="function")window.onmessage({data:payload});}};})();</script>';

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Wraps the MCP App HTML with its strict CSP `<meta>` and a zero-loop postMessage shim
 * routing SEP-1865 JSON-RPC calls over `window.ReactNativeWebView.postMessage`.
 */
export function appDocument(html: string, csp: string): string {
  return buildAppDocument(html, csp, `${MOBILE_VIEWPORT_META}${MOBILE_BRIDGE_SHIM}`);
}

export function parseMcpBridgeEnvelope(raw: string): McpJsonRpcMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const envelope = asObject(parsed);
  if (!envelope) return undefined;
  const candidate = envelope.__linkshellMcp === true ? asObject(envelope.payload) : envelope;
  if (!candidate || candidate.jsonrpc !== "2.0") return undefined;
  if (candidate.id !== undefined && typeof candidate.id !== "string" && typeof candidate.id !== "number") {
    return undefined;
  }
  return candidate as McpJsonRpcMessage;
}

/**
 * SEP-1865 MCP App JSON-RPC host bridge adapter for React Native `WebView`.
 * Delegates handshake version negotiation (M1) and JSON-RPC dispatch to `@linkshell/client-core`'s `McpAppBridgeCore`.
 */
export class McpAppBridgeController {
  private readonly core: McpAppBridgeCore;

  constructor(
    postScript: (script: string) => void,
    handlers: McpAppBridgeHandlers,
    context: AppHostContext,
    hostInfo: { name: string; version: string } = {
      name: "LinkShell Mobile",
      version: "2.0.0",
    },
  ) {
    this.core = new McpAppBridgeCore(
      {
        post: (message) => {
          postScript(
            `window.__linkshellMcpDeliver && window.__linkshellMcpDeliver(${JSON.stringify(message)}); true;`,
          );
        },
      },
      handlers,
      context,
      hostInfo,
    );
  }

  get ready(): boolean {
    return this.core.ready;
  }

  get negotiation(): McpProtocolNegotiation | undefined {
    return this.core.negotiation;
  }

  dispose(): void {
    this.core.dispose();
  }

  notify(method: string, params: unknown = {}): void {
    this.core.notify(method, params);
  }

  request(method: string, params: unknown = {}, timeout = 1500): Promise<McpJsonRpcMessage | undefined> {
    return this.core.request(method, params, timeout);
  }

  setContext(next: Partial<AppHostContext>): void {
    this.core.setContext(next);
  }

  teardown(): Promise<void> {
    return this.core.teardown();
  }

  async receive(rawData: string): Promise<void> {
    const message = parseMcpBridgeEnvelope(rawData);
    if (!message) return;
    await this.core.receiveMessage(message);
  }
}
