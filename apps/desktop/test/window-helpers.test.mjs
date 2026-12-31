import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreWindowBounds } from "../dist/main/window-bounds.js";
import { CommandQueue } from "../dist/main/command-queue.js";
import { approvalCommand, badgeCount, notificationContent, parseNotification, shouldNotify } from "../dist/main/notify.js";
import { localizeUpdaterMessage, normalizeMainLocale, translateMain } from "../dist/main/locale.js";
import { isOpenPathApp, openPathPlan } from "../dist/main/open-path.js";
import { SettingsStore } from "../dist/main/settings-store.js";
import { Summon, summonAction, summonChoices, summonShortcut } from "../dist/main/summon.js";
import { applyTaskbarProgress, applyWindowMeta, resolveTaskbarProgress } from "../dist/main/window-meta.js";
import { SidecarUnavailableError } from "../dist/main/workspace.js";

const MIN = { width: 940, height: 640 };
const FALLBACK = { width: 1280, height: 820 };
const laptop = { x: 0, y: 25, width: 1512, height: 920 };
const external = { x: 1512, y: 0, width: 2560, height: 1415 };

test("a frame saved on an unplugged monitor is centered on the remaining one, not restored off screen", () => {
  const saved = { x: 2000, y: 200, width: 1600, height: 1000 };
  assert.deepEqual(restoreWindowBounds(saved, [laptop, external], MIN, FALLBACK), { x: 2000, y: 200, width: 1600, height: 1000, maximized: false });
  const restored = restoreWindowBounds(saved, [laptop], MIN, FALLBACK);
  assert.equal(restored.x, undefined);
  assert.equal(restored.y, undefined);
  assert.ok(restored.width <= laptop.width && restored.height <= laptop.height);
});

test("a frame partly off its display is pulled back and shrunk to fit; a title row out of reach is not trusted", () => {
  const shifted = restoreWindowBounds({ x: 1200, y: 25, width: 1300, height: 900 }, [laptop], MIN, FALLBACK);
  assert.equal(shifted.x, laptop.width - 1300);
  assert.equal(shifted.y, 25);
  const titleAbove = restoreWindowBounds({ x: 100, y: -500, width: 1000, height: 800 }, [laptop], MIN, FALLBACK);
  assert.equal(titleAbove.x, undefined);
});

test("missing or broken saved state falls back to the default size and keeps the maximized flag", () => {
  assert.deepEqual(restoreWindowBounds(undefined, [laptop], MIN, FALLBACK), { width: 1280, height: 820, maximized: false });
  assert.deepEqual(restoreWindowBounds({ x: "a", width: 10, height: Number.NaN, maximized: true }, [laptop], MIN, FALLBACK), { width: 940, height: 820, maximized: true });
});

test("commands queued before the page is ready arrive in order; navigation keeps only its latest form", () => {
  const queue = new CommandQueue(4);
  queue.push({ command: "manage", page: "updates" });
  queue.push({ command: "close-tab" });
  queue.push({ command: "close-tab" });
  queue.push({ command: "open-session", computerKey: "a", sessionId: "1" });
  queue.push({ command: "manage", page: "settings" });
  queue.push({ command: "open-session", computerKey: "b", sessionId: "2" });
  assert.deepEqual(queue.drain(), [
    { command: "close-tab" },
    { command: "manage", page: "settings" },
    { command: "open-session", computerKey: "b", sessionId: "2" },
  ]);
  assert.equal(queue.size, 0);
  for (let index = 0; index < 10; index++) queue.push({ command: "fusion-like", index });
  assert.equal(queue.size, 4);
  assert.equal(queue.drain()[0].index, 6);
});

test("notifications only for someone who isn't looking, and only when allowed", () => {
  assert.equal(shouldNotify({ supported: true, enabled: true, focused: false, visible: true }), true);
  assert.equal(shouldNotify({ supported: true, enabled: true, focused: true, visible: false }), true);
  assert.equal(shouldNotify({ supported: true, enabled: true, focused: true, visible: true }), false);
  assert.equal(shouldNotify({ supported: true, enabled: false, focused: false, visible: false }), false);
  assert.equal(shouldNotify({ supported: false, enabled: true, focused: false, visible: false }), false);
});

test("a notification message is bounded and needs its session to be clickable", () => {
  const parsed = parseNotification({ id: "s1", title: "x".repeat(500), body: "line\nbreak", computerKey: "desktop:local", sessionId: "s1" });
  assert.equal(parsed.title.length, 120);
  assert.equal(parsed.body, "line break");
  assert.equal(parseNotification({ id: "s1", title: "t", body: "b", computerKey: "", sessionId: "s1" }), undefined);
  assert.equal(badgeCount(3.7), 3);
  assert.equal(badgeCount(-2), 0);
  assert.equal(badgeCount("3"), undefined);
});

test("Allow and Deny sit only beside a command shown whole, and answer that exact request", () => {
  const approval = { requestId: "r1", text: "npm test\n目录：/repo", allow: { optionId: "accept", label: "允许" }, reject: { optionId: "decline", label: "拒绝" } };
  const message = { id: "s1", title: "t", body: "等你确认 · repo", computerKey: "desktop:local", sessionId: "s1", approval };
  const request = parseNotification(message);
  assert.deepEqual(notificationContent(request, "darwin"), { title: "t", subtitle: "等你确认 · repo", body: "npm test\n目录：/repo", actions: [{ type: "button", text: "允许" }, { type: "button", text: "拒绝" }] });
  assert.equal(notificationContent(request, "linux").actions, undefined);
  assert.deepEqual(approvalCommand(request, 1), { command: "respond-permission", computerKey: "desktop:local", sessionId: "s1", requestId: "r1", optionId: "decline" });
  assert.equal(approvalCommand(request, 2), undefined);
  assert.equal(parseNotification({ ...message, approval: { ...approval, text: "x".repeat(400) } }).approval, undefined);
});

test("the global shortcut takes only the offered keys, keeps the old one when they are taken, and toggles", () => {
  assert.equal(summonShortcut("Alt+Space", "darwin"), "Alt+Space");
  assert.equal(summonShortcut("Command+Q", "darwin"), "");
  const held = new Set(["Alt+Command+L"]);
  const summon = new Summon({ register: (keys) => !held.has(keys) && !!held.add(keys), unregister: (keys) => held.delete(keys) }, () => {});
  assert.equal(summon.apply("Alt+Space"), true);
  assert.equal(summon.apply("Alt+Command+L"), false);
  assert.deepEqual([...held].sort(), ["Alt+Command+L", "Alt+Space"]);
  assert.equal(summon.apply(""), true);
  assert.deepEqual([...held], ["Alt+Command+L"]);
  assert.equal(summonAction({ visible: true, focused: true, minimized: false }), "hide");
  assert.equal(summonAction({ visible: true, focused: false, minimized: false }), "show");
  assert.equal(summonAction({ visible: false, focused: false, minimized: true }), "show");
});

test("the native shell's words follow the page's language, including Sparkle's progress", () => {
  assert.equal(normalizeMainLocale("en"), "en");
  assert.equal(normalizeMainLocale("fr"), undefined);
  assert.equal(translateMain("zh", "menu.settings"), "设置…");
  assert.equal(translateMain("en", "update.to", { version: "1.2.3" }), "Update to 1.2.3…");
  assert.equal(translateMain("ja", "menu.settings"), "設定…");
  // Updater progress used to fall back to English for ja.
  assert.equal(translateMain("ja", "win.progress", { percent: 40, received: 12, total: 30 }), "インストーラをダウンロードしています… 40%（12 / 30 MB）");
  assert.equal(localizeUpdaterMessage("ja", "正在下载 LinkShell 0.11.0… 40%（后台服务保持连接）"), "LinkShell 0.11.0 をダウンロードしています… 40%（サービスは接続したままです）");
  assert.equal(localizeUpdaterMessage("en", "可更新至 LinkShell 0.11.0"), "LinkShell 0.11.0 is available");
  assert.equal(localizeUpdaterMessage("zh", "可更新至 LinkShell 0.11.0"), "可更新至 LinkShell 0.11.0");
  assert.equal(localizeUpdaterMessage("en", "something new"), "something new");
});

test("open-in-editor never goes through a shell and accepts only the allow-listed apps", () => {
  assert.equal(isOpenPathApp("xcode"), true);
  assert.equal(isOpenPathApp("bash -c rm"), false);
  assert.deepEqual(openPathPlan("darwin", "xcode", "/tmp/a b;rm -rf"), { kind: "spawn", file: "/usr/bin/open", args: ["-a", "Xcode", "--", "/tmp/a b;rm -rf"] });
  assert.deepEqual(openPathPlan("darwin", "reveal", "/tmp"), { kind: "reveal" });
  assert.deepEqual(openPathPlan("linux", "vscode", "/tmp/a b"), { kind: "url", url: "vscode://file/tmp/a%20b" });
  assert.deepEqual(openPathPlan("darwin", "cursor", "/tmp/a b.ts", { line: 42 }), { kind: "url", url: "cursor://file/tmp/a%20b.ts:42:1" });
  assert.deepEqual(openPathPlan("win32", "vscode", "C:\\Users\\a b\\x"), { kind: "url", url: "vscode://file/C:/Users/a%20b/x" });
  assert.deepEqual(openPathPlan("win32", "zed", "C:\\Users\\a b\\x.py", { line: 18, column: 4 }), { kind: "url", url: "zed://file/C:/Users/a%20b/x.py:18:4" });
  assert.throws(() => openPathPlan("win32", "xcode", "C:\\x"));
});

test("SettingsStore serializes atomic writes and restores defaults cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "linkshell-settings-"));
  try {
    const store = new SettingsStore(() => dir);
    await store.load();
    assert.equal(store.appearance(), "system");
    assert.equal(store.opaqueWindow(), false);
    assert.equal(store.autoCheck(), true);
    assert.equal(store.updateChannel(), "stable");
    assert.equal(store.notifications(), true);

    store.set("appearance", "light");
    store.set("opaqueWindow", true);
    store.set("updateChannel", "beta");
    store.set("notifications", false);
    await Promise.all([store.save(), store.save(), store.save()]);

    const files = await readdir(dir);
    assert.deepEqual(files, ["desktop.json"]);

    const reloaded = new SettingsStore(() => dir);
    await reloaded.load();
    assert.equal(reloaded.appearance(), "light");
    assert.equal(reloaded.opaqueWindow(), true);
    assert.equal(reloaded.updateChannel(), "beta");
    assert.equal(reloaded.notifications(), false);
    assert.deepEqual(reloaded.snapshot(), {
      opaqueWindow: true,
      autoCheck: true,
      updateChannel: "beta",
      keepAwake: "smart",
      notifications: false,
      summonShortcut: "",
      summonChoices: [...summonChoices(process.platform)],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SidecarUnavailableError distinguishes transport fallback failures from real action errors", () => {
  const err = new SidecarUnavailableError("sidecar down");
  assert.equal(err instanceof Error, true);
  assert.equal(err instanceof SidecarUnavailableError, true);
  assert.equal(err.name, "SidecarUnavailableError");
  assert.equal(err.message, "sidecar down");
});

test("window meta updates title everywhere and guards macOS representedFilename/documentEdited strictly", () => {
  const calls = [];
  const win = {
    setTitle: (title) => calls.push(["title", title]),
    setDocumentEdited: (edited) => calls.push(["edited", edited]),
    setRepresentedFilename: (path) => calls.push(["path", path]),
  };

  applyWindowMeta(win, "darwin", { title: "Session\nName", documentEdited: true, representedPath: "/Users/me/repo" }, (p) => p === "/Users/me/repo");
  assert.deepEqual(calls, [
    ["title", "Session Name"],
    ["edited", true],
    ["path", "/Users/me/repo"],
  ]);

  calls.length = 0;
  // Missing or relative paths clear representedFilename cleanly instead of passing a bad path.
  applyWindowMeta(win, "darwin", { representedPath: "/does/not/exist" }, () => false);
  applyWindowMeta(win, "darwin", { representedPath: "relative/path" }, () => true);
  applyWindowMeta(win, "darwin", { representedPath: null }, () => true);
  assert.deepEqual(calls, [
    ["path", ""],
    ["path", ""],
    ["path", ""],
  ]);

  calls.length = 0;
  // Non-darwin updates title only; never touches macOS-only APIs.
  applyWindowMeta(win, "win32", { title: "Win Session", documentEdited: true, representedPath: "/Users/me/repo" }, () => true);
  assert.deepEqual(calls, [["title", "Win Session"]]);
});

test("taskbar progress enforces strict win32 vs darwin guards (never passes 2/indeterminate on macOS)", () => {
  assert.deepEqual(resolveTaskbarProgress("win32", "waiting"), { progress: 1, options: { mode: "paused" } });
  assert.deepEqual(resolveTaskbarProgress("win32", "running"), { progress: 2, options: { mode: "indeterminate" } });
  assert.deepEqual(resolveTaskbarProgress("win32", "running", 0.4), { progress: 0.4, options: { mode: "normal" } });
  assert.deepEqual(resolveTaskbarProgress("win32", "none"), { progress: -1 });

  // macOS NEVER receives 2 or indeterminate; only explicit 0..1 numbers are forwarded.
  assert.deepEqual(resolveTaskbarProgress("darwin", "waiting"), { progress: -1 });
  assert.deepEqual(resolveTaskbarProgress("darwin", "running"), { progress: -1 });
  assert.deepEqual(resolveTaskbarProgress("darwin", "running", 2), { progress: -1 });
  assert.deepEqual(resolveTaskbarProgress("darwin", "running", 0.65), { progress: 0.65 });
  assert.deepEqual(resolveTaskbarProgress("darwin", "none", 0.65), { progress: -1 });
  assert.equal(resolveTaskbarProgress("darwin", "invalid"), undefined);

  const progressCalls = [];
  const win = {
    setTitle: () => {},
    setProgressBar: (...args) => progressCalls.push(args),
  };
  applyTaskbarProgress(win, "win32", { state: "waiting" });
  applyTaskbarProgress(win, "win32", { state: "running" });
  applyTaskbarProgress(win, "darwin", { state: "running" });
  applyTaskbarProgress(win, "darwin", { state: "running", value: 0.5 });
  assert.deepEqual(progressCalls, [
    [1, { mode: "paused" }],
    [2, { mode: "indeterminate" }],
    [-1],
    [0.5],
  ]);
});
