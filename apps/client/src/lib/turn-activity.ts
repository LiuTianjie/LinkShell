import { liveActivity, liveTurnMode, t, turnModeLabel, type PromptProgress, type SessionView } from "@linkshell/client-core";
import type { SessionSummary } from "@linkshell/wire";
import { activityText } from "./describe";
import { currentLocale, pickLocaleText, type Locale, type LocalizedTriplet } from "./locale-text";

export interface TurnActivityState {
  label: string;
  tone: "active" | "waiting" | "muted" | "error";
  animated: boolean;
  /** When the running turn started: the row counts the time from it, on the phone. */
  startedAt?: number;
}

/** Delivery is local; execution belongs to the host. Keep the gap visible without inventing a running turn. */
export function turnActivity({ session, progress, online, connecting, settling, locked, ready, hasPermission, queued, view, locale = currentLocale() }: {
  session: SessionSummary;
  progress?: PromptProgress;
  online: boolean;
  connecting?: boolean;
  /** Silent launch/resume grace window while cached history is already shown. */
  settling?: boolean;
  /** The computer asks for its access password first. */
  locked?: boolean;
  ready: boolean;
  hasPermission: boolean;
  queued: number;
  /** The conversation, when loaded: what the agent does right now reads from it, as on the computer. */
  view?: Pick<SessionView, "items" | "permissions" | "turnStartedAt" | "turnBreaks" | "turnActive"> & Partial<Pick<SessionView, "turnMode" | "turnModes">>;
  /** The app's language; read from the locale store when the caller doesn't pass it. */
  locale?: Locale;
}): TurnActivityState | undefined {
  const text = (copy: LocalizedTriplet) => pickLocaleText(locale, copy);
  const sent = (phase: PromptProgress["phase"]) => phase === "sending"
    ? text({ zh: "正在发送…", en: "Sending…", ja: "送信中…" })
    : text({ zh: "已发送，等待 Agent 开始…", en: "Sent, waiting for the Agent…", ja: "送信済み、Agent の開始待ち…" });
  // Locked reconnects nothing by itself: the password is what it waits for.
  if (locked) return { label: text({ zh: "这台电脑设置了访问密码，输入后继续", en: "Enter this computer's access password to continue", ja: "このコンピュータのアクセスパスワードを入力して続行" }), tone: "muted", animated: false };
  if (settling && (!online || !ready)) {
    if (progress) return { label: sent(progress.phase), tone: "active", animated: true };
    if (hasPermission) return undefined;
    if (session.state !== "running") return undefined;
  }
  if (!online) return connecting
    ? { label: text({ zh: "正在恢复连接…", en: "Reconnecting…", ja: "再接続中…" }), tone: "muted", animated: true }
    : { label: text({ zh: "连接已断开，等待重连…", en: "Disconnected, waiting to reconnect…", ja: "切断されました。再接続を待っています…" }), tone: "muted", animated: false };
  if (!ready) return { label: text({ zh: "正在同步会话…", en: "Syncing session…", ja: "セッションを同期中…" }), tone: "muted", animated: true };
  // The request's own card sits right under the conversation and says it better.
  if (hasPermission) return undefined;
  if (session.state === "waiting") {
    // An answer or an approval, when the summary says which; the shared words either way.
    const asking = Boolean(session.permission?.questions?.length) || (!session.permission && Boolean(session.asyncQuestions?.length));
    return { label: t(locale, asking ? "session.waitingQuestion" : session.permission ? "session.waitingApproval" : "session.waiting"), tone: "waiting", animated: false };
  }
  if (progress) return { label: sent(progress.phase), tone: "active", animated: true };
  if (session.state === "running") {
    if (view?.turnActive) {
      const live = liveActivity(view, locale);
      // A running call or untitled thought already spins under its own name in the timeline;
      // naming it again here reads as two things running. The reply row has no spinner of its own.
      const said = live.echo === "tool" || live.echo === "thought" ? text({ zh: "本轮进行中", en: "Turn in progress", ja: "ターン進行中" }) : live.label;
      // The turn's mode (Boost, Swarm, Teamwork…) for as long as the turn runs.
      const mode = liveTurnMode(view);
      const label = mode ? `${turnModeLabel(mode, locale)} · ${said}` : said;
      return { label, tone: live.waiting ? "waiting" : "active", animated: !live.waiting, startedAt: live.startedAt };
    }
    return { label: activityText(session.activity, locale), tone: "active", animated: true };
  }
  if (session.state === "error") return { label: text({ zh: "本轮执行出错", en: "This turn failed", ja: "このターンでエラー" }), tone: "error", animated: false };
  if (session.state === "offline") return { label: text({ zh: "Agent 已离线", en: "Agent offline", ja: "Agent はオフライン" }), tone: "muted", animated: false };
  if (session.state === "unknown") return { label: text({ zh: "会话状态待确认", en: "Session status unknown", ja: "セッション状態を確認中" }), tone: "muted", animated: false };
  if (queued > 0) return { label: text({ zh: "已排队，等待 Agent 接收…", en: "Queued, waiting for the Agent…", ja: "予約済み、Agent の受信待ち…" }), tone: "waiting", animated: false };
  return undefined;
}
