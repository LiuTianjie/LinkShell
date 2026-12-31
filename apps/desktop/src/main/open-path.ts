import { pathToFileURL } from "node:url";
import { desktopError } from "./errors.js";

/** The editors `desktop.openPath` names in @linkshell/wire, plus Xcode, which only a Mac has. */
const OPEN_PATH_APPS = ["default", "reveal", "cursor", "vscode", "zed", "terminal", "xcode"] as const;
type OpenPathApp = (typeof OPEN_PATH_APPS)[number];

type OpenPathPlan =
  | { kind: "default" }
  | { kind: "reveal" }
  | { kind: "spawn"; file: string; args: string[] }
  | { kind: "url"; url: string };

const MAC_APPS: Partial<Record<OpenPathApp, string>> = {
  cursor: "Cursor",
  vscode: "Visual Studio Code",
  zed: "Zed",
  terminal: "Terminal",
  xcode: "Xcode",
};

const URL_SCHEMES: Partial<Record<OpenPathApp, string>> = { cursor: "cursor", vscode: "vscode", zed: "zed" };

export function isOpenPathApp(value: unknown): value is OpenPathApp {
  return typeof value === "string" && (OPEN_PATH_APPS as readonly string[]).includes(value);
}

type EditorApp = "vscode" | "cursor" | "zed" | "xcode";

/**
 * The editors installed here: one that registered its URL scheme, or, on a Mac, one in an
 * Applications folder (Xcode registers none we use).
 */
export function installedEditors(
  platform: NodeJS.Platform,
  handlerFor: (url: string) => string,
  exists: (path: string) => boolean,
  home: string,
): EditorApp[] {
  const inApplications = (name: string) =>
    platform === "darwin" && (exists(`/Applications/${name}.app`) || exists(`${home}/Applications/${name}.app`));
  const found: EditorApp[] = (["vscode", "cursor", "zed"] as const).filter(
    (app) => Boolean(handlerFor(`${URL_SCHEMES[app]}://`)) || inApplications(MAC_APPS[app]!),
  );
  if (inApplications("Xcode")) found.push("xcode");
  return found;
}

/**
 * How to open `path` in `app`, never through a shell: the path is always one argv entry or a
 * URL-encoded file URL, so nothing in it can be read as a command.
 */
export function openPathPlan(
  platform: NodeJS.Platform,
  app: OpenPathApp,
  path: string,
  options?: { line?: number; column?: number },
): OpenPathPlan {
  if (app === "default") return { kind: "default" };
  if (app === "reveal") return { kind: "reveal" };
  const scheme = URL_SCHEMES[app];
  const line = options?.line && Number.isInteger(options.line) && options.line > 0 ? options.line : undefined;
  const col = line && options?.column && Number.isInteger(options.column) && options.column > 0 ? options.column : 1;
  if (scheme && line) {
    return {
      kind: "url",
      url: `${scheme}://file${pathToFileURL(path, { windows: platform === "win32" }).pathname}:${line}:${col}`,
    };
  }
  if (platform === "darwin") return { kind: "spawn", file: "/usr/bin/open", args: ["-a", MAC_APPS[app]!, "--", path] };
  if (app === "xcode") throw desktopError("xcodeMacOnly", "Xcode 只在 macOS 上可用");
  // Editors register a URL handler on Windows and Linux; their command-line launchers are .cmd
  // scripts on Windows, which Node can only run through a shell.
  // `platform`'s path rules, not this process's: a POSIX path must not pick up a drive letter.
  if (scheme) return { kind: "url", url: `${scheme}://file${pathToFileURL(path, { windows: platform === "win32" }).pathname}` };
  if (platform === "win32") return { kind: "spawn", file: "wt.exe", args: ["-d", path] };
  return { kind: "spawn", file: "x-terminal-emulator", args: [`--working-directory=${path}`] };
}
