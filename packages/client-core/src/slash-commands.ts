import type { AgentCapabilities, SessionConfigOption } from "@linkshell/wire";
import type { Locale } from "./i18n.js";

export type SlashCommandAction =
  | "side"
  | "new"
  | "stop"
  | "fork"
  | "rename"
  | "changes"
  | "tasks"
  | "goal"
  | "context"
  | "status"
  | "commands"
  | "settings"
  | "set_config"
  | "clear_draft";

export interface AdvertisedCommand {
  name: string;
  description: string;
  hint?: string;
}

export interface SlashCommandSpec {
  name: string;
  description: string;
  hint?: string;
  aliases?: readonly string[];
  source: "local" | "agent" | "session";
  action?: SlashCommandAction;
  optionId?: string;
}

export interface ParsedSlashCommand {
  name: string;
  args: string;
  normalized: string;
}

export type SlashResolution =
  | { kind: "passthrough"; text: string; immediate?: boolean }
  | {
      kind: "execute";
      action: SlashCommandAction;
      command: SlashCommandSpec;
      args: string;
      optionId?: string;
      resolvedValue?: string;
      followUpPrompt?: string;
    }
  | {
      kind: "error";
      code: "invalid_option_value" | "unexpected_args" | "missing_option" | "unsupported";
      message: string;
      validValues?: string[];
    };

type Copy = Record<Locale, string>;

const HIDDEN_COMMANDS = new Set(["__remote-workflow", "workflow-launch-exec"]);
const CODEX_IMMEDIATE_COMMANDS = new Set(["status", "mcp", "apps", "ps", "stop"]);

const PINNED_ORDER: readonly [string, Copy][] = [
  ["goal", { zh: "管理持续目标", en: "Manage persistent goal", ja: "継続ゴールを管理" }],
  ["plan", { zh: "进入计划模式", en: "Enter plan mode", ja: "プランモードに切替" }],
  ["compact", { zh: "压缩上下文", en: "Compact conversation context", ja: "コンテキストを圧縮" }],
  ["context", { zh: "查看上下文占用", en: "Inspect context window usage", ja: "コンテキスト使用量を表示" }],
  ["usage", { zh: "查看用量", en: "View usage", ja: "利用量を表示" }],
  ["review", { zh: "审查改动", en: "Review current changes", ja: "変更をレビュー" }],
  ["init", { zh: "生成项目说明（CLAUDE.md / AGENTS.md）", en: "Analyze codebase and create project guide", ja: "コードベースを分析してガイドを作成" }],
  ["security-review", { zh: "安全审查", en: "Run security review", ja: "セキュリティレビュー" }],
];

const LOCAL_COPY = {
  side: {
    zh: "侧边问答：问一个问题，不打断这一轮，也不进入会话",
    en: "Side question: ask without interrupting this turn or adding to the session",
    ja: "サイド質問：このターンを止めず、セッションにも残さずに質問",
  },
  sideHint: { zh: "问题", en: "question", ja: "質問" },
  tasks: {
    zh: "查看后台命令、输出与运行状态",
    en: "View background tasks, output, and status",
    ja: "バックグラウンドタスクと出力を表示",
  },
  help: {
    zh: "查看和搜索所有可用命令",
    en: "Browse and search all available commands",
    ja: "利用可能なコマンドを検索",
  },
  settings: {
    zh: "打开会话设置",
    en: "Open session settings",
    ja: "セッション設定を開く",
  },
  diff: {
    zh: "查看当前会话的文件改动",
    en: "View file changes in this session",
    ja: "現在のセッションの変更差分を表示",
  },
  new: {
    zh: "在当前项目开启新会话",
    en: "Start a new session in the same project",
    ja: "同じプロジェクトで新しいセッションを開始",
  },
  clear: {
    zh: "在当前项目新建空白会话，保留原会话",
    en: "Start a fresh session in this project",
    ja: "このプロジェクトで新規セッションを開始",
  },
  clearDraft: {
    zh: "清空当前已输入的草稿",
    en: "Clear what you've typed",
    ja: "入力中の下書きを消去",
  },
  stop: {
    zh: "停止当前正在运行的回合",
    en: "Stop the running turn",
    ja: "実行中のターンを停止",
  },
  rename: {
    zh: "修改会话名称",
    en: "Rename this session",
    ja: "セッション名を変更",
  },
  renameHint: { zh: "名称", en: "name", ja: "名前" },
  fork: {
    zh: "从当前会话分叉",
    en: "Fork from this session",
    ja: "現在のセッションからフォーク",
  },
  context: {
    zh: "查看上下文占用",
    en: "Show context window usage",
    ja: "コンテキスト使用量を表示",
  },
  status: {
    zh: "查看会话目录、模型与上下文状态",
    en: "Show session folder, model, and context status",
    ja: "セッションのフォルダ・モデル・状態を表示",
  },
  skills: {
    zh: "搜索并选择技能命令",
    en: "Browse and select skill commands",
    ja: "スキルコマンドを検索",
  },
  goal: {
    zh: "查看目标、进度与操作",
    en: "View goal, progress, and controls",
    ja: "ゴールと進捗を表示",
  },
  model: { zh: "查看或切换模型", en: "Show or switch the model", ja: "モデルを表示または切替" },
  effort: { zh: "调整推理强度", en: "Adjust reasoning effort", ja: "推論強度を調整" },
  mode: { zh: "查看或切换权限模式", en: "Show or switch permission mode", ja: "権限モードを表示または切替" },
  plan: { zh: "切换计划模式", en: "Switch to plan mode", ja: "プランモードに切替" },
  planHint: { zh: "任务描述（可选）", en: "optional prompt", ja: "指示（任意）" },
  fast: { zh: "切换快速模式", en: "Toggle fast mode", ja: "高速モードを切替" },
  approvals: { zh: "选择权限模式", en: "Select permission mode", ja: "権限モードを選択" },
  claudeCompact: { zh: "压缩上下文历史以释放窗口空间", en: "Compact history to free context", ja: "会話履歴を圧縮" },
  claudeCompactHint: { zh: "[保留重点]", en: "[what to keep]", ja: "[残す要点]" },
  claudeInit: { zh: "分析代码库并生成 CLAUDE.md", en: "Analyze codebase and write CLAUDE.md", ja: "コードベースを分析して CLAUDE.md を作成" },
  prComments: { zh: "读取并处理当前 PR 评论", en: "Read and address current PR comments", ja: "現在の PR コメントを処理" },
  codexCompact: { zh: "压缩当前对话上下文", en: "Compact current conversation", ja: "現在の会話を圧縮" },
  codexReview: { zh: "对当前分支或未提交改动执行代码审查", en: "Review current branch or uncommitted changes", ja: "現在の変更をレビュー" },
} as const;

/** What the agent calls its side conversation: Codex's `/side`, Claude's and others' `/btw`. */
export function sideCommandName(agent: string): string {
  return agent.toLowerCase() === "codex" ? "side" : "btw";
}

/** Normalizes a leading full-width slash (`／`) from CJK mobile/desktop IMEs to `/`. */
export function normalizeSlashText(text: string): string {
  return text.replace(/^(\s*)／/, "$1/");
}

/** Extracts the active slash command query while typing `/...` (null if multiline or space entered). */
export function extractSlashQuery(text: string): string | null {
  const match = /^\s*[／/]([^\s/／]*)$/.exec(text);
  if (!match) return null;
  return match[1]!.toLowerCase();
}

/** Parses `/name [args]` from a submitted draft, supporting full-width `／`. */
export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const normalized = normalizeSlashText(text.trim());
  const match = /^\/([a-zA-Z0-9_.:-]+)(?:\s+([\s\S]*))?$/.exec(normalized);
  if (!match) return null;
  return {
    name: match[1]!.toLowerCase(),
    args: (match[2] ?? "").trim(),
    normalized,
  };
}

/** Commands handled by the New Session composer before a session exists. */
export function newSessionSlashCommands(locale: Locale = "zh"): SlashCommandSpec[] {
  return [
    {
      name: "clear",
      aliases: ["reset", "new"],
      description: LOCAL_COPY.clearDraft[locale],
      source: "local",
      action: "clear_draft",
    },
  ];
}

function agentBuiltinCommands(agent: string, locale: Locale): SlashCommandSpec[] {
  if (agent === "claude") {
    return [
      {
        name: "compact",
        description: LOCAL_COPY.claudeCompact[locale],
        hint: LOCAL_COPY.claudeCompactHint[locale],
        source: "agent",
      },
      { name: "init", description: LOCAL_COPY.claudeInit[locale], source: "agent" },
      { name: "review", description: PINNED_ORDER[5]![1][locale], source: "agent" },
      { name: "pr-comments", description: LOCAL_COPY.prComments[locale], source: "agent" },
    ];
  }
  if (agent === "codex") {
    return [
      { name: "compact", description: LOCAL_COPY.codexCompact[locale], source: "agent" },
      { name: "review", description: LOCAL_COPY.codexReview[locale], source: "agent" },
    ];
  }
  return [];
}

/**
 * Builds the unified slash-command catalog for both Mobile and Desktop composers.
 * Local controls and config-backed commands take precedence over advertised prompt commands
 * so invalid invocations (like `/model typo`) are validated locally instead of leaking to the LLM.
 */
export function buildSlashCommands(input: {
  agent: string;
  advertised?: readonly AdvertisedCommand[];
  config?: readonly SessionConfigOption[];
  capabilities?: Pick<AgentCapabilities, "side">;
  locale?: Locale;
}): SlashCommandSpec[] {
  const agent = input.agent.toLowerCase();
  const locale = input.locale ?? "zh";
  const advertised = input.advertised ?? [];
  const config = input.config ?? [];
  const sideName = input.capabilities?.side ? sideCommandName(agent) : undefined;

  const local: SlashCommandSpec[] = [
    ...(sideName
      ? [
          {
            name: sideName,
            description: LOCAL_COPY.side[locale],
            hint: LOCAL_COPY.sideHint[locale],
            source: "local" as const,
            action: "side" as const,
          },
        ]
      : []),
    ...(agent === "codex" || agent === "claude"
      ? [
          {
            name: "tasks",
            description: LOCAL_COPY.tasks[locale],
            source: "local" as const,
            action: "tasks" as const,
          },
        ]
      : []),
    { name: "new", aliases: ["reset"], description: LOCAL_COPY.new[locale], source: "local", action: "new" },
    { name: "stop", aliases: ["cancel"], description: LOCAL_COPY.stop[locale], source: "local", action: "stop" },
    { name: "diff", description: LOCAL_COPY.diff[locale], source: "local", action: "changes" },
    {
      name: "rename",
      description: LOCAL_COPY.rename[locale],
      hint: LOCAL_COPY.renameHint[locale],
      source: "local",
      action: "rename",
    },
    { name: "fork", description: LOCAL_COPY.fork[locale], source: "local", action: "fork" },
    { name: "context", description: LOCAL_COPY.context[locale], source: "local", action: "context" },
    { name: "status", description: LOCAL_COPY.status[locale], source: "local", action: "status" },
    { name: "help", description: LOCAL_COPY.help[locale], source: "local", action: "commands" },
    { name: "settings", aliases: ["config"], description: LOCAL_COPY.settings[locale], source: "local", action: "settings" },
  ];

  if (agent === "codex") {
    local.push(
      { name: "skills", description: LOCAL_COPY.skills[locale], source: "local", action: "commands" },
      { name: "clear", description: LOCAL_COPY.clear[locale], source: "local", action: "new" },
    );
  } else {
    // Allow `/clear` as an alias for `/new` on non-Codex agents too.
    const newEntry = local.find((c) => c.name === "new");
    if (newEntry) {
      newEntry.aliases = ["reset", "clear"];
    }
  }

  if (advertised.some((cmd) => cmd.name.replace(/^\/+/, "").trim().toLowerCase() === "goal")) {
    local.push({
      name: "goal",
      description: LOCAL_COPY.goal[locale],
      hint: agent === "codex" ? "goal / pause / resume / clear" : "goal / clear",
      source: "local",
      action: "goal",
    });
  }

  for (const option of config) {
    if (option.category === "model") {
      local.push({
        name: "model",
        description: LOCAL_COPY.model[locale],
        hint: option.values.map((v) => v.value).join(" / "),
        source: "local",
        action: "set_config",
        optionId: option.id,
      });
    } else if (option.category === "effort") {
      local.push({
        name: "effort",
        description: LOCAL_COPY.effort[locale],
        hint: option.values.map((v) => v.value).join(" / "),
        source: "local",
        action: "set_config",
        optionId: option.id,
      });
    } else if (option.category === "mode") {
      local.push({
        name: "mode",
        aliases: ["permissions"],
        description: LOCAL_COPY.mode[locale],
        hint: option.values.map((v) => v.value).join(" / "),
        source: "local",
        action: "set_config",
        optionId: option.id,
      });
    } else if (option.id === "plan" || option.id === "fast") {
      local.push({
        name: option.id,
        description: option.id === "plan" ? LOCAL_COPY.plan[locale] : LOCAL_COPY.fast[locale],
        hint: option.values.map((v) => v.value).join(" / "),
        source: "local",
        action: "set_config",
        optionId: option.id,
      });
    }
  }

  const modeOption = config.find((opt) => opt.category === "mode");
  if (!local.some((cmd) => cmd.name === "plan") && modeOption?.values.some((v) => v.value === "plan")) {
    local.push({
      name: "plan",
      description: LOCAL_COPY.plan[locale],
      hint: LOCAL_COPY.planHint[locale],
      source: "local",
      action: "set_config",
      optionId: modeOption.id,
    });
  }
  if (modeOption && agent === "codex") {
    local.push({
      name: "approvals",
      description: LOCAL_COPY.approvals[locale],
      hint: modeOption.values.map((v) => v.value).join(" / "),
      source: "local",
      action: "set_config",
      optionId: modeOption.id,
    });
  }

  const byName = new Map<string, SlashCommandSpec>();
  for (const item of local) {
    if (!byName.has(item.name)) byName.set(item.name, item);
  }
  for (const item of agentBuiltinCommands(agent, locale)) {
    if (!byName.has(item.name)) byName.set(item.name, item);
  }
  for (const item of advertised) {
    const clean = item.name.replace(/^\/+/, "").trim();
    const key = clean.toLowerCase();
    if (!clean || HIDDEN_COMMANDS.has(key) || (sideName && key === sideName) || byName.has(key)) {
      continue;
    }
    byName.set(key, {
      name: clean,
      description: item.description,
      hint: item.hint,
      source: "session",
    });
  }

  // Order: pinned items first, then remaining items in registration order.
  const all = [...byName.values()];
  const pinnedNames = new Set<string>();
  const pinned: SlashCommandSpec[] = [];
  for (const [pinName, pinCopy] of PINNED_ORDER) {
    const found = all.find((cmd) => cmd.name.toLowerCase() === pinName);
    if (!found) continue;
    pinnedNames.add(found.name.toLowerCase());
    const desc = found.description.trim();
    const localizedDesc =
      !desc ||
      (locale === "zh" && !/[\u4e00-\u9fff]/.test(desc)) ||
      (locale === "ja" && !/[\u3040-\u30ff\u4e00-\u9fff]/.test(desc))
        ? pinCopy[locale]
        : desc;
    pinned.push({ ...found, description: localizedDesc });
  }
  return [...pinned, ...all.filter((cmd) => !pinnedNames.has(cmd.name.toLowerCase()))];
}

/** Ranked fuzzy search over slash commands (name/alias prefix -> contains -> description). */
export function matchSlashCommands(
  commands: readonly SlashCommandSpec[],
  query: string,
): SlashCommandSpec[] {
  const needle = query.trim().toLowerCase().replace(/^[／/]/, "");
  if (!needle) return [...commands];
  const starts: SlashCommandSpec[] = [];
  const within: SlashCommandSpec[] = [];
  const described: SlashCommandSpec[] = [];
  for (const cmd of commands) {
    const name = cmd.name.toLowerCase();
    const aliases = cmd.aliases ?? [];
    if (name.startsWith(needle) || aliases.some((a) => a.toLowerCase().startsWith(needle))) {
      starts.push(cmd);
    } else if (name.includes(needle) || aliases.some((a) => a.toLowerCase().includes(needle))) {
      within.push(cmd);
    } else if (cmd.description.toLowerCase().includes(needle)) {
      described.push(cmd);
    }
  }
  return [...starts, ...within, ...described];
}

function findCommandByName(
  commands: readonly SlashCommandSpec[],
  name: string,
): SlashCommandSpec | undefined {
  const lower = name.toLowerCase();
  return commands.find(
    (cmd) =>
      cmd.name.toLowerCase() === lower ||
      cmd.aliases?.some((alias) => alias.toLowerCase() === lower),
  );
}

function matchConfigValue(option: SessionConfigOption, rawArg: string): string | undefined {
  const needle = rawArg.trim().toLowerCase();
  if (!needle) return undefined;
  const exactValue = option.values.find((v) => v.value.toLowerCase() === needle);
  if (exactValue) return exactValue.value;
  const exactName = option.values.find((v) => v.name.toLowerCase() === needle);
  if (exactName) return exactName.value;
  const partialMatches = option.values.filter(
    (v) => v.value.toLowerCase().includes(needle) || v.name.toLowerCase().includes(needle),
  );
  if (partialMatches.length === 1) return partialMatches[0]!.value;
  return undefined;
}

const RESERVED_CONFIG_COMMANDS = new Set([
  "model",
  "mode",
  "permissions",
  "effort",
  "fast",
  "approvals",
]);

function invalidOptionError(locale: Locale, option: SessionConfigOption, badArg: string): SlashResolution {
  const validValues = option.values.map((v) => v.value);
  const joined = validValues.join(locale === "zh" || locale === "ja" ? "、" : ", ");
  const message =
    locale === "en"
      ? `Unknown value "${badArg}". Available: ${joined}`
      : locale === "ja"
        ? `無効な値「${badArg}」です。選択可能：${joined}`
        : `无效取值「${badArg}」，可选值：${joined}`;
  return { kind: "error", code: "invalid_option_value", message, validValues };
}

function missingOptionError(locale: Locale, name: string): SlashResolution {
  const message =
    locale === "en"
      ? `/${name} is not available for this session.`
      : locale === "ja"
        ? `このセッションでは /${name} は利用できません。`
        : `当前会话不支持 /${name} 设置。`;
  return { kind: "error", code: "missing_option", message };
}

function unexpectedArgsError(locale: Locale, commandName: string): SlashResolution {
  const message =
    locale === "en"
      ? `/${commandName} does not take arguments.`
      : locale === "ja"
        ? `/${commandName} に引数は不要です。`
        : `/${commandName} 不需要参数。`;
  return { kind: "error", code: "unexpected_args", message };
}

/**
 * Resolves a submitted slash command deterministically for both Mobile and Desktop.
 * HARD INVARIANT: Invalid arguments to local config/control commands (e.g. `/model typo`,
 * `/mode bad`, `/effort bogus`, `/fork extra`) ALWAYS return `{ kind: "error" }` and NEVER
 * fall through to `sessions.prompt`.
 */
export function resolveSlashExecution(input: {
  text: string;
  commands: readonly SlashCommandSpec[];
  config?: readonly SessionConfigOption[];
  agent: string;
  locale?: Locale;
  /** When true, Codex `/status` passes through immediately to the Codex driver instead of local summary. */
  codexNativeStatus?: boolean;
}): SlashResolution {
  const locale = input.locale ?? "zh";
  const agent = input.agent.toLowerCase();
  const parsed = parseSlashCommand(input.text);
  if (!parsed) {
    return { kind: "passthrough", text: input.text };
  }

  const command = findCommandByName(input.commands, parsed.name);
  const config = input.config ?? [];

  // Never let a known config command like `/model typo` leak to the LLM even when the agent has no model option.
  if (!command) {
    if (RESERVED_CONFIG_COMMANDS.has(parsed.name)) {
      return missingOptionError(locale, parsed.name);
    }
    return {
      kind: "passthrough",
      text: parsed.normalized,
      immediate: agent === "codex" && CODEX_IMMEDIATE_COMMANDS.has(parsed.name),
    };
  }

  if (!command.action) {
    return {
      kind: "passthrough",
      text: parsed.normalized,
      immediate: agent === "codex" && CODEX_IMMEDIATE_COMMANDS.has(parsed.name),
    };
  }

  if (command.action === "status" && input.codexNativeStatus && agent === "codex") {
    return { kind: "passthrough", text: parsed.normalized, immediate: true };
  }

  if (command.action === "goal" && parsed.args && parsed.args.toLowerCase() !== "edit") {
    return { kind: "passthrough", text: parsed.normalized, immediate: true };
  }

  if (command.action === "new" || command.action === "fork" || command.action === "clear_draft") {
    if (parsed.args) return unexpectedArgsError(locale, parsed.name);
    return { kind: "execute", action: command.action, command, args: "" };
  }

  if (command.action === "set_config") {
    const option = config.find((opt) => opt.id === command.optionId);
    if (!option) return missingOptionError(locale, parsed.name);

    if (command.name === "plan") {
      const targetPlanValue = option.id === "plan" ? "on" : "plan";
      if (!parsed.args) {
        return {
          kind: "execute",
          action: "set_config",
          command,
          args: "",
          optionId: option.id,
          resolvedValue: targetPlanValue,
        };
      }
      const matched = matchConfigValue(option, parsed.args);
      if (matched) {
        return {
          kind: "execute",
          action: "set_config",
          command,
          args: parsed.args,
          optionId: option.id,
          resolvedValue: matched,
        };
      }
      // `/plan refactor auth` switches to plan mode and sends the rest as a prompt.
      return {
        kind: "execute",
        action: "set_config",
        command,
        args: parsed.args,
        optionId: option.id,
        resolvedValue: targetPlanValue,
        followUpPrompt: parsed.args,
      };
    }

    if (!parsed.args) {
      return {
        kind: "execute",
        action: "settings",
        command,
        args: "",
        optionId: option.id,
      };
    }
    const matched = matchConfigValue(option, parsed.args);
    if (!matched) return invalidOptionError(locale, option, parsed.args);
    return {
      kind: "execute",
      action: "set_config",
      command,
      args: parsed.args,
      optionId: option.id,
      resolvedValue: matched,
    };
  }

  return {
    kind: "execute",
    action: command.action,
    command,
    args: parsed.args,
    ...(command.optionId ? { optionId: command.optionId } : {}),
  };
}
