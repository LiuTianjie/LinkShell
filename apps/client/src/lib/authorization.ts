import * as WebBrowser from "expo-web-browser";
import { Alert } from "react-native";
import type { PendingPermissionSummary } from "@linkshell/wire";
import { localText } from "./locale-text";

/** Called only from the user's choice; merely receiving an elicitation never opens a URL. */
export function openAuthorization(request: PendingPermissionSummary, optionId: string): void {
  if (!request.url || optionId !== "accept") return;
  const url = new URL(request.url.url);
  if (!["https:", "http:"].includes(url.protocol)) throw new Error(localText({ zh: "授权链接无效", en: "Invalid authorization link", ja: "認可リンクが無効です" }));
  void WebBrowser.openBrowserAsync(url.href).catch((error: unknown) => Alert.alert(localText({ zh: "无法打开授权页面", en: "Couldn't open the authorization page", ja: "認可ページを開けません" }), error instanceof Error ? error.message : String(error)));
}
