import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTrayMenuEntries, serviceQuitLabels } from "../dist/main/menubar.js";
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
