import { z } from "zod";
import type { AttentionPhase } from "./live-activity.js";
import type { ToolKind } from "./model.js";

/**
 * The languages the phone app speaks. Text that the host composes for a phone (Live Activity
 * pushes while the app is not running) and text the phone composes for its Watch and Lock Screen
 * come from this one table, so both sides say the same thing. Chinese is the source language and
 * the default: a device that never said which language it uses gets exactly what it got before.
 */
export const textLocaleSchema = z.enum(["zh", "en", "ja"]);
// Fields carrying it use `.optional().catch(undefined)`: a language a newer app adds reads as none
// (Chinese) here instead of failing the whole registration.
export type TextLocale = z.infer<typeof textLocaleSchema>;

export interface LocalizedText {
  zh: string;
  en: string;
  ja: string;
}

export function pickText(locale: TextLocale | undefined, text: LocalizedText): string {
  return text[locale ?? "zh"] || text.zh;
}

/** An unknown or missing value is Chinese: older devices send none. */
export function textLocale(value: unknown): TextLocale {
  return value === "en" || value === "ja" ? value : "zh";
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** Every string here fits a Watch row, a complication or a Lock Screen line in all three languages. */
export const WIRE_TEXT = {
  toolVerb: {
    read: { zh: "读取", en: "Reading", ja: "読み込み" },
    edit: { zh: "编辑", en: "Editing", ja: "編集" },
    delete: { zh: "删除", en: "Deleting", ja: "削除" },
    move: { zh: "移动", en: "Moving", ja: "移動" },
    search: { zh: "搜索", en: "Searching", ja: "検索" },
    execute: { zh: "运行", en: "Running", ja: "実行" },
    think: { zh: "思考", en: "Thinking", ja: "思考" },
    fetch: { zh: "获取", en: "Fetching", ja: "取得" },
    switch_mode: { zh: "切换模式", en: "Switching mode", ja: "モード切替" },
  } satisfies Record<Exclude<ToolKind, "other">, LocalizedText>,
  activityRunning: { zh: "正在运行…", en: "Running…", ja: "実行中…" },
  activityThinking: { zh: "思考中…", en: "Thinking…", ja: "思考中…" },
  activityResponding: { zh: "正在回复…", en: "Replying…", ja: "返信中…" },
  activityTool: { zh: "正在使用工具…", en: "Using a tool…", ja: "ツールを使用中…" },
  progressFind: { zh: "正在查找项目文件与代码", en: "Searching project files", ja: "プロジェクトのファイルを検索中" },
  progressRead: { zh: "正在阅读项目文件", en: "Reading project files", ja: "プロジェクトのファイルを読み込み中" },
  progressGit: { zh: "正在检查分支与代码改动", en: "Checking branch and changes", ja: "ブランチと変更を確認中" },
  progressTest: { zh: "正在运行测试", en: "Running tests", ja: "テストを実行中" },
  progressTypecheck: { zh: "正在检查类型", en: "Type checking", ja: "型チェック中" },
  progressLint: { zh: "正在检查代码规范", en: "Linting", ja: "Lint を実行中" },
  progressBuild: { zh: "正在构建项目", en: "Building the project", ja: "プロジェクトをビルド中" },
  progressInstall: { zh: "正在准备项目依赖", en: "Installing dependencies", ja: "依存関係を準備中" },
  progressIOSBuild: { zh: "正在构建 iOS 应用", en: "Building the iOS app", ja: "iOS アプリをビルド中" },
  progressScript: { zh: "正在执行脚本", en: "Running a script", ja: "スクリプトを実行中" },
  progressFetch: { zh: "正在获取资料", en: "Fetching data", ja: "データを取得中" },
  choiceAllow: { zh: "允许", en: "Allow", ja: "許可" },
  choiceAllowSession: { zh: "本会话都允许", en: "Allow in Session", ja: "このセッションは許可" },
  choiceAllowTurn: { zh: "本轮允许", en: "Allow This Turn", ja: "このターンは許可" },
  choiceAllowAlways: { zh: "总是允许", en: "Always Allow", ja: "常に許可" },
  choiceReject: { zh: "拒绝", en: "Decline", ja: "拒否" },
  choiceRejectStop: { zh: "拒绝并停止", en: "Decline & Stop", ja: "拒否して停止" },
  choiceRejectAlways: { zh: "总是拒绝", en: "Always Decline", ja: "常に拒否" },
  untitledSession: { zh: "新会话", en: "Untitled Session", ja: "新しいセッション" },
  terminal: { zh: "终端", en: "Terminal", ja: "ターミナル" },
  terminalInterrupted: { zh: "电脑重启时中断", en: "Interrupted by a restart", ja: "再起動で中断" },
  terminalExited: (code: number): LocalizedText => ({ zh: `已退出 · 代码 ${code}`, en: `Exited · code ${code}`, ja: `終了 · コード ${code}` }),
  terminalEnded: { zh: "已结束", en: "Ended", ja: "終了" },
  terminalRunning: (command: string): LocalizedText => ({ zh: `正在运行 ${command}`, en: `Running ${command}`, ja: `${command} を実行中` }),
  terminalIdle: { zh: "空闲", en: "Idle", ja: "待機中" },
  terminalBusy: { zh: "终端运行中", en: "Terminal running", ja: "ターミナル実行中" },
  needsApproval: { zh: "需要你的确认", en: "Needs your approval", ja: "承認が必要です" },
  turnDone: { zh: "本轮任务已结束", en: "This turn is done", ja: "このターンが完了しました" },
  turnFailedOpen: { zh: "执行出错，打开任务查看", en: "Failed. Open it for details", ja: "エラー。開いて確認してください" },
  lastTurnFailed: { zh: "上一轮执行出错", en: "The last turn failed", ja: "前のターンでエラー" },
  goal: (objective: string): LocalizedText => ({ zh: `目标 · ${objective}`, en: `Goal · ${objective}`, ja: `ゴール · ${objective}` }),
  /** The card the host leaves when every task is over. */
  endedTitle: { zh: "任务已结束", en: "Tasks ended", ja: "タスクが終了しました" },
  endedSubtitle: { zh: "打开 App 查看结果", en: "Open the app to see results", ja: "アプリを開いて結果を確認" },
  /** The card a newer Live Activity replaces. */
  supersededTitle: { zh: "任务已更新", en: "Task updated", ja: "タスクを更新しました" },
  supersededSubtitle: { zh: "已在最新实时活动中继续显示", en: "Continues in the latest Live Activity", ja: "最新のライブアクティビティに引き継ぎました" },
  /** The Watch's conversation view. */
  waitingForAnswer: { zh: "Agent 正在等待你的回答", en: "The agent is waiting for your answer", ja: "Agent が回答を待っています" },
  needsPermission: { zh: "需要你的权限确认", en: "Needs your permission", ja: "権限の確認が必要です" },
  itemTask: { zh: "任务", en: "Task", ja: "タスク" },
  itemWaitingPermission: { zh: "等待权限确认", en: "Waiting for permission", ja: "権限の確認待ち" },
  itemRunCommand: { zh: "执行命令", en: "Run command", ja: "コマンド実行" },
  itemError: { zh: "报错信息", en: "Error", ja: "エラー" },
  itemLatestReply: { zh: "最新回复", en: "Latest reply", ja: "最新の返信" },
  waitingOnComputer: { zh: "在电脑终端等待确认 · 可接管后在腕表处理", en: "Waiting on the computer · Take over to answer", ja: "コンピュータで確認待ち · 引き継いで操作" },
  omitted: (count: number): LocalizedText => ({ zh: `（中间略去 ${count} 字）`, en: `(${count} characters omitted)`, ja: `（中略 ${count} 文字）` }),
  statusDisconnected: { zh: "连接中断 · 正在重连", en: "Disconnected · Reconnecting", ja: "切断 · 再接続中" },
  statusWaiting: (n: number): LocalizedText => ({ zh: `${n} 项等待你的确认`, en: `${n} waiting for you`, ja: `確認待ち ${n} 件` }),
  statusFailed: (n: number): LocalizedText => ({ zh: `${n} 项执行出错`, en: `${n} failed`, ja: `エラー ${n} 件` }),
  statusRunning: (n: number): LocalizedText => ({ zh: `${n} 项任务正在运行`, en: `${n} running`, ja: `実行中 ${n} 件` }),
  statusAllDone: { zh: "全部任务已就绪", en: "All caught up", ja: "すべて完了" },
  statusNoTasks: { zh: "暂无活跃任务", en: "No active tasks", ja: "アクティブなタスクはありません" },
  computer: { zh: "电脑", en: "Computer", ja: "コンピュータ" },
  imagesSent: (n: number): LocalizedText => ({ zh: `发送了 ${n} 张图片`, en: `Sent ${n} ${plural(n, "image", "images")}`, ja: `画像を ${n} 枚送信` }),
} as const;

/** What a Live Activity started by a push says before the app has run, by phase (the push service's own Chinese copy, in every language). */
export function liveActivityStartText(phase: AttentionPhase): { title: LocalizedText; subtitle: LocalizedText } {
  switch (phase) {
    case "waiting_for_approval":
      return { title: WIRE_TEXT.needsApproval, subtitle: { zh: "打开 LinkShell 处理权限请求", en: "Open LinkShell to respond", ja: "LinkShell を開いて対応してください" } };
    case "waiting_for_input":
      return { title: { zh: "需要你回答", en: "Needs your answer", ja: "回答が必要です" }, subtitle: WIRE_TEXT.waitingForAnswer };
    case "failed":
      return { title: { zh: "任务遇到问题", en: "A task hit a problem", ja: "タスクで問題が発生しました" }, subtitle: { zh: "打开 LinkShell 查看详情", en: "Open LinkShell for details", ja: "LinkShell を開いて詳細を確認" } };
    case "completed":
      return { title: WIRE_TEXT.turnDone, subtitle: { zh: "打开 LinkShell 查看结果", en: "Open LinkShell to see the result", ja: "LinkShell を開いて結果を確認" } };
    case "starting":
      return { title: { zh: "新任务已启动", en: "New task started", ja: "新しいタスクを開始しました" }, subtitle: { zh: "Agent 正在后台启动任务…", en: "The agent is starting in the background…", ja: "Agent がバックグラウンドで起動中…" } };
    case "stale":
      return { title: { zh: "电脑连接状态更新", en: "Computer connection changed", ja: "コンピュータの接続が変わりました" }, subtitle: { zh: "打开 LinkShell 重新连接电脑", en: "Open LinkShell to reconnect", ja: "LinkShell を開いて再接続" } };
    case "running":
      return { title: { zh: "后台任务进行中", en: "Task running in the background", ja: "バックグラウンドで実行中" }, subtitle: { zh: "Agent 正在后台执行任务…", en: "The agent is working in the background…", ja: "Agent がバックグラウンドで作業中…" } };
  }
}
