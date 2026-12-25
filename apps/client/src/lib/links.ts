import { parseFileLink } from "@linkshell/client-core";
import { router, type Href } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { createContext, use } from "react";
import { Linking } from "react-native";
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

export function openFile(target: FileTarget): void {
  router.push({
    pathname: "/file",
    params: {
      path: target.path,
      ...(target.line ? { line: String(target.line) } : {}),
      ...(target.endLine ? { endLine: String(target.endLine) } : {}),
    },
  });
}

/** Recognizes Antigravity `sidecar://swarm/swarm_board` links emitted in chat replies. */
export function isSwarmSidecarUrl(url: string): boolean {
  return /^sidecar:\/\/swarm\/swarm_board(?:\/|\?|$)/i.test(url.trim());
}

export function openLink(url: string, base?: string, sessionId?: string): void {
  const trimmed = url.trim();
  if (!trimmed) return;
  if (isSwarmSidecarUrl(trimmed)) {
    if (sessionId) {
      router.push({ pathname: "/session/[id]/swarm", params: { id: sessionId } } as unknown as Href);
    }
    return;
  }
  const file = fileTarget(trimmed, base);
  if (file) {
    openFile(file);
    return;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    void WebBrowser.openBrowserAsync(trimmed, {
      presentationStyle: WebBrowser.WebBrowserPresentationStyle.PAGE_SHEET,
      controlsColor: colors.accent as string,
      dismissButtonStyle: "close",
    }).catch(() => Linking.openURL(trimmed).catch(() => {}));
    return;
  }
  if (/^mailto:/i.test(trimmed)) {
    void Linking.openURL(trimmed).catch(() => {});
  }
}
