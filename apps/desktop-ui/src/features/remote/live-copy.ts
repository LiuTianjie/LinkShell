import type { Locale } from "@linkshell/client-core";
import { getDesktopLocale } from "../../core/i18n";

export interface LiveCopy {
  entryLabel: string;
  entryTooltip: string;
  voiceHandsFree: string;
  voicePtt: string;
  voicePttTalking: string;
  voicePttHoldHint: string;
  micMute: string;
  micUnmute: string;
  steerTrigger: string;
  steerPlaceholder: string;
  steerSend: string;
  stopLabel: string;
  stopTooltip: string;
  settingsLabel: string;
  settingsTitle: string;
  modelLabel: string;
  budgetLabel: string;
  apiKeyLabel: string;
  apiKeyPlaceholder: string;
  apiKeySave: string;
  apiKeySaving: string;
  apiKeyConfigured: string;
  apiKeyMissing: string;
  apiKeySavedNote: string;
  apiKeyClear: string;
  permissionAxMissing: string;
  permissionRecordingMissing: string;
  confirmAllow: string;
  confirmDeny: string;
  confirmRemember: string;
  confirmTitle: string;
  stateConnecting: string;
  stateListening: string;
  stateStandby: string;
  stateThinking: string;
  stateSpeaking: string;
  stateActing: string;
  stateAwaitingConfirm: string;
  stateOverride: string;
  statePrivacy: string;
  stateEmergencyStop: string;
  stateError: string;
  privacyReasons: Record<string, string>;
  dockLabel: string;
  transcriptLabel: string;
  costLabel: string;
  micUnavailable: string;
  bubbleUserPrefix: string;
  bubbleAssistantPrefix: string;
  bubbleActionPrefix: string;
  memoryPromptTitle: string;
  memoryPromptDesc: string;
  memoryIncludeBookmarks: string;
  memoryDismiss: string;
  memoryScanAction: string;
  memoryScanning: string;
  memoryScanDone: (projects: number, apps: number) => string;
  memorySectionTitle: string;
  memoryPlaceholder: string;
  memorySave: string;
  memorySaving: string;
  memorySavedNote: string;
  memoryRescan: string;
  memoryClear: string;
  memoryCounts: (projects: number, apps: number, urls: number) => string;
}

const ZH: LiveCopy = {
  entryLabel: "Dive",
  entryTooltip: "开启 Dive 实时语音与屏幕助手",
  voiceHandsFree: "免提",
  voicePtt: "按住说",
  voicePttTalking: "说话中",
  voicePttHoldHint: "按住空格键或按钮说话，松开发送",
  micMute: "静音麦克风",
  micUnmute: "开启麦克风",
  steerTrigger: "插话",
  steerPlaceholder: "输入指令引导 Dive…",
  steerSend: "发送",
  stopLabel: "停止",
  stopTooltip: "停止 Dive (双击 Esc)",
  settingsLabel: "Dive 设置",
  settingsTitle: "模型与密钥",
  modelLabel: "模型",
  budgetLabel: "会话预算 (USD)",
  apiKeyLabel: "API Key",
  apiKeyPlaceholder: "粘贴新密钥，仅保存在本机钥匙串",
  apiKeySave: "保存密钥",
  apiKeySaving: "保存中…",
  apiKeyConfigured: "已配置",
  apiKeyMissing: "未配置",
  apiKeySavedNote: "已安全写入远端本机钥匙串",
  apiKeyClear: "清除",
  permissionAxMissing: "远端未授予辅助功能权限，Dive 暂无法执行点击或输入",
  permissionRecordingMissing: "远端未授予屏幕录制权限",
  confirmAllow: "允许",
  confirmDeny: "拒绝",
  confirmRemember: "本会话不再询问",
  confirmTitle: "需要确认操作",
  stateConnecting: "连接中",
  stateListening: "聆听中",
  stateStandby: "待命中",
  stateThinking: "思考中",
  stateSpeaking: "说话中",
  stateActing: "执行中",
  stateAwaitingConfirm: "待确认",
  stateOverride: "已接管",
  statePrivacy: "隐私暂停",
  stateEmergencyStop: "已急停",
  stateError: "异常",
  privacyReasons: {
    secure_input: "检测到安全输入，已暂停画面与操作",
    password_app: "检测到密码应用，已自动避让",
    secure_field: "焦点位于密码输入框，已自动避让",
    screen_locked: "远端屏幕已锁定",
  },
  dockLabel: "Dive 控制条",
  transcriptLabel: "实时字幕",
  costLabel: "会话费用",
  micUnavailable: "无法访问麦克风",
  bubbleUserPrefix: "你：",
  bubbleAssistantPrefix: "Dive：",
  bubbleActionPrefix: "⚡ ",
  memoryPromptTitle: "让 Dive 先了解一下你的工作台？",
  memoryPromptDesc: "后台扫描常用项目、软件与活跃会话（纯本机脱敏）",
  memoryIncludeBookmarks: "含浏览器书签",
  memoryDismiss: "暂不需要",
  memoryScanAction: "后台了解我",
  memoryScanning: "正在后台了解工作台…",
  memoryScanDone: (projects, apps) => `已认识你的 ${projects} 个项目与 ${apps} 个常用软件`,
  memorySectionTitle: "个人记忆 (Dive Memory)",
  memoryPlaceholder: "尚无记忆内容，可点击「重新扫描」或手动编辑 dive-memory.md（带 [pin] 的行永不被淘汰）",
  memorySave: "保存记忆",
  memorySaving: "保存中…",
  memorySavedNote: "已保存至 dive-memory.md",
  memoryRescan: "重新扫描",
  memoryClear: "清空记忆",
  memoryCounts: (projects, apps, urls) => `${projects} 项目 · ${apps} 软件 · ${urls} 链接`,
};

const EN: LiveCopy = {
  entryLabel: "Dive",
  entryTooltip: "Start Dive real-time voice & screen assistant",
  voiceHandsFree: "Hands-Free",
  voicePtt: "PTT",
  voicePttTalking: "Talking",
  voicePttHoldHint: "Hold Space or button to talk",
  micMute: "Mute microphone",
  micUnmute: "Unmute microphone",
  steerTrigger: "Steer",
  steerPlaceholder: "Send quick instruction…",
  steerSend: "Send",
  stopLabel: "Stop",
  stopTooltip: "Stop Dive (double-Esc)",
  settingsLabel: "Dive settings",
  settingsTitle: "Model & Key",
  modelLabel: "Model",
  budgetLabel: "Session budget (USD)",
  apiKeyLabel: "API Key",
  apiKeyPlaceholder: "Paste key (stored in remote Keychain only)",
  apiKeySave: "Save key",
  apiKeySaving: "Saving…",
  apiKeyConfigured: "Configured",
  apiKeyMissing: "Not set",
  apiKeySavedNote: "Saved securely to remote Keychain",
  apiKeyClear: "Clear",
  permissionAxMissing: "Accessibility not granted; Dive cannot click or type yet",
  permissionRecordingMissing: "Screen Recording permission missing",
  confirmAllow: "Allow",
  confirmDeny: "Deny",
  confirmRemember: "Allow for session",
  confirmTitle: "Confirm action",
  stateConnecting: "Connecting",
  stateListening: "Listening",
  stateStandby: "Standby",
  stateThinking: "Thinking",
  stateSpeaking: "Speaking",
  stateActing: "Acting",
  stateAwaitingConfirm: "Confirm",
  stateOverride: "Override",
  statePrivacy: "Privacy paused",
  stateEmergencyStop: "Stopped",
  stateError: "Error",
  privacyReasons: {
    secure_input: "Secure input active — paused",
    password_app: "Password manager detected — paused",
    secure_field: "Password field focused — paused",
    screen_locked: "Remote screen is locked",
  },
  dockLabel: "Dive control bar",
  transcriptLabel: "Dive transcript",
  costLabel: "Session cost",
  micUnavailable: "Microphone unavailable",
  bubbleUserPrefix: "You: ",
  bubbleAssistantPrefix: "Dive: ",
  bubbleActionPrefix: "⚡ ",
  memoryPromptTitle: "Let Dive learn your workspace?",
  memoryPromptDesc: "Scans frequent projects, apps, and active sessions in the background (local & sanitized).",
  memoryIncludeBookmarks: "Include browser bookmarks",
  memoryDismiss: "Not now",
  memoryScanAction: "Learn in background",
  memoryScanning: "Learning your workspace in the background…",
  memoryScanDone: (projects, apps) => `Learned ${projects} projects and ${apps} apps`,
  memorySectionTitle: "Personal Memory (Dive Memory)",
  memoryPlaceholder: "No memory yet. Click Rescan or edit dive-memory.md ([pin] lines are never evicted).",
  memorySave: "Save memory",
  memorySaving: "Saving…",
  memorySavedNote: "Saved to dive-memory.md",
  memoryRescan: "Rescan",
  memoryClear: "Clear memory",
  memoryCounts: (projects, apps, urls) => `${projects} projects · ${apps} apps · ${urls} links`,
};

const JA: LiveCopy = {
  ...EN,
  entryTooltip: "Dive リアルタイム音声・画面アシスタントを開始",
  voiceHandsFree: "ハンズフリー",
  voicePtt: "PTT",
  voicePttTalking: "発話中",
  voicePttHoldHint: "Space キーまたはボタン長押しで話す",
  micMute: "マイクをミュート",
  micUnmute: "マイクをオン",
  steerTrigger: "指示",
  steerPlaceholder: "Dive に短い指示を送る…",
  steerSend: "送信",
  stopLabel: "停止",
  stopTooltip: "Dive を停止 (Esc 2回)",
  settingsLabel: "Dive 設定",
  settingsTitle: "モデルとキー",
  modelLabel: "モデル",
  budgetLabel: "セッション予算 (USD)",
  apiKeyPlaceholder: "キーを貼り付け（リモートのキーチェーンにのみ保存）",
  apiKeySave: "保存",
  apiKeySaving: "保存中…",
  apiKeyConfigured: "設定済み",
  apiKeyMissing: "未設定",
  apiKeySavedNote: "リモートのキーチェーンに保存しました",
  apiKeyClear: "削除",
  permissionAxMissing: "アクセシビリティ権限がないため、Dive は操作を実行できません",
  permissionRecordingMissing: "画面収録権限がありません",
  confirmAllow: "許可",
  confirmDeny: "拒否",
  confirmRemember: "このセッション中は確認しない",
  confirmTitle: "操作の確認",
  stateConnecting: "接続中",
  stateListening: "聴取中",
  stateStandby: "待機中",
  stateThinking: "思考中",
  stateSpeaking: "発話中",
  stateActing: "実行中",
  stateAwaitingConfirm: "確認待ち",
  stateOverride: "手動操作中",
  statePrivacy: "プライバシー一時停止",
  stateEmergencyStop: "緊急停止",
  stateError: "エラー",
  privacyReasons: {
    secure_input: "セキュリティ入力を検出しました",
    password_app: "パスワードアプリを検出しました",
    secure_field: "パスワード欄のため一時停止中",
    screen_locked: "リモート画面がロックされています",
  },
  dockLabel: "Dive コントロールバー",
  transcriptLabel: "字幕",
  costLabel: "セッション費用",
  micUnavailable: "マイクを利用できません",
  bubbleUserPrefix: "あなた: ",
  bubbleAssistantPrefix: "Dive: ",
  bubbleActionPrefix: "⚡ ",
  memoryPromptTitle: "Dive にワークスペースを事前学習させますか？",
  memoryPromptDesc: "よく使うプロジェクト・アプリ・セッションをバックグラウンドでスキャンします（ローカル匿名化）。",
  memoryIncludeBookmarks: "ブラウザのブックマークを含める",
  memoryDismiss: "今はしない",
  memoryScanAction: "バックグラウンドで学習",
  memoryScanning: "ワークスペースをバックグラウンドで学習中…",
  memoryScanDone: (projects, apps) => `${projects} 件のプロジェクトと ${apps} 個のアプリを認識しました`,
  memorySectionTitle: "パーソナルメモリ (Dive Memory)",
  memoryPlaceholder: "メモリはまだありません。「再スキャン」または dive-memory.md を編集できます（[pin] 行は保持されます）。",
  memorySave: "保存",
  memorySaving: "保存中…",
  memorySavedNote: "dive-memory.md に保存しました",
  memoryRescan: "再スキャン",
  memoryClear: "メモリを消去",
  memoryCounts: (projects, apps, urls) => `${projects} 件 · ${apps} アプリ · ${urls} リンク`,
};

export function getLiveCopy(locale: Locale = getDesktopLocale()): LiveCopy {
  if (locale === "en") return EN;
  if (locale === "ja") return JA;
  return ZH;
}
