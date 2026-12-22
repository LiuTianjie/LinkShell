import type { AgentInfo, SessionDriver } from "@linkshell/wire";
import { localText } from "./locale-text";

/** A handoff at the desktop must interrupt its writer even if remote turns can accept input. */
export function queuedSendAction(agent: Pick<AgentInfo, "tier" | "capabilities"> | undefined, turnActive: boolean, driver?: SessionDriver) {
  if (!turnActive) return { label: localText({ zh: "发送", en: "Send", ja: "送信" }), detail: localText({ zh: "现在发送这条消息", en: "Send this message now", ja: "このメッセージを今すぐ送信" }), interrupts: false };
  if (!agent) return { label: localText({ zh: "立即发送", en: "Send Now", ja: "今すぐ送信" }), detail: localText({ zh: "按当前会话支持的方式发送", en: "Send the way this session supports", ja: "このセッションが対応する方法で送信" }), interrupts: false };
  if (agent?.capabilities.steer && !(agent.tier === "handoff" && driver === "desktop")) {
    return { label: localText({ zh: "插话", en: "Steer", ja: "割り込み" }), detail: localText({ zh: "将这条消息补充到当前回合", en: "Add this message to the current turn", ja: "このメッセージを現在のターンに追加" }), interrupts: false };
  }
  return { label: localText({ zh: "中断发送", en: "Interrupt", ja: "中断して送信" }), detail: localText({ zh: "先停止当前回合，再发送这条消息", en: "Stop the current turn, then send this message", ja: "現在のターンを止めてから送信" }), interrupts: true };
}
