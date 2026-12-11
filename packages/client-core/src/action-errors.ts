import { RPC_METHOD_NOT_FOUND, RpcError, type AppErrorCode } from "@linkshell/wire";
import type { Locale } from "./i18n.js";

type Copy = Record<Locale, string>;

const CODE_COPY: Partial<Record<AppErrorCode, Copy>> = {
  timeout: {
    zh: "电脑没有及时响应，请稍后再试",
    en: "The computer didn't respond in time. Try again in a moment.",
    ja: "PC から応答がありませんでした。しばらくしてからもう一度お試しください。",
  },
  closed: {
    zh: "连接断开了，连上后再试",
    en: "The connection dropped. Try again once it is back.",
    ja: "接続が切れました。再接続後にもう一度お試しください。",
  },
  offline: {
    zh: "没有连上电脑，连上后再试",
    en: "Not connected to the computer. Try again once it is back.",
    ja: "PC に接続されていません。再接続後にもう一度お試しください。",
  },
  locked: {
    zh: "请先输入这台电脑的访问密码",
    en: "Enter this computer's access password first.",
    ja: "先にこの PC のアクセスパスワードを入力してください。",
  },
  wrong_password: {
    zh: "访问密码不正确，请重试",
    en: "Incorrect access password. Try again.",
    ja: "アクセスパスワードが正しくありません。もう一度お試しください。",
  },
  host_outdated: {
    zh: "电脑上的 LinkShell 版本较旧，暂不支持此功能，请更新电脑上的 LinkShell",
    en: "LinkShell on this computer is older and doesn't support this feature yet. Please update it.",
    ja: "PC 上の LinkShell のバージョンが古いためこの機能に対応していません。PC 版を更新してください。",
  },
  handoff_timeout: {
    zh: "电脑端的会话尚未退出，暂未接管，请稍后重试或在电脑终端退出",
    en: "The desktop session hasn't exited yet, so takeover was aborted. Try again shortly or exit it in the terminal.",
    ja: "PC 側のセッションがまだ終了していないため引き継ぎを中止しました。少し待ってから再試行するか、PC のターミナルを終了してください。",
  },
  policy_incompatible: {
    zh: "电脑端会话带有远程接管无法保留的启动限制，为避免绕过权限边界已阻止接管",
    en: "This desktop session has launch restrictions that cannot be preserved remotely, so takeover was blocked.",
    ja: "PC 側セッションにリモートで維持できない起動制限があるため、引き継ぎをブロックしました。",
  },
  protocol_incompatible: {
    zh: "Agent 协议版本不兼容，请检查配置中的 ACP 协议版本设置",
    en: "Incompatible agent protocol version. Check the agent's ACP protocol version setting.",
    ja: "エージェントのプロトコルバージョンに互換性がありません。ACP プロトコル設定を確認してください。",
  },
  worktree_unknown: {
    zh: "无法确认 Worktree 的 Git 状态，已保留目录以防丢失未提交修改",
    en: "Could not verify the worktree's Git state. The folder was kept to protect uncommitted work.",
    ja: "Worktree の Git 状態を確認できなかったため、未コミットの変更を保護するためにフォルダを保持しました。",
  },
  not_logged_in: {
    zh: "Agent 尚未登录，请在电脑终端完成登录后重试",
    en: "The agent isn't signed in. Sign in on the computer and try again.",
    ja: "エージェントにサインインしていません。PC 上でサインインしてから再試行してください。",
  },
  permission_denied: {
    zh: "缺少系统权限，请在电脑的系统设置中授权后重试",
    en: "Missing system permissions on the computer. Grant access in System Settings and try again.",
    ja: "PC のシステム権限が不足しています。システム設定で許可してから再試行してください。",
  },
  forbidden: {
    zh: "无权执行此操作",
    en: "This operation is not allowed.",
    ja: "この操作は許可されていません。",
  },
  too_large: {
    zh: "内容超出大小上限",
    en: "Content exceeds the size limit.",
    ja: "サイズが上限を超えています。",
  },
  conflict: {
    zh: "目标文件已被修改，请刷新后重试",
    en: "The file changed on disk. Reload and try again.",
    ja: "ファイルが変更されました。再読み込みしてから再試行してください。",
  },
  not_a_repo: {
    zh: "当前目录不在 Git 仓库中",
    en: "This folder is not inside a Git repository.",
    ja: "このフォルダは Git リポジトリ内ではありません。",
  },
  unauthorized: {
    zh: "认证已失效，请重新登录后重试",
    en: "Authentication expired. Sign in again and retry.",
    ja: "認証の有効期限が切れました。再度サインインしてください。",
  },
};

const UNLOCK_THROTTLED: Copy = {
  zh: "尝试过于频繁，请稍后再试",
  en: "Too many attempts. Wait a moment and try again.",
  ja: "試行回数が多すぎます。しばらくしてからもう一度お試しください。",
};

const UNKNOWN_ERROR: Copy = {
  zh: "操作没有完成，请重试",
  en: "That didn't go through. Try again.",
  ja: "完了できませんでした。もう一度お試しください。",
};

/** Extracts JSON-RPC and LinkShell application error codes without relying on message text. */
export function extractRpcErrorCode(error: unknown): { rpcCode?: number; appCode?: string } {
  if (error instanceof RpcError) {
    return { rpcCode: error.code, appCode: error.appCode };
  }
  if (!error || typeof error !== "object") return {};
  const record = error as { code?: unknown; data?: unknown };
  const rpcCode = typeof record.code === "number" ? record.code : undefined;
  const data = record.data && typeof record.data === "object" ? (record.data as { code?: unknown }) : undefined;
  const appCode = typeof data?.code === "string" ? data.code : undefined;
  return { rpcCode, appCode };
}

/** True when a host does not implement an RPC method or feature (older host or disabled capability). */
export function isFeatureUnsupportedError(error: unknown): boolean {
  const { rpcCode, appCode } = extractRpcErrorCode(error);
  return rpcCode === RPC_METHOD_NOT_FOUND || appCode === "not_supported" || appCode === "host_outdated";
}

export interface FormatActionErrorOptions {
  fallback?: string;
  context?: "unlock" | "worktree" | "upload" | "generic";
}

/**
 * Formats an RPC or transport failure into actionable localized text.
 * Uses structured `RpcError.appCode` / JSON-RPC codes first and never discards messages by script regex.
 */
export function formatActionError(
  error: unknown,
  locale: Locale = "zh",
  options: FormatActionErrorOptions = {},
): string {
  const { rpcCode, appCode } = extractRpcErrorCode(error);
  const rawMessage = (
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : ""
  ).trim();

  if (appCode === "busy" && options.context === "unlock") {
    return UNLOCK_THROTTLED[locale];
  }
  if (rpcCode === RPC_METHOD_NOT_FOUND || appCode === "host_outdated") {
    return CODE_COPY.host_outdated![locale];
  }
  if (appCode && appCode in CODE_COPY) {
    const localized = CODE_COPY[appCode as AppErrorCode];
    // For transport/auth/outdated errors, always prefer clean localized UX copy over raw peer details.
    if (
      localized &&
      (appCode === "timeout" ||
        appCode === "closed" ||
        appCode === "offline" ||
        appCode === "locked" ||
        appCode === "wrong_password" ||
        !rawMessage)
    ) {
      return localized[locale];
    }
    // Preserve host-provided detail when in zh, or provide localized copy for en/ja surfaces.
    if (localized) {
      return locale === "zh" && rawMessage ? rawMessage : localized[locale];
    }
  }

  // Legacy peers before `RpcPeer` attached `{ code: "timeout" | "closed" }` on transport rejections.
  if (/^请求超时（/.test(rawMessage)) return CODE_COPY.timeout![locale];
  if (/^(连接已断开|正在重新连接|连接已停止|电脑没有响应|发送失败)\s*[（(]/.test(rawMessage)) return CODE_COPY.closed![locale];

  return rawMessage || options.fallback || UNKNOWN_ERROR[locale];
}

export type ConnectionErrorKind = "disconnect" | "timeout";

/**
 * Classifies transient transport errors (`closed` / `offline` vs `timeout`) so inline UI alerts
 * can clear automatically when the link recovers, without clearing validation or semantic errors.
 */
export function connectionErrorKind(error: unknown): ConnectionErrorKind | undefined {
  const { appCode } = extractRpcErrorCode(error);
  if (appCode === "closed" || appCode === "offline") return "disconnect";
  if (appCode === "timeout") return "timeout";
  const rawMessage = (
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : ""
  ).trim();
  if (/^请求超时（/.test(rawMessage)) return "timeout";
  if (/^(连接已断开|正在重新连接|连接已停止|电脑没有响应|发送失败)\s*[（(]/.test(rawMessage)) {
    return "disconnect";
  }
  return undefined;
}

/** True when an error represents a transient link drop, offline state, or RPC timeout. */
export function isConnectionActionError(error: unknown): boolean {
  return connectionErrorKind(error) !== undefined;
}
