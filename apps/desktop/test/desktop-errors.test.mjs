import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DESKTOP_ERROR_CODES,
  DesktopError,
  desktopError,
  desktopErrorCode,
  failureBody,
  failureReply,
  isDesktopErrorCode,
} from "../dist/main/errors.js";
import { localizeMainError, translateMain } from "../dist/main/locale.js";
import { PageVisibility } from "../dist/main/page-visibility.js";
import { WorkspacePolicy } from "../dist/main/policy.js";
import { validatePreviewPort } from "../dist/main/remote-port-proxy.js";

const here = dirname(fileURLToPath(import.meta.url));

test("desktopError keeps the Chinese message and carries a code and params", () => {
  const error = desktopError("loginItemFailed", "无法修改开机启动：denied", { detail: "denied" });
  assert.ok(error instanceof Error);
  assert.ok(error instanceof DesktopError);
  assert.equal(error.message, "无法修改开机启动：denied");
  assert.equal(error.code, "loginItemFailed");
  assert.deepEqual(error.params, { detail: "denied" });
  assert.equal(desktopErrorCode(error), "loginItemFailed");
  assert.equal(desktopErrorCode(new Error("x")), undefined);
  assert.equal(desktopError("pathGone", "这个位置已经不在了", {}).params, undefined);
});

test("failure replies survive structured cloning (IPC) with code and params intact", () => {
  const coded = failureReply(desktopError("installerDownloadFailed", "安装包下载失败（503）", { status: 503 }));
  const cloned = structuredClone(coded);
  assert.deepEqual(cloned, { ok: false, error: "安装包下载失败（503）", code: "installerDownloadFailed", params: { status: 503 } });

  // Text from the CLI or the Host is already worded: it travels without a code.
  assert.deepEqual(structuredClone(failureReply(new Error("Host 已停止"))), { ok: false, error: "Host 已停止" });
  assert.deepEqual(failureReply("plain"), { ok: false, error: "plain" });
  assert.deepEqual(failureBody("notFound", "未找到资源"), { error: "未找到资源", code: "notFound" });
});

test("codes are unique and the call sites throw coded errors", () => {
  assert.equal(new Set(DESKTOP_ERROR_CODES).size, DESKTOP_ERROR_CODES.length);
  assert.ok(isDesktopErrorCode("unsupported"));
  assert.ok(!isDesktopErrorCode("nope"));
  assert.throws(() => validatePreviewPort(0), (error) => error.code === "invalidPreviewPort" && error.message === "无效的预览端口号");
  assert.throws(() => WorkspacePolicy.readyURL("not json"), (error) => error.code === "workspaceInvalidAddress");
});

test("every main-process error keeps its Chinese text unchanged in the source", () => {
  const sources = ["main.ts", "management.ts", "updater-controller.ts", "workspace.ts", "windows-update.ts"]
    .map((file) => readFileSync(resolve(here, "../src/main", file), "utf8"))
    .join("\n");
  // The renderer's zh table and the main table repeat these; a reworded message must change both.
  for (const [code, text] of [
    ["unsupported", "不支持的操作"],
    ["pathGone", "这个位置已经不在了"],
    ["upgradeFailed", "更新未完成，请在终端运行 linkshell upgrade 查看详情。"],
    ["installerRunning", "安装程序仍在运行，请先回到安装窗口继续或关闭它"],
    ["workspaceExited", "工作台服务已退出，请重新连接。"],
  ]) {
    assert.ok(sources.includes(`desktopError("${code}", "${text}"`), code);
  }
});

test("errors the shell shows itself read in the window's language", () => {
  const failure = desktopError("workspaceStartFailed", "工作台启动失败：boom", { detail: "boom" });
  assert.equal(localizeMainError("zh", failure), "工作台启动失败：boom");
  assert.equal(localizeMainError("en", failure), "The workspace failed to start: boom");
  assert.equal(localizeMainError("ja", failure), "ワークスペースの起動に失敗しました：boom");
  // A code the shell's table does not word, and uncoded text, keep the message they came with.
  assert.equal(localizeMainError("en", desktopError("pathGone", "这个位置已经不在了")), "这个位置已经不在了");
  assert.equal(localizeMainError("en", new Error("CLI said no")), "CLI said no");
  assert.equal(localizeMainError("en", "raw"), "raw");
});

test("every error key in the shell's table names a real code and matches its zh text", () => {
  const source = readFileSync(resolve(here, "../src/main/locale.ts"), "utf8");
  const keys = [...new Set([...source.matchAll(/"error\.(\w+)":/g)].map((match) => match[1]))];
  assert.ok(keys.length > 0);
  for (const code of keys) {
    assert.ok(isDesktopErrorCode(code), code);
    for (const locale of ["en", "ja"]) {
      assert.notEqual(translateMain(locale, `error.${code}`), translateMain("zh", `error.${code}`), `${locale} ${code}`);
    }
  }
});

test("PageVisibility tells the page only when the answer changes", () => {
  const sent = [];
  const page = new PageVisibility((visible) => sent.push(visible));
  page.setWindowShown(true);
  page.setWindowShown(true);
  assert.deepEqual(sent, [true]);
  page.setLocked(true);
  page.setSuspended(true);
  page.setLocked(false);
  assert.deepEqual(sent, [true, false]);
  assert.equal(page.visible, false);
  page.setSuspended(false);
  assert.deepEqual(sent, [true, false, true]);
  page.setWindowShown(false);
  page.setLocked(true);
  assert.deepEqual(sent, [true, false, true, false]);
  // Focus means someone is there, even if the unlock was never reported.
  page.setWindowShown(true);
  assert.deepEqual(sent, [true, false, true, false]);
  page.userReturned();
  assert.deepEqual(sent, [true, false, true, false, true]);
  // A page that just loaded gets the state even though it did not change.
  page.resend();
  assert.deepEqual(sent, [true, false, true, false, true, true]);
});
