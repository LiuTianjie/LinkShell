import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const OSASCRIPT_TIMEOUT_MS = 3_000;
const OPEN_TIMEOUT_MS = 3_000;
const MAX_FINDER_ITEMS = 50;
const MAX_RUNNING_APPS = 60;
const MAX_DOCK_APPS = 40;
const MAX_NOTIFY_TITLE = 120;
const MAX_NOTIFY_MESSAGE = 400;
const MAX_NOTIFY_SUBTITLE = 120;

export type SystemSkillAction =
  | "volume"
  | "media"
  | "appearance"
  | "finder_selection"
  | "reveal_in_finder"
  | "running_apps"
  | "dock_apps"
  | "notify"
  | "front_window_info";

export type MediaCommand = "play_pause" | "next" | "previous";
export type AppearanceMode = "dark" | "light" | "toggle";

export interface RunningAppInfo {
  name: string;
  bundleId?: string;
  pid: number;
  active?: boolean;
  hidden?: boolean;
  path?: string;
}

export interface DockAppInfo {
  name: string;
  path?: string;
  bundleId?: string;
}

export interface SystemSkillParams {
  action: SystemSkillAction;
  /** For action="volume": absolute output volume 0..100. */
  level?: number;
  /** For action="volume": relative delta (-100..100) applied to current volume. */
  delta?: number;
  /** For action="volume": set output mute state. */
  mute?: boolean;
  /** For action="media": playback command. */
  cmd?: MediaCommand;
  /** For action="appearance": target appearance mode (omit to read current mode). */
  mode?: AppearanceMode;
  /** For action="reveal_in_finder": file or folder POSIX path (supports leading ~). */
  path?: string;
  /** For action="reveal_in_finder": when true, always reveal/select item (`open -R`); for folders defaults to opening the folder. */
  reveal?: boolean;
  /** For action="notify": notification title. */
  title?: string;
  /** For action="notify": notification body message. */
  message?: string;
  /** For action="notify": optional subtitle. */
  subtitle?: string;
}

export interface SystemSkillResult {
  ok: boolean;
  action: SystemSkillAction;
  /** For action="volume" */
  volume?: number;
  muted?: boolean;
  /** For action="media" */
  player?: "Spotify" | "Music" | "system";
  cmd?: MediaCommand;
  playerState?: string;
  track?: string;
  /** For action="appearance" */
  darkMode?: boolean;
  mode?: "dark" | "light";
  /** For action="finder_selection" */
  paths?: string[];
  count?: number;
  truncated?: boolean;
  /** For action="reveal_in_finder" */
  path?: string;
  revealed?: boolean;
  /** For action="running_apps" */
  apps?: RunningAppInfo[];
  /** For action="dock_apps" */
  dockApps?: DockAppInfo[];
  /** For action="notify" */
  notified?: boolean;
  /** For action="front_window_info" */
  app?: string;
  bundleId?: string;
  title?: string;
  pid?: number;
  info?: string;
  error?: string;
}

export interface SystemSkillRunners {
  /** Execute `osascript` with explicit argv (never a shell string). */
  execOsa?: (args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;
  /** Execute `/usr/bin/open` with explicit argv for Finder reveal/open operations. */
  execOpen?: (args: string[], timeoutMs: number) => Promise<void>;
  /** Optional path inspector override for tests. */
  statPath?: (targetPath: string) => { exists: boolean; isDirectory: boolean };
  /** Override platform detection for tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
}

export const READ_ONLY_SYSTEM_SKILLS: ReadonlySet<SystemSkillAction> = new Set<SystemSkillAction>([
  "finder_selection",
  "running_apps",
  "dock_apps",
  "front_window_info",
]);

export function isReadOnlySystemSkill(params: SystemSkillParams): boolean {
  if (READ_ONLY_SYSTEM_SKILLS.has(params.action)) return true;
  if (params.action === "volume") {
    return params.level === undefined && params.delta === undefined && params.mute === undefined;
  }
  if (params.action === "appearance") {
    return params.mode === undefined;
  }
  return false;
}

// ── Default Runner ──────────────────────────────────────────────────────

async function defaultExecOsa(args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync("osascript", args, {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
}

async function defaultExecOpen(args: string[], timeoutMs: number): Promise<void> {
  await execFileAsync("/usr/bin/open", args, {
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
  });
}

function defaultStatPath(targetPath: string): { exists: boolean; isDirectory: boolean } {
  if (!existsSync(targetPath)) return { exists: false, isDirectory: false };
  try {
    return { exists: true, isDirectory: statSync(targetPath).isDirectory() };
  } catch {
    return { exists: true, isDirectory: false };
  }
}

async function runOsaJson<T>(
  execOsa: (args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>,
  script: string,
  argv: string[],
  language: "JavaScript" | "AppleScript" = "JavaScript",
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const args =
    language === "JavaScript"
      ? ["-l", "JavaScript", "-e", script, "--", ...argv]
      : ["-e", script, "--", ...argv];
  try {
    const { stdout } = await execOsa(args, OSASCRIPT_TIMEOUT_MS);
    const trimmed = stdout.trim();
    if (!trimmed) return { ok: false, error: "osascript 返回为空" };
    return { ok: true, data: JSON.parse(trimmed) as T };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg.slice(0, 240) };
  }
}

// ── Static Parameterized Scripts (ZERO string interpolation!) ───────────

const VOLUME_APPLESCRIPT = `
on run argv
  set levelArg to item 1 of argv
  set deltaArg to item 2 of argv
  set muteArg to item 3 of argv

  set curSettings to get volume settings
  set curVol to output volume of curSettings

  if levelArg is not "" then
    set targetVol to (levelArg as integer)
    if targetVol < 0 then set targetVol to 0
    if targetVol > 100 then set targetVol to 100
    set volume output volume targetVol
  else if deltaArg is not "" then
    set nextVol to curVol + (deltaArg as integer)
    if nextVol < 0 then set nextVol to 0
    if nextVol > 100 then set nextVol to 100
    set volume output volume nextVol
  end if

  if muteArg is "true" then
    set volume with output muted
  else if muteArg is "false" then
    set volume without output muted
  end if

  set finalSettings to get volume settings
  set finalVol to output volume of finalSettings
  set finalMuted to output muted of finalSettings
  if finalMuted then
    set mutedJson to "true"
  else
    set mutedJson to "false"
  end if
  return "{\\"volume\\":" & finalVol & ",\\"muted\\":" & mutedJson & "}"
end run
`;

const MEDIA_JXA = `
function run(argv) {
  ObjC.import("AppKit");
  var cmd = argv[0] || "";
  var spotifyRunning = false;
  var musicRunning = false;

  try {
    var apps = $.NSWorkspace.sharedWorkspace.runningApplications;
    var count = apps.count;
    for (var i = 0; i < count; i++) {
      var a = apps.objectAtIndex(i);
      var bundle = a.bundleIdentifier ? String(ObjC.unwrap(a.bundleIdentifier)).toLowerCase() : "";
      var name = a.localizedName ? String(ObjC.unwrap(a.localizedName)) : "";
      if (bundle === "com.spotify.client" || name === "Spotify") spotifyRunning = true;
      if (bundle === "com.apple.music" || name === "Music" || name === "音乐") musicRunning = true;
    }
  } catch (e) {}

  var targetName = null;
  if (spotifyRunning && musicRunning) {
    var sState = "";
    var mState = "";
    try { sState = String(Application("Spotify").playerState() || "").toLowerCase(); } catch (e) {}
    try { mState = String(Application("Music").playerState() || "").toLowerCase(); } catch (e) {}
    if (sState === "playing") targetName = "Spotify";
    else if (mState === "playing") targetName = "Music";
    else targetName = "Spotify";
  } else if (spotifyRunning) {
    targetName = "Spotify";
  } else if (musicRunning) {
    targetName = "Music";
  }

  if (!targetName) {
    return JSON.stringify({ ok: false, error: "no_media_player" });
  }

  var player = Application(targetName);
  if (cmd === "play_pause") {
    player.playpause();
  } else if (cmd === "next") {
    player.nextTrack();
  } else if (cmd === "previous") {
    player.previousTrack();
  } else {
    return JSON.stringify({ ok: false, error: "invalid_cmd" });
  }

  var state = "";
  var trackName = "";
  var artistName = "";
  try { state = String(player.playerState() || ""); } catch (e) {}
  try {
    var tr = player.currentTrack();
    try { trackName = String(tr.name() || ""); } catch (e) {}
    try { artistName = String(tr.artist() || ""); } catch (e) {}
  } catch (e) {}

  var track = trackName ? (artistName ? trackName + " - " + artistName : trackName) : "";
  return JSON.stringify({
    ok: true,
    player: targetName,
    playerState: state,
    track: track
  });
}
`;

const APPEARANCE_JXA = `
function run(argv) {
  var mode = argv[0] || "get";
  var se = Application("System Events");
  var ap = se.appearancePreferences;
  if (mode === "dark") {
    ap.darkMode = true;
  } else if (mode === "light") {
    ap.darkMode = false;
  } else if (mode === "toggle") {
    ap.darkMode = !ap.darkMode();
  }
  var dark = Boolean(ap.darkMode());
  return JSON.stringify({ darkMode: dark, mode: dark ? "dark" : "light" });
}
`;

const FINDER_SELECTION_JXA = `
function run(argv) {
  ObjC.import("Foundation");
  var maxItems = Math.min(200, Math.max(1, parseInt(argv[0], 10) || 50));
  var finder = Application("Finder");
  if (!finder.running()) {
    return JSON.stringify({ paths: [], count: 0, truncated: false });
  }
  var sel = finder.selection();
  var total = sel ? sel.length : 0;
  var paths = [];
  for (var i = 0; i < total && paths.length < maxItems; i++) {
    var u = "";
    try { u = String(sel[i].url() || ""); } catch (e) {}
    if (!u) continue;
    var p = "";
    try {
      var ns = $.NSURL.URLWithString(u);
      if (ns && ns.path) p = String(ObjC.unwrap(ns.path) || "");
    } catch (e) {}
    if (!p && u.indexOf("file://") === 0) {
      try { p = decodeURIComponent(u.slice(7)); } catch (e) { p = u.slice(7); }
    }
    if (p) paths.push(p);
  }
  return JSON.stringify({ paths: paths, count: total, truncated: total > paths.length });
}
`;

const NOTIFY_JXA = `
function run(argv) {
  var app = Application.currentApplication();
  app.includeStandardAdditions = true;
  var title = argv[0] || "LinkShell Dive";
  var message = argv[1] || "";
  var subtitle = argv[2] || "";
  var opts = { withTitle: title };
  if (subtitle) opts.subtitle = subtitle;
  app.displayNotification(message, opts);
  return JSON.stringify({ notified: true });
}
`;

const FRONT_WINDOW_JXA = `
function run() {
  ObjC.import("AppKit");
  var fApp = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (!fApp) {
    return JSON.stringify({ ok: false, error: "no_front_app" });
  }
  var appName = fApp.localizedName ? String(ObjC.unwrap(fApp.localizedName)) : "";
  var bundleId = fApp.bundleIdentifier ? String(ObjC.unwrap(fApp.bundleIdentifier)) : "";
  var pid = Number(fApp.processIdentifier) || 0;
  var title = "";
  try {
    var se = Application("System Events");
    var procs = se.applicationProcesses.whose({ unixId: pid })();
    if (procs && procs.length > 0) {
      var wins = procs[0].windows();
      if (wins && wins.length > 0) {
        title = String(wins[0].name() || "");
      }
    }
  } catch (e) {}
  return JSON.stringify({ ok: true, app: appName, bundleId: bundleId, pid: pid, title: title });
}
`;

// ── Helpers ─────────────────────────────────────────────────────────────

const RUNNING_APPS_JXA = `
function run(argv) {
  ObjC.import("AppKit");
  var maxItems = Math.min(100, Math.max(1, parseInt(argv[0], 10) || 60));
  var ws = $.NSWorkspace.sharedWorkspace;
  var front = ws.frontmostApplication;
  var frontPid = front ? Number(front.processIdentifier) : -1;
  var apps = ws.runningApplications;
  var count = apps.count;
  var list = [];
  for (var i = 0; i < count; i++) {
    var a = apps.objectAtIndex(i);
    if (a.terminated) continue;
    var policy = Number(a.activationPolicy);
    if (policy !== 0) continue;
    var pid = Number(a.processIdentifier) || 0;
    var name = a.localizedName ? String(ObjC.unwrap(a.localizedName)) : "";
    var bundleId = a.bundleIdentifier ? String(ObjC.unwrap(a.bundleIdentifier)) : "";
    var path = (a.bundleURL && a.bundleURL.path) ? String(ObjC.unwrap(a.bundleURL.path)) : "";
    if (!name && path) {
      var segs = path.split("/");
      var last = segs[segs.length - 1] || "";
      name = last.replace(/\\.app$/i, "");
    }
    if (!name) continue;
    list.push({
      name: name,
      bundleId: bundleId,
      pid: pid,
      active: pid === frontPid,
      hidden: Boolean(a.hidden),
      path: path
    });
  }
  list.sort(function(x, y) {
    if (x.active !== y.active) return x.active ? -1 : 1;
    if (x.hidden !== y.hidden) return x.hidden ? 1 : -1;
    return x.name.localeCompare(y.name);
  });
  return JSON.stringify({ apps: list.slice(0, maxItems), count: list.length });
}
`;

const DOCK_APPS_JXA = `
function run(argv) {
  ObjC.import("Foundation");
  var maxItems = Math.min(80, Math.max(1, parseInt(argv[0], 10) || 40));
  var defaults = $.NSUserDefaults.alloc.initWithSuiteName("com.apple.dock");
  var raw = defaults ? defaults.arrayForKey("persistent-apps") : null;
  var out = [];
  if (raw) {
    var total = raw.count;
    for (var i = 0; i < total && out.length < maxItems; i++) {
      try {
        var item = raw.objectAtIndex(i);
        var tileData = item.objectForKey("tile-data");
        if (!tileData) continue;
        var labelObj = tileData.objectForKey("file-label");
        var bundleObj = tileData.objectForKey("bundle-identifier");
        var fileData = tileData.objectForKey("file-data");
        var urlObj = fileData ? fileData.objectForKey("_CFURLString") : null;
        var name = labelObj ? String(ObjC.unwrap(labelObj)) : "";
        var bundleId = bundleObj ? String(ObjC.unwrap(bundleObj)) : "";
        var path = "";
        if (urlObj) {
          var u = String(ObjC.unwrap(urlObj));
          try {
            var ns = $.NSURL.URLWithString(u);
            if (ns && ns.path) path = String(ObjC.unwrap(ns.path) || "");
          } catch (e) {}
          if (!path && u.indexOf("file://") === 0) {
            try { path = decodeURIComponent(u.slice(7)).replace(/\\/$/, ""); } catch (e) { path = u.slice(7); }
          }
        }
        if (!name && path) {
          var parts = path.replace(/\\/$/, "").split("/");
          name = (parts[parts.length - 1] || "").replace(/\\.app$/i, "");
        }
        if (!name) continue;
        out.push({ name: name, path: path, bundleId: bundleId });
      } catch (e) {}
    }
  }
  return JSON.stringify({ dockApps: out, count: out.length });
}
`;

const VALID_ACTIONS: ReadonlySet<string> = new Set<SystemSkillAction>([
  "volume",
  "media",
  "appearance",
  "finder_selection",
  "reveal_in_finder",
  "running_apps",
  "dock_apps",
  "notify",
  "front_window_info",
]);

const VALID_MEDIA_CMDS: ReadonlySet<string> = new Set<MediaCommand>(["play_pause", "next", "previous"]);
const VALID_APPEARANCE_MODES: ReadonlySet<string> = new Set<AppearanceMode>(["dark", "light", "toggle"]);

function sanitizeNotifyField(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\0/g, "").replace(/[\r\n]+/g, " ").trim().slice(0, maxLen);
}

// ── Main Entrypoint ─────────────────────────────────────────────────────

/**
 * Native macOS Atomic L0 System Skills (<30ms, zero mouse gymnastics).
 * Every `osascript` call uses a static script with strictly argv-parameterized inputs.
 */
export async function executeSystemSkill(
  params: SystemSkillParams,
  runners?: SystemSkillRunners,
): Promise<SystemSkillResult> {
  const action = params.action;
  if (!VALID_ACTIONS.has(action)) {
    return { ok: false, action, error: `不支持的系统技能：${String(action)}` };
  }

  const platform = runners?.platform ?? process.platform;
  if (platform !== "darwin") {
    return { ok: false, action, error: "原生 macOS 系统技能仅支持 macOS" };
  }

  const execOsa = runners?.execOsa ?? defaultExecOsa;

  if (action === "volume") {
    let levelArg = "";
    let deltaArg = "";
    let muteArg = "";

    if (params.level !== undefined) {
      if (typeof params.level !== "number" || !Number.isFinite(params.level)) {
        return { ok: false, action, error: "level 必须是 0..100 的数字" };
      }
      levelArg = String(Math.round(Math.min(100, Math.max(0, params.level))));
    } else if (params.delta !== undefined) {
      if (typeof params.delta !== "number" || !Number.isFinite(params.delta)) {
        return { ok: false, action, error: "delta 必须是有限数字" };
      }
      deltaArg = String(Math.round(Math.min(100, Math.max(-100, params.delta))));
    }

    if (params.mute !== undefined) {
      if (typeof params.mute !== "boolean") {
        return { ok: false, action, error: "mute 必须是布尔值" };
      }
      muteArg = params.mute ? "true" : "false";
    }

    const res = await runOsaJson<{ volume?: number; muted?: boolean }>(
      execOsa,
      VOLUME_APPLESCRIPT,
      [levelArg, deltaArg, muteArg],
      "AppleScript",
    );
    if (!res.ok) {
      return { ok: false, action, error: res.error };
    }
    return {
      ok: true,
      action,
      volume: typeof res.data.volume === "number" ? Math.round(res.data.volume) : undefined,
      muted: typeof res.data.muted === "boolean" ? res.data.muted : undefined,
    };
  }

  if (action === "media") {
    const cmd = params.cmd;
    if (!cmd || !VALID_MEDIA_CMDS.has(cmd)) {
      return { ok: false, action, error: "media 需要提供 cmd（play_pause / next / previous）" };
    }
    const res = await runOsaJson<{
      ok: boolean;
      player?: "Spotify" | "Music" | "system";
      playerState?: string;
      track?: string;
      error?: string;
    }>(execOsa, MEDIA_JXA, [cmd]);
    if (!res.ok) {
      return { ok: false, action, cmd, error: res.error };
    }
    if (!res.data.ok) {
      return {
        ok: false,
        action,
        cmd,
        error:
          res.data.error === "no_media_player"
            ? "未检测到正在运行的音乐播放器（Spotify 或 Apple Music）"
            : (res.data.error ?? "媒体控制失败"),
      };
    }
    return {
      ok: true,
      action,
      cmd,
      player: res.data.player,
      ...(res.data.playerState ? { playerState: res.data.playerState } : {}),
      ...(res.data.track ? { track: res.data.track } : {}),
    };
  }

  if (action === "appearance") {
    if (params.mode !== undefined && !VALID_APPEARANCE_MODES.has(params.mode)) {
      return { ok: false, action, error: "appearance.mode 必须是 dark / light / toggle" };
    }
    const res = await runOsaJson<{ darkMode?: boolean; mode?: "dark" | "light" }>(execOsa, APPEARANCE_JXA, [
      params.mode ?? "get",
    ]);
    if (!res.ok) {
      return { ok: false, action, error: res.error };
    }
    const darkMode = res.data.darkMode === true;
    return {
      ok: true,
      action,
      darkMode,
      mode: res.data.mode ?? (darkMode ? "dark" : "light"),
    };
  }

  if (action === "finder_selection") {
    const res = await runOsaJson<{ paths?: unknown; count?: number; truncated?: boolean }>(
      execOsa,
      FINDER_SELECTION_JXA,
      [String(MAX_FINDER_ITEMS)],
    );
    if (!res.ok) {
      return { ok: false, action, error: res.error };
    }
    const paths = Array.isArray(res.data.paths)
      ? res.data.paths.filter((p): p is string => typeof p === "string" && p.length > 0).slice(0, MAX_FINDER_ITEMS)
      : [];
    const count = typeof res.data.count === "number" ? res.data.count : paths.length;
    return {
      ok: true,
      action,
      paths,
      count,
      truncated: res.data.truncated === true || count > paths.length,
    };
  }

  if (action === "reveal_in_finder") {
    const rawPath = typeof params.path === "string" ? params.path.replace(/\0/g, "").trim() : "";
    if (!rawPath) {
      return { ok: false, action, error: "reveal_in_finder 需要提供非空的 path" };
    }
    const expanded =
      rawPath === "~"
        ? homedir()
        : rawPath.startsWith("~/")
          ? resolve(homedir(), rawPath.slice(2))
          : resolve(rawPath);
    const statPath = runners?.statPath ?? defaultStatPath;
    const info = statPath(expanded);
    if (!info.exists) {
      return { ok: false, action, path: expanded, error: `路径不存在：${expanded}` };
    }
    const useReveal = params.reveal === true || !info.isDirectory;
    const openArgs = useReveal ? ["-R", expanded] : [expanded];
    const execOpen = runners?.execOpen ?? defaultExecOpen;
    try {
      await execOpen(openArgs, OPEN_TIMEOUT_MS);
      return {
        ok: true,
        action,
        path: expanded,
        revealed: useReveal,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, action, path: expanded, error: msg.slice(0, 240) };
    }
  }

  if (action === "running_apps") {
    const res = await runOsaJson<{ apps?: unknown; count?: number }>(execOsa, RUNNING_APPS_JXA, [
      String(MAX_RUNNING_APPS),
    ]);
    if (!res.ok) {
      return { ok: false, action, error: res.error };
    }
    const apps: RunningAppInfo[] = [];
    if (Array.isArray(res.data.apps)) {
      for (const item of res.data.apps.slice(0, MAX_RUNNING_APPS)) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        const name = typeof obj.name === "string" ? obj.name.trim() : "";
        const pid = typeof obj.pid === "number" && Number.isFinite(obj.pid) ? Math.round(obj.pid) : 0;
        if (!name) continue;
        apps.push({
          name,
          pid,
          ...(typeof obj.bundleId === "string" && obj.bundleId ? { bundleId: obj.bundleId } : {}),
          ...(obj.active === true ? { active: true } : {}),
          ...(obj.hidden === true ? { hidden: true } : {}),
          ...(typeof obj.path === "string" && obj.path ? { path: obj.path } : {}),
        });
      }
    }
    return {
      ok: true,
      action,
      apps,
      count: typeof res.data.count === "number" ? res.data.count : apps.length,
    };
  }

  if (action === "dock_apps") {
    const res = await runOsaJson<{ dockApps?: unknown; count?: number }>(execOsa, DOCK_APPS_JXA, [
      String(MAX_DOCK_APPS),
    ]);
    if (!res.ok) {
      return { ok: false, action, error: res.error };
    }
    const dockApps: DockAppInfo[] = [];
    if (Array.isArray(res.data.dockApps)) {
      for (const item of res.data.dockApps.slice(0, MAX_DOCK_APPS)) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        const name = typeof obj.name === "string" ? obj.name.trim() : "";
        if (!name) continue;
        dockApps.push({
          name,
          ...(typeof obj.path === "string" && obj.path ? { path: obj.path } : {}),
          ...(typeof obj.bundleId === "string" && obj.bundleId ? { bundleId: obj.bundleId } : {}),
        });
      }
    }
    return {
      ok: true,
      action,
      dockApps,
      count: typeof res.data.count === "number" ? res.data.count : dockApps.length,
    };
  }

  if (action === "notify") {
    const message = sanitizeNotifyField(params.message, MAX_NOTIFY_MESSAGE);
    if (!message) {
      return { ok: false, action, error: "notify 需要提供非空的 message" };
    }
    const title = sanitizeNotifyField(params.title, MAX_NOTIFY_TITLE) || "LinkShell Dive";
    const subtitle = sanitizeNotifyField(params.subtitle, MAX_NOTIFY_SUBTITLE);
    const res = await runOsaJson<{ notified?: boolean }>(execOsa, NOTIFY_JXA, [title, message, subtitle]);
    if (!res.ok) {
      return { ok: false, action, error: res.error };
    }
    return {
      ok: true,
      action,
      notified: res.data.notified !== false,
    };
  }

  // front_window_info
  const res = await runOsaJson<{
    ok: boolean;
    app?: string;
    bundleId?: string;
    pid?: number;
    title?: string;
    error?: string;
  }>(execOsa, FRONT_WINDOW_JXA, []);
  if (!res.ok) {
    return { ok: false, action, error: res.error };
  }
  if (!res.data.ok) {
    return { ok: false, action, error: res.data.error ?? "无法获取前台窗口信息" };
  }
  return {
    ok: true,
    action,
    app: typeof res.data.app === "string" ? res.data.app : "",
    ...(typeof res.data.bundleId === "string" && res.data.bundleId ? { bundleId: res.data.bundleId } : {}),
    ...(typeof res.data.pid === "number" && res.data.pid > 0 ? { pid: res.data.pid } : {}),
    title: typeof res.data.title === "string" ? res.data.title : "",
  };
}
