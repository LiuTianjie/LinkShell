import { displayModelName, type SessionConfigOption } from "@linkshell/wire";
import type { Locale } from "./i18n.js";
import { formatModelVariantLabel, parseModelVariantName } from "./model-picker.js";

type Copy = Record<Locale, string>;

interface ScopedLabelEntry {
  name: Copy;
  hint?: Copy;
}

const OPTION_LABELS: Record<string, Copy> = {
  model: { zh: "模型", en: "Model", ja: "モデル" },
  effort: { zh: "推理强度", en: "Reasoning Effort", ja: "推論強度" },
  reasoning_effort: { zh: "推理强度", en: "Reasoning Effort", ja: "推論強度" },
  thought_level: { zh: "推理强度", en: "Reasoning Effort", ja: "推論強度" },
  mode: { zh: "权限模式", en: "Permission Mode", ja: "権限モード" },
  permissions: { zh: "权限", en: "Permissions", ja: "権限" },
  fast: { zh: "快速模式", en: "Fast Mode", ja: "高速モード" },
  service_tier: { zh: "响应速度", en: "Service Tier", ja: "速度ティア" },
  plan: { zh: "计划模式", en: "Plan Mode", ja: "プランモード" },
  keep_control: { zh: "空闲时保留控制权", en: "Keep control when idle", ja: "待機中も操作権を保持" },
  agent: { zh: "Agent 角色", en: "Agent Role", ja: "エージェント役割" },
};

const GENERIC_VALUE_LABELS: Record<string, Copy> = {
  default: { zh: "默认", en: "Default", ja: "デフォルト" },
  "default (recommended)": { zh: "默认（推荐）", en: "Default (Recommended)", ja: "デフォルト（推奨）" },
  none: { zh: "关闭", en: "Off", ja: "オフ" },
  minimal: { zh: "最低", en: "Minimal", ja: "最小" },
  low: { zh: "低", en: "Low", ja: "低" },
  medium: { zh: "中", en: "Medium", ja: "中" },
  high: { zh: "高", en: "High", ja: "高" },
  xhigh: { zh: "超高", en: "Extra High", ja: "超高" },
  max: { zh: "最高", en: "Max", ja: "最大" },
  ultra: { zh: "极高", en: "Ultra", ja: "極高" },
  on: { zh: "开", en: "On", ja: "オン" },
  off: { zh: "关", en: "Off", ja: "オフ" },
  custom: { zh: "自定义", en: "Custom", ja: "カスタム" },
  ask: { zh: "每次询问", en: "Ask Every Time", ja: "毎回確認" },
  manual: { zh: "每次询问", en: "Ask Every Time", ja: "毎回確認" },
  "read only": { zh: "只读", en: "Read Only", ja: "読み取り専用" },
  "read-only": { zh: "只读", en: "Read Only", ja: "読み取り専用" },
  auto: { zh: "自动", en: "Auto", ja: "自動" },
  "full access": { zh: "完全访问", en: "Full Access", ja: "フルアクセス" },
  "full-access": { zh: "完全访问", en: "Full Access", ja: "フルアクセス" },
  "accept edits": { zh: "自动接受编辑", en: "Accept Edits", ja: "編集を自動承認" },
  "accept-edits": { zh: "自动接受编辑", en: "Accept Edits", ja: "編集を自動承認" },
  acceptedits: { zh: "自动接受编辑", en: "Accept Edits", ja: "編集を自動承認" },
  "request review": { zh: "请求审查", en: "Request Review", ja: "確認を求める" },
  "request-review": { zh: "请求审查", en: "Request Review", ja: "確認を求める" },
  "bypass permissions": { zh: "跳过所有确认", en: "Bypass Permissions", ja: "すべての確認をスキップ" },
  bypasspermissions: { zh: "跳过所有确认", en: "Bypass Permissions", ja: "すべての確認をスキップ" },
  dontask: { zh: "不询问", en: "Don't Ask", ja: "確認しない" },
  plan: { zh: "计划模式", en: "Plan Mode", ja: "プランモード" },
  "plan mode": { zh: "计划模式", en: "Plan Mode", ja: "プランモード" },
  "auto edit": { zh: "自动编辑", en: "Auto Edit", ja: "自動編集" },
  autoedit: { zh: "自动编辑", en: "Auto Edit", ja: "自動編集" },
  yolo: { zh: "全部自动批准", en: "Auto-Approve All", ja: "すべて自動承認" },
  "always-approve": { zh: "全部自动批准", en: "Always Approve", ja: "常に自動承認" },
  always_approve: { zh: "全部自动批准", en: "Always Approve", ja: "常に自動承認" },
  turbo: { zh: "Turbo", en: "Turbo", ja: "Turbo" },
};

/**
 * Context-scoped labels & hints: `auto` means different things in Claude's `mode`
 * versus Codex's `permissions` preset.
 */
const SCOPED_VALUE_LABELS: Record<string, Record<string, ScopedLabelEntry>> = {
  mode: {
    default: {
      name: { zh: "每次询问", en: "Ask Every Time", ja: "毎回確認" },
      hint: {
        zh: "改文件或运行命令前先问你",
        en: "Ask before editing files or running commands",
        ja: "ファイル編集やコマンド実行の前に確認します",
      },
    },
    acceptedits: {
      name: { zh: "自动接受编辑", en: "Accept Edits", ja: "編集を自動承認" },
      hint: {
        zh: "文件修改直接接受，命令仍会询问",
        en: "Auto-accept file edits; commands still ask",
        ja: "ファイル編集を自動承認し、コマンド実行は確認します",
      },
    },
    "accept-edits": {
      name: { zh: "自动接受编辑", en: "Accept Edits", ja: "編集を自動承認" },
      hint: {
        zh: "文件修改直接接受，命令仍会询问",
        en: "Auto-accept file edits; commands still ask",
        ja: "ファイル編集を自動承認し、コマンド実行は確認します",
      },
    },
    "request-review": {
      name: { zh: "请求审查", en: "Request Review", ja: "確認を求める" },
      hint: {
        zh: "沙箱内自动执行，敏感操作前先问你",
        en: "Run in sandbox; ask before sensitive operations",
        ja: "サンドボックス内で実行し、重要な操作前に確認します",
      },
    },
    plan: {
      name: { zh: "计划模式", en: "Plan Mode", ja: "プランモード" },
      hint: {
        zh: "先出计划，不改文件",
        en: "Plan first without modifying files",
        ja: "ファイルを変更せず先に計画を立てます",
      },
    },
    auto: {
      name: { zh: "自动判断", en: "Auto", ja: "自動判断" },
      hint: {
        zh: "Agent 自己判断哪些操作需要问你",
        en: "Agent decides which actions need confirmation",
        ja: "確認が必要な操作をエージェントが判断します",
      },
    },
    bypasspermissions: {
      name: { zh: "跳过所有确认", en: "Bypass Permissions", ja: "すべての確認をスキップ" },
      hint: {
        zh: "不再询问任何操作",
        en: "Skip all confirmation prompts",
        ja: "すべての確認プロンプトをスキップします",
      },
    },
    dontask: {
      name: { zh: "不询问", en: "Don't Ask", ja: "確認しない" },
    },
    autoedit: {
      name: { zh: "自动编辑", en: "Auto Edit", ja: "自動編集" },
      hint: {
        zh: "自动批准编辑，其他操作仍会询问",
        en: "Auto-approve edits; other actions still ask",
        ja: "編集を自動承認し、他の操作は確認します",
      },
    },
    yolo: {
      name: { zh: "全部自动批准", en: "Auto-Approve All", ja: "すべて自動承認" },
      hint: {
        zh: "所有操作都不再询问",
        en: "Approve all actions without asking",
        ja: "すべての操作を確認なしで承認します",
      },
    },
    "always-approve": {
      name: { zh: "全部自动批准", en: "Always Approve", ja: "常に自動承認" },
      hint: {
        zh: "所有操作都不再询问",
        en: "Approve all actions without asking",
        ja: "すべての操作を確認なしで承認します",
      },
    },
    always_approve: {
      name: { zh: "全部自动批准", en: "Always Approve", ja: "常に自動承認" },
      hint: {
        zh: "所有操作都不再询问",
        en: "Approve all actions without asking",
        ja: "すべての操作を確認なしで承認します",
      },
    },
    turbo: {
      name: { zh: "Turbo", en: "Turbo", ja: "Turbo" },
      hint: {
        zh: "无限制全自动执行，所有操作不再询问",
        en: "Run all commands and edits without restrictions or prompts",
        ja: "制限や確認なしですべての操作を自動実行します",
      },
    },
  },
  permissions: {
    "read-only": {
      name: { zh: "只读", en: "Read Only", ja: "読み取り専用" },
      hint: {
        zh: "能读文件，改文件或运行命令前先问你",
        en: "Read files freely; ask before editing or running commands",
        ja: "読み取りは自由で、編集やコマンド実行前に確認します",
      },
    },
    auto: {
      name: { zh: "自动", en: "Auto", ja: "自動" },
      hint: {
        zh: "可在项目里改文件、运行命令，其它操作先问你",
        en: "Edit files and run commands in the project; ask for everything else",
        ja: "プロジェクト内の編集・実行を許可し、その他は確認します",
      },
    },
    "full-access": {
      name: { zh: "完全访问", en: "Full Access", ja: "フルアクセス" },
      hint: {
        zh: "不再询问，直接改文件、运行任何命令",
        en: "Edit files and run any command without asking",
        ja: "確認なしでファイル編集やあらゆるコマンドを実行します",
      },
    },
    custom: {
      name: { zh: "自定义", en: "Custom", ja: "カスタム" },
    },
  },
  fast: {
    on: {
      name: { zh: "开", en: "On", ja: "オン" },
      hint: {
        zh: "更快的输出，额度消耗更多",
        en: "Faster output with higher quota usage",
        ja: "高速出力（クォータ消費が増加します）",
      },
    },
    off: { name: { zh: "关", en: "Off", ja: "オフ" } },
  },
  service_tier: {
    default: {
      name: { zh: "标准", en: "Standard", ja: "標準" },
      hint: {
        zh: "常规响应速度与配额消耗",
        en: "Standard response speed and quota usage",
        ja: "通常の応答速度とクォータ消費",
      },
    },
    fast: {
      name: { zh: "快速", en: "Fast", ja: "高速" },
      hint: {
        zh: "更快的输出，额度消耗更多",
        en: "Faster output with higher quota usage",
        ja: "高速出力（クォータ消費が増加します）",
      },
    },
    flex: {
      name: { zh: "经济", en: "Flex", ja: "フレックス" },
      hint: {
        zh: "更低消耗，响应速度可能更慢",
        en: "Lower quota usage with slower responses",
        ja: "低消費（応答が遅くなる場合があります）",
      },
    },
  },
  plan: {
    on: {
      name: { zh: "开", en: "On", ja: "オン" },
      hint: {
        zh: "先讨论、出计划，谈好了再动手",
        en: "Discuss and align on a plan before making changes",
        ja: "変更前に計画を相談・合意します",
      },
    },
    off: { name: { zh: "关", en: "Off", ja: "オフ" } },
  },
};

/** Shipped driver English descriptions mapped to localized hints. */
const DRIVER_HINT_MAP: Record<string, Copy> = {
  "fast responses with lighter reasoning": {
    zh: "回复快，思考较浅",
    en: "Fast responses with lighter reasoning",
    ja: "素早い応答（浅めの推論）",
  },
  "balances speed and reasoning depth for everyday tasks": {
    zh: "兼顾速度和思考深度，适合日常任务",
    en: "Balances speed and reasoning depth for everyday tasks",
    ja: "速度と推論の深さのバランスが良い標準設定",
  },
  "greater reasoning depth for complex problems": {
    zh: "思考更深，适合复杂问题",
    en: "Greater reasoning depth for complex problems",
    ja: "複雑な問題向けの深い推論",
  },
  "extra high reasoning depth for complex problems": {
    zh: "思考很深，适合复杂问题",
    en: "Extra high reasoning depth for complex problems",
    ja: "難題向けの非常に深い推論",
  },
  "maximum reasoning depth for the hardest problems": {
    zh: "最深的思考，适合最难的问题",
    en: "Maximum reasoning depth for the hardest problems",
    ja: "最難関の課題向けの最大推論",
  },
  "maximum reasoning with automatic task delegation": {
    zh: "最深的思考，并自动分派子任务",
    en: "Maximum reasoning with automatic task delegation",
    ja: "最大推論とサブタスクの自動委任",
  },
  "standard claude code agent": {
    zh: "标准的 Claude Code Agent",
    en: "Standard Claude Code agent",
    ja: "標準の Claude Code エージェント",
  },
};

const DEFAULT_MODEL_HINT: Copy = {
  zh: "推荐，跟随 Agent 的默认选择",
  en: "Recommended; follows the agent's default",
  ja: "推奨・エージェントの既定に従います",
};

/** What the agents say an option is for (Claude's ACP adapter), in each language. */
const OPTION_DESCRIPTIONS: Record<string, Copy> = {
  "turn off to let desktop codex open this session after you leave and work finishes.": {
    zh: "关闭此项，桌面端 Codex 可在所有设备离开会话且任务结束后接手。",
    en: "Turn off to let desktop Codex open this session after you leave and work finishes.",
    ja: "オフにすると、すべての端末でセッションを閉じて作業が完了した後、デスクトップ版の Codex で開けます。",
  },
  "ai model to use": { zh: "要使用的 AI 模型", en: "AI model to use", ja: "使用する AI モデル" },
  "available effort levels for this model": { zh: "此模型可用的推理强度", en: "Available effort levels for this model", ja: "このモデルで使える推論強度" },
  "faster responses on supported models": { zh: "在支持的模型上回复更快", en: "Faster responses on supported models", ja: "対応モデルで応答を高速化" },
  "dynamic workflows on every task, at any effort level": { zh: "每个任务都使用动态工作流，任何推理强度均可", en: "Dynamic workflows on every task, at any effort level", ja: "推論強度を問わず、すべてのタスクで動的ワークフローを使用" },
  "session permission mode": { zh: "会话的权限模式", en: "Session permission mode", ja: "セッションの権限モード" },
};

/** The same, by option id, for when an agent rewords them. */
const OPTION_DESCRIPTIONS_BY_ID: Record<string, string> = {
  model: "ai model to use",
  effort: "available effort levels for this model",
  fast: "faster responses on supported models",
  ultracode: "dynamic workflows on every task, at any effort level",
  mode: "session permission mode",
};

/**
 * An option's description in `locale`: the known ones translated (by their words, else by the
 * option's id), anything else as the agent said it. Nothing when the agent said nothing.
 */
export function formatConfigOptionDescription(
  option: Pick<SessionConfigOption, "id" | "description">,
  locale: Locale = "zh",
): string | undefined {
  const said = option.description?.trim();
  if (!said) return undefined;
  const known = OPTION_DESCRIPTIONS[said.toLowerCase()] ?? (locale === "en" ? undefined : OPTION_DESCRIPTIONS[OPTION_DESCRIPTIONS_BY_ID[option.id.trim().toLowerCase()] ?? ""]);
  return known ? known[locale] : said;
}

/** Localized heading for a `SessionConfigOption` (Model / Reasoning Effort / Permission Mode / …). */
export function formatConfigOptionLabel(
  option: Pick<SessionConfigOption, "id" | "name" | "category">,
  locale: Locale = "zh",
): string {
  const byId = OPTION_LABELS[option.id.trim().toLowerCase()];
  if (byId) return byId[locale];
  if (option.category === "effort") return OPTION_LABELS.effort![locale];
  if (option.category === "mode") return OPTION_LABELS.mode![locale];
  if (option.category === "model") return OPTION_LABELS.model![locale];
  return option.name;
}

/** Localizes a standalone option value name (`low`, `xhigh`, `bypassPermissions`, model ids, …). */
export function formatOptionValueName(raw: string, locale: Locale = "zh"): string {
  const key = raw.trim().toLowerCase();
  const mapped = GENERIC_VALUE_LABELS[key];
  if (mapped) return mapped[locale];
  return displayModelName(raw);
}

/** Read-only Q&A mode (`ask`) when paired with `default` (Cursor / Grok: default + plan + ask). */
const ASK_QA_MODE_LABEL: ScopedLabelEntry = {
  name: { zh: "问答模式", en: "Ask Mode", ja: "質問モード" },
  hint: {
    zh: "只讨论和问答，不修改文件",
    en: "Answer questions without modifying files",
    ja: "ファイルを変更せず質問に答えます",
  },
};

function resolveScopedLabel(
  option: Pick<SessionConfigOption, "id" | "category" | "values">,
  valueKey: string,
): ScopedLabelEntry | undefined {
  const scopeKey = option.id.trim().toLowerCase();
  const isModeScope = scopeKey === "mode" || option.category === "mode";
  if (isModeScope && valueKey === "ask" && option.values.some((entry) => entry.value.trim().toLowerCase() === "default")) {
    return ASK_QA_MODE_LABEL;
  }
  if (scopeKey in SCOPED_VALUE_LABELS) {
    return SCOPED_VALUE_LABELS[scopeKey]?.[valueKey];
  }
  if (option.category && option.category in SCOPED_VALUE_LABELS) {
    return SCOPED_VALUE_LABELS[option.category]?.[valueKey];
  }
  return undefined;
}

/**
 * Localized display label for a specific `value` of a `SessionConfigOption`.
 * Honors `zh` / `en` / `ja` consistently across Mobile and Desktop.
 */
export function formatConfigValueLabel(
  option: Pick<SessionConfigOption, "id" | "category" | "values">,
  value: string,
  locale: Locale = "zh",
): string {
  const reported = option.values.find((entry) => entry.value === value);
  if (option.category === "model") {
    const defaultWord = GENERIC_VALUE_LABELS.default![locale];
    if (value === "default" && reported?.description && reported.description.length <= 24) {
      return `${defaultWord} · ${reported.description}`;
    }
    const base =
      value === "default"
        ? defaultWord
        : reported?.name
          ? formatOptionValueName(reported.name, locale)
          : displayModelName(value);
    return reported?.group ? `${reported.group} · ${base}` : base;
  }
  const valueKey = value.trim().toLowerCase();
  const scoped = resolveScopedLabel(option, valueKey);
  if (scoped) return scoped.name[locale];
  const genericByValue = GENERIC_VALUE_LABELS[valueKey];
  if (genericByValue) return genericByValue[locale];
  if (reported?.name) {
    const genericByName = GENERIC_VALUE_LABELS[reported.name.trim().toLowerCase()];
    if (genericByName) return genericByName[locale];
    return reported.name;
  }
  return value;
}

/** Localized explanatory hint for a `SessionConfigOption` value, if any. */
export function formatConfigValueHint(
  option: Pick<SessionConfigOption, "id" | "category" | "values">,
  value: string,
  locale: Locale = "zh",
): string | undefined {
  const reported = option.values.find((entry) => entry.value === value)?.description;
  if (option.category === "model") {
    return value === "default" ? DEFAULT_MODEL_HINT[locale] : reported;
  }
  const scoped = resolveScopedLabel(option, value.trim().toLowerCase());
  if (scoped?.hint) return scoped.hint[locale];
  if (!reported) return undefined;
  const translated = DRIVER_HINT_MAP[reported.trim().toLowerCase()];
  return translated ? translated[locale] : reported;
}

/** Compact chip label for a model option (resolves `"default"` to its short model description when present). */
export function formatModelChipLabel(option: SessionConfigOption, locale: Locale = "zh"): string {
  const current = option.values.find((entry) => entry.value === option.current);
  if (option.current === "default" && current?.description && current.description.length <= 24) {
    return current.description;
  }
  if (option.current === "default") return GENERIC_VALUE_LABELS.default![locale];
  const raw = displayModelName(current?.name ?? option.current);
  const parsed = parseModelVariantName(raw);
  if (parsed.rawVariant) {
    return `${parsed.familyName} ${formatModelVariantLabel(parsed.rawVariant, parsed.familyName, locale)}`;
  }
  return raw;
}

/** Formats a pre-session model menu entry (`agents.models` item) honoring `group` and `locale`. */
export function formatModelListItem(
  entry: { value?: string; name: string; description?: string; group?: string },
  locale: Locale = "zh",
): string {
  const base =
    entry.value === "default" && entry.description && entry.description.length <= 24
      ? `${GENERIC_VALUE_LABELS.default![locale]} · ${entry.description}`
      : formatOptionValueName(entry.name, locale);
  return entry.group ? `${entry.group} · ${base}` : base;
}

/** True when an option is a binary `on`/`off` toggle rather than a multi-choice picker. */
export function isToggleConfigOption(option: Pick<SessionConfigOption, "values">): boolean {
  const values = option.values.map((v) => v.value).sort();
  return values.length === 2 && values[0] === "off" && values[1] === "on";
}

/**
 * Compact text label for a merged composer config pill (`model · effort`).
 * Falls back to `sessionModel` when an older host omits the `model` config option.
 * Never repeats a risky permission mode label (e.g. "完全访问" / "Full access") when
 * the warning shield icon is already displayed alongside the text.
 */
export function formatComposerConfigSummary(
  options: SessionConfigOption[],
  locale: Locale = "zh",
  sessionModel?: string,
): string {
  const model = options.find((option) => option.category === "model");
  const effort = options.find((option) => option.category === "effort");
  const mode = options.find((option) => option.category === "mode" && !isToggleConfigOption(option));
  const risky = !!mode && isRiskyConfigValue(mode.current);
  const modelText = model
    ? formatModelChipLabel(model, locale)
    : sessionModel?.trim()
      ? displayModelName(sessionModel.trim())
      : undefined;
  const primary = modelText ?? (!risky && mode ? formatConfigValueLabel(mode, mode.current, locale) : undefined);
  const effortText = effort ? formatConfigValueLabel(effort, effort.current, locale) : undefined;
  return [primary, effortText].filter(Boolean).join(" · ");
}

/** True when a permission mode bypasses approval prompts and warrants warning styling. */
export function isRiskyConfigValue(value: string): boolean {
  return (
    value === "full-access" ||
    value === "bypassPermissions" ||
    value === "dontAsk" ||
    value === "yolo" ||
    value === "always-approve" ||
    value === "always_approve" ||
    value === "turbo"
  );
}
