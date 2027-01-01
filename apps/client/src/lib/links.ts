import { parseFileLink } from "@linkshell/client-core";
import { router, type Href } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { createContext, use } from "react";
import { Alert, Linking } from "react-native";
import { localText } from "./locale-text";
import { colors } from "@/theme/colors";

// Where links in agent messages go. Agents mostly link to files on the
// computer (absolute paths, sometimes with a line: `a.ts:42`, `a.ts#L42`);
// those open in the file viewer. Web links open in the in-app browser.

/** The directory relative links resolve against: the session's project. */
export const LinkBase = createContext<string | undefined>(undefined);

export function useLinkBase(): string | undefined {
  return use(LinkBase);
}

interface FileTarget {
  path: string;
  line?: number;
  endLine?: number;
}

/** A link that names a file on the computer, or undefined for anything else. */
export function fileTarget(url: string, base?: string): FileTarget | undefined {
  const parsed = parseFileLink(url, base);
  if (!parsed) return undefined;
  return {
    path: parsed.path,
    ...(parsed.line !== undefined ? { line: parsed.line } : {}),
    ...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
  };
}

export function openFile(target: FileTarget, cwd?: string): void {
  router.push({
    pathname: "/file",
    params: {
      path: target.path,
      ...(cwd ? { cwd } : {}),
      ...(target.line ? { line: String(target.line) } : {}),
      ...(target.endLine ? { endLine: String(target.endLine) } : {}),
    },
  });
}

/** Recognizes Antigravity `sidecar://swarm/swarm_board` links emitted in chat replies. */
export function isSwarmSidecarUrl(url: string): boolean {
  return /^sidecar:\/\/swarm\/swarm_board(?:\/|\?|$)/i.test(url.trim());
}

const LOOPBACK = /^(?:(https?):\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d{1,5}))?([/?#].*)?$/i;

export function localPreview(url: string) {
  const match = LOOPBACK.exec(url);
  if (!match || (!match[1] && !match[3])) return undefined;
  const secure = match[1]?.toLowerCase() === "https";
  return { secure, port: Number(match[3] ?? (secure ? 443 : 80)), target: match[4] };
}

function cannotOpen() {
  Alert.alert(localText({ zh: "无法打开此链接", en: "Cannot open this link", ja: "リンクを開けません" }));
}

export function openLink(url: string, base?: string, sessionId?: string): void {
  const trimmed = url.trim();
  if (!trimmed) return;
  if (isSwarmSidecarUrl(trimmed)) {
    if (sessionId) {
      router.push({ pathname: "/session/[id]/swarm", params: { id: sessionId } } as unknown as Href);
    } else cannotOpen();
    return;
  }
  const local = localPreview(trimmed);
  if (local) {
    const { port, target, secure } = local;
    if (port < 1 || port > 65535) return cannotOpen();
    router.push({
      pathname: "/preview",
      params: {
        port: String(port),
        ...(target ? { target } : {}),
        ...(secure ? { secure: "1" } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
    });
    return;
  }
  const web = /^www\./i.test(trimmed) ? `https://${trimmed}` : trimmed;
  if (/^https?:\/\//i.test(web)) {
    void WebBrowser.openBrowserAsync(web, {
      presentationStyle: WebBrowser.WebBrowserPresentationStyle.PAGE_SHEET,
      controlsColor: colors.accent as string,
      dismissButtonStyle: "close",
    }).catch(() => Linking.openURL(web).catch(cannotOpen));
    return;
  }
  if (/^(?:mailto|tel):/i.test(trimmed)) {
    void Linking.openURL(trimmed).catch(cannotOpen);
    return;
  }
  const file = fileTarget(trimmed, base);
  if (file) openFile(file, base);
  else cannotOpen();
}
