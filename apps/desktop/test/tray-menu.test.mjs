import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ATTENTION_ITEM_ID_PREFIX,
  buildApplicationMenuTemplate,
  buildTrayMenuEntries,
  menuBarBadgeForAttention,
  menuBarTooltipForAttention,
  parseMenuBarAttention,
  serviceQuitLabels,
} from "../dist/main/menubar.js";
import { translateMain } from "../dist/main/locale.js";
import { SettingsStore } from "../dist/main/settings-store.js";

test("tray menu adapts Quit label and exposes quit-all in service mode", () => {
  const appEntries = buildTrayMenuEntries({
    hostMode: "app",
    locale: "zh",
    openLabel: "打开 LinkShell",
    settingsLabel: "设置",
    updateLabel: "检查更新…",
    defaultQuitLabel: "退出 LinkShell",
  });
  assert.deepEqual(
    appEntries.filter((item) => !("separator" in item)).map((item) => [item.id, item.label]),
    [
      ["open", "打开 LinkShell"],
      ["manage", "设置"],
      ["update", "检查更新…"],
      ["quit", "退出 LinkShell"],
    ],
  );

  const serviceEntries = buildTrayMenuEntries({
    hostMode: "service",
    locale: "zh",
    openLabel: "打开 LinkShell",
    settingsLabel: "设置",
    updateLabel: "检查更新…",
    defaultQuitLabel: "退出 LinkShell",
  });
  assert.deepEqual(
    serviceEntries.filter((item) => !("separator" in item)).map((item) => [item.id, item.label]),
    [
      ["open", "打开 LinkShell"],
      ["manage", "设置"],
      ["update", "检查更新…"],
      ["quit", "退出桌面窗口（保持后台服务运行）"],
      ["quit-all", "停止后台服务并退出"],
    ],
  );

  assert.equal(serviceQuitLabels("en").quitWindow, "Quit Desktop Window (Keep Service Running)");
  assert.equal(serviceQuitLabels("en").quitAll, "Stop Background Service and Quit");
  assert.equal(serviceQuitLabels("ja").quitAll, "バックグラウンドサービスを停止して終了");
});

test("SettingsStore persists hostMode cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "linkshell-desktop-settings-"));
  try {
    const store = new SettingsStore(() => dir);
    await store.load();
    assert.equal(store.hostMode(), undefined);
    store.setHostMode("service");
    await store.save();

    const reloaded = new SettingsStore(() => dir);
    await reloaded.load();
    assert.equal(reloaded.hostMode(), "service");
    assert.equal(reloaded.snapshot().hostMode, "service");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tray menu prepends waiting and running sessions with overflow submenu and status badge", () => {
  const parsed = parseMenuBarAttention({
    waitingCount: 2,
    runningCount: 5,
    items: [
      { id: "w1", label: "Approve migration", kind: "waiting", computerKey: "desktop:local", sessionId: "s1" },
      { id: "w2", label: "Confirm deploy", kind: "waiting", computerKey: "desktop:local", sessionId: "s2" },
      { id: "r1", label: "Run unit tests", kind: "running", computerKey: "desktop:local", sessionId: "s3" },
      { id: "r2", label: "Build iOS", kind: "running", computerKey: "desktop:local", sessionId: "s4" },
      { id: "r3", label: "Build macOS", kind: "running", computerKey: "desktop:local", sessionId: "s5" },
      { id: "r4", label: "Lint packages", kind: "running", computerKey: "desktop:local", sessionId: "s6" },
      { id: "r5", label: "Generate docs", kind: "running", computerKey: "desktop:local", sessionId: "s7" },
    ],
  });

  assert.equal(menuBarBadgeForAttention(parsed), "waiting");
  assert.equal(menuBarTooltipForAttention(parsed, "en"), "LinkShell — 2 waiting, 5 running");
  assert.equal(menuBarBadgeForAttention({ waitingCount: 0, runningCount: 1, items: [] }), "running");
  assert.equal(menuBarBadgeForAttention({ waitingCount: 0, runningCount: 0, items: [] }), "none");

  const entries = buildTrayMenuEntries({
    hostMode: "app",
    locale: "en",
    openLabel: "Open LinkShell",
    settingsLabel: "Settings",
    updateLabel: "Check for Updates…",
    defaultQuitLabel: "Quit LinkShell",
    attention: parsed,
  });

  assert.deepEqual(entries[0], { header: true, label: "Waiting (2)" });
  assert.deepEqual(entries[1], { id: `${ATTENTION_ITEM_ID_PREFIX}w1`, label: "Approve migration" });
  assert.deepEqual(entries[3], { header: true, label: "Running (5)" });
  const overflow = entries.find((item) => "submenu" in item && Array.isArray(item.submenu));
  assert.ok(overflow && "submenu" in overflow);
  assert.equal(overflow.label, "More Sessions (1)");
  assert.deepEqual(overflow.submenu, [{ id: `${ATTENTION_ITEM_ID_PREFIX}r5`, label: "Generate docs" }]);
});

test("macOS application menu exposes localized File/View/Go/Help commands without hijacking Cmd+[ / Cmd+]", () => {
  const dispatched = [];
  let shown = 0;
  const template = buildApplicationMenuTemplate({
    hostMode: "app",
    locale: "en",
    packaged: true,
    t: (key, params) => translateMain("en", key, params),
    openManagement: () => {},
    showWindow: () => { shown += 1; },
    checkUpdates: () => {},
    closeTab: () => {},
    toggleFullScreen: () => {},
    command: (detail) => dispatched.push(detail),
    quit: () => {},
    quitAll: () => {},
  });

  assert.deepEqual(
    template.map((menu) => menu.label),
    ["LinkShell", "File", "Edit", "View", "Go", "Window", "Help"],
  );

  const findItem = (menuLabel, itemLabel) => {
    const top = template.find((entry) => entry.label === menuLabel);
    return Array.isArray(top?.submenu) ? top.submenu.find((entry) => entry.label === itemLabel) : undefined;
  };

  const back = findItem("Go", "Back");
  const forward = findItem("Go", "Forward");
  assert.equal(back?.accelerator, "CmdOrCtrl+[");
  assert.equal(back?.registerAccelerator, false);
  assert.equal(forward?.accelerator, "CmdOrCtrl+]");
  assert.equal(forward?.registerAccelerator, false);

  const menuChecks = [
    ["File", "New Session", "new-session"],
    ["File", "Reopen Closed Tab", "reopen-closed-tab"],
    ["View", "Toggle Sidebar", "toggle-sidebar"],
    ["View", "Toggle Inspector", "toggle-inspector"],
    ["View", "Toggle Bottom Terminal", "toggle-bottom-terminal"],
    ["Go", "Command Center…", "command-center"],
    ["Go", "Back", "go-back"],
    ["Go", "Forward", "go-forward"],
    ["Help", "Keyboard Shortcuts", "shortcuts-help"],
  ];

  for (const [topLabel, itemLabel, expectedCommand] of menuChecks) {
    const item = findItem(topLabel, itemLabel);
    assert.ok(item && typeof item.click === "function", `missing click handler for ${topLabel} > ${itemLabel}`);
    item.click();
    assert.deepEqual(dispatched.at(-1), { command: expectedCommand });
  }
  assert.equal(shown, menuChecks.length);

  // Verify zh and ja menu labels compile and translate cleanly.
  assert.equal(translateMain("zh", "menu.go"), "前往");
  assert.equal(translateMain("zh", "menu.help"), "帮助");
  assert.equal(translateMain("ja", "menu.file"), "ファイル");
  assert.equal(translateMain("ja", "menu.go"), "移動");
  assert.equal(translateMain("ja", "menu.help"), "ヘルプ");
});
