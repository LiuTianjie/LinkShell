import type { AgentInfo, AgentTier } from "@linkshell/wire";
import { localText } from "@/lib/locale-text";

export interface AgentLook {
  name: string;
  short: string;
  /** Command that signs the agent in, shown when auth is missing. */
  login?: string;
  /** Suggested one-line install command shown in the supported-agents catalog. */
  install?: string;
  /** Visual grouping in the supported-agents catalog. */
  group?: "domestic" | "global";
}

const looks: Record<string, AgentLook> = {
  codex: {
    name: "Codex",
    short: "Codex",
    login: "codex login",
    install: "npm i -g @openai/codex",
    group: "global",
  },
  claude: {
    name: "Claude Code",
    short: "Claude",
    login: "claude /login",
    install: "npm i -g @anthropic-ai/claude-code",
    group: "global",
  },
  gemini: {
    name: "Gemini CLI",
    short: "Gemini",
    login: "gemini",
    install: "npm i -g @google/gemini-cli",
    group: "global",
  },
  antigravity: {
    name: "Google Antigravity",
    short: "Antigravity",
    login: "agy-acp",
    group: "global",
  },
  agy: {
    name: "Antigravity CLI",
    short: "AGY",
    login: "agy acp --login",
    group: "global",
  },
  copilot: {
    name: "GitHub Copilot",
    short: "Copilot",
    login: "copilot login",
    install: "npm i -g @github/copilot",
    group: "global",
  },
  grok: {
    name: "Grok",
    short: "Grok",
    install: "npm i -g @xai-official/grok",
    group: "global",
  },
  opencode: {
    name: "OpenCode",
    short: "OpenCode",
    install: "brew install opencode",
    group: "global",
  },
  cursor: {
    name: "Cursor",
    short: "Cursor",
    group: "global",
  },
  cline: {
    name: "Cline",
    short: "Cline",
    login: "cline",
    install: "npm i -g cline",
    group: "global",
  },
  kilo: {
    name: "Kilo Code",
    short: "Kilo",
    login: "kilo",
    install: "npm i -g @kilocode/cli",
    group: "global",
  },
  qwen: {
    name: "Qwen Code",
    short: "Qwen",
    login: "qwen",
    install: "npm i -g @qwen-code/qwen-code",
    group: "domestic",
  },
  kimi: {
    name: "Kimi Code",
    short: "Kimi",
    login: "kimi /login",
    install: "npm i -g @moonshot-ai/kimi-code",
    group: "domestic",
  },
  codebuddy: {
    name: "CodeBuddy",
    short: "CodeBuddy",
    login: "codebuddy",
    install: "npm i -g @tencent-ai/codebuddy-code",
    group: "domestic",
  },
  qoder: {
    name: "Qoder",
    short: "Qoder",
    login: "qodercli login",
    install: "npm i -g @qoder-ai/qodercli",
    group: "domestic",
  },
  minimax: {
    name: "MiniMax Code",
    short: "MiniMax",
    login: "mcode login",
    install: "npm i -g @minimax-ai/code",
    group: "domestic",
  },
  trae: {
    name: "TRAE",
    short: "TRAE",
    login: "traecli",
    install: "traecli acp serve",
    group: "domestic",
  },
  deepseek: {
    name: "DeepSeek",
    short: "DeepSeek",
    login: "dsh",
    install: "npm i -g @deepseek-ai/dsh",
    group: "domestic",
  },
  glm: {
    name: "GLM",
    short: "GLM",
    login: "glm-acp-agent --setup",
    install: "npm i -g glm-acp-agent",
    group: "domestic",
  },
  iflow: {
    name: "iFlow",
    short: "iFlow",
    login: "iflow",
    install: "npm i -g @iflow-ai/iflow-cli",
    group: "domestic",
  },
  comate: {
    name: "Comate",
    short: "Comate",
    login: "comate-acp --login",
    install: "npm i -g comate-acp @comate/comatecli",
    group: "domestic",
  },
};

export function agentLook(id: string, label?: string): AgentLook {
  const known = looks[id];
  if (known) return known;
  const name = label ?? id;
  return {
    name,
    short: name,
  };
}

/** Concise capability tags shown alongside an installed agent's tier. */
export function agentCapabilityTags(agent: Pick<AgentInfo, "capabilities">, locale: "zh" | "en" | "ja" = "zh"): string[] {
  const tags: string[] = [];
  if (agent.capabilities.steer) tags.push(locale === "en" ? "Steer" : locale === "ja" ? "割り込み" : "支持插话");
  if (agent.capabilities.images) tags.push(locale === "en" ? "Images" : locale === "ja" ? "画像" : "图片");
  if (agent.capabilities.fork) tags.push(locale === "en" ? "Fork" : locale === "ja" ? "分岐" : "分叉");
  if (agent.capabilities.acp) tags.push("ACP");
  return tags;
}

// Getters, so `tierCopy[tier].label` reads in the current language wherever it is used.
export const tierCopy: Record<AgentTier, { label: string; line: string; detail: string }> = {
  multi_client: {
    get label() { return localText({ zh: "多端同步", en: "Multi-device", ja: "マルチ端末" }); },
    get line() { return localText({ zh: "电脑和手机同时在线", en: "Computer and phone at once", ja: "PC とスマホで同時に操作" }); },
    get detail() { return localText({ zh: "电脑终端和手机是同一个会话的两个客户端，逐字同步。任何一端都能输入、打断和审批，谁先操作谁生效。", en: "The computer's terminal and the phone are two clients of one session, synced as you type. Either side can type, interrupt and approve; whichever acts first wins.", ja: "PC のターミナルとスマホは同じセッションの 2 つのクライアントで、入力ごとに同期します。どちらからでも入力・中断・承認でき、先に操作した側が有効になります。" }); },
  },
  handoff: {
    get label() { return localText({ zh: "接力", en: "Handoff", ja: "引き継ぎ" }); },
    get line() { return localText({ zh: "电脑优先，手机接管", en: "Computer first, phone takes over", ja: "PC 優先、スマホで引き継ぎ" }); },
    get detail() { return localText({ zh: "在电脑前用 Agent 自己的终端；手机点「接管」后按同一会话继续，回到电脑按任意键即可收回。", en: "At the computer, use the agent's own terminal. Tap “Take over” on the phone to continue the same session; press any key at the computer to take it back.", ja: "PC ではエージェント自身のターミナルを使います。スマホで「引き継ぐ」をタップすると同じセッションを続けられ、PC で任意のキーを押すと戻せます。" }); },
  },
  remote: {
    get label() { return localText({ zh: "远程", en: "Remote", ja: "リモート" }); },
    get line() { return localText({ zh: "手机完整控制", en: "Full control from the phone", ja: "スマホで完全に操作" }); },
    get detail() { return localText({ zh: "手机上可以完整对话、审批和打断；电脑上没有 Agent 原生终端，只能在 LinkShell 里查看。", en: "Chat, approve and interrupt fully from the phone. The computer has no native agent terminal; view the session in LinkShell.", ja: "スマホで会話・承認・中断をすべて行えます。PC 側にエージェントのネイティブターミナルはなく、LinkShell でのみ表示できます。" }); },
  },
  terminal: {
    get label() { return localText({ zh: "终端", en: "Terminal", ja: "ターミナル" }); },
    get line() { return localText({ zh: "只有终端", en: "Terminal only", ja: "ターミナルのみ" }); },
    get detail() { return localText({ zh: "没有结构化对话，只能查看终端并输入。适用于任何命令行工具。", en: "No structured conversation: view the terminal and type. Works with any command-line tool.", ja: "構造化された会話はなく、ターミナルの表示と入力のみです。どのコマンドラインツールでも使えます。" }); },
  },
};
