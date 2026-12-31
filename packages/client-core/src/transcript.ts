import type { Locale } from "./i18n.js";
import type { TimelineItem } from "./timeline.js";
import { hasVisualization, transcriptParts, widgetName } from "./transcript-widget.js";
import { askedQuestions, fileName, formatElapsedIn, headingOf, proposedPlan, toolAction, toolLabel, toolPath, type ToolItem, type ToolLabel } from "./tool-labels.js";

type Message = Extract<TimelineItem, { kind: "agent" }>;
export type TranscriptMode = "normal" | "thinking" | "verbose";
type StepGroup = "steps" | "explore" | "commands" | "web" | "changes" | "coordination";

export interface TranscriptTool {
  label: ToolLabel;
  /** Whitelisted details for the disclosure. Never dump arbitrary tool arguments. */
  fields?: [string, string][];
  emphasis?: "focus" | "artifact";
  /** A new Markdown artifact can be read directly, without opening the diff. */
  markdown?: string;
}

export interface TranscriptAdapter {
  readonly turn: "default" | "phased" | "inline";
  readonly modes: readonly TranscriptMode[];
  readonly showThinking: boolean;
  artifactPath?(item: ToolItem): string | undefined;
  readonly verbose: boolean;
  planTitle?(item: Extract<TimelineItem, { kind: "plan" }>, locale: Locale): string | undefined;
  message(item: Message): "commentary" | "plan" | undefined;
  /** Undefined keeps the item visible between neighboring groups. */
  group(item: ToolItem): StepGroup | undefined;
  tool(item: ToolItem, locale: Locale): TranscriptTool;
  summary(steps: readonly Extract<TimelineItem, { kind: "tool" | "thought" }>[], locale: Locale): string | undefined;
}

const copy = {
  zh: {
    visualization: "交互内容", multiple: "可多选", documents: "产物", quote: "引用到回复", wait: "等待", implementation: "实施计划", walkthrough: "完成说明", tasks: "任务清单",
    view: "会话显示", normal: "普通", thinking: "显示思考", verbose: "详细",
    plan: "拟议计划", cwd: "工作目录", path: "路径", search: "搜索", read: "读取", list: "列目录",
    page: "网页", find: "页内查找", opened: "已打开网页", opening: "正在打开网页", question: "问题",
    focus: "当前任务", artifact: "产物", status: "进度", description: "说明", range: "行号",
  },
  en: {
    visualization: "Interactive content", multiple: "Choose any", documents: "Artifacts", quote: "Quote in reply", wait: "Wait", implementation: "Implementation plan", walkthrough: "Walkthrough", tasks: "Task list",
    view: "Transcript view", normal: "Normal", thinking: "Thinking", verbose: "Verbose",
    plan: "Proposed plan", cwd: "Working directory", path: "Path", search: "Search", read: "Read", list: "List files",
    page: "Page", find: "Find in page", opened: "Opened page", opening: "Opening page", question: "Question",
    focus: "Focus", artifact: "Artifact", status: "Progress", description: "Description", range: "Lines",
  },
  ja: {
    visualization: "インタラクティブ表示", multiple: "複数選択可", documents: "成果物", quote: "返信に引用", wait: "待機", implementation: "実装計画", walkthrough: "作業レポート", tasks: "タスクリスト",
    view: "会話の表示", normal: "標準", thinking: "思考を表示", verbose: "詳細",
    plan: "提案された計画", cwd: "作業ディレクトリ", path: "パス", search: "検索", read: "読み取り", list: "一覧表示",
    page: "ページ", find: "ページ内検索", opened: "ページを開きました", opening: "ページを開いています", question: "質問",
    focus: "現在のタスク", artifact: "成果物", status: "進捗", description: "説明", range: "行番号",
  },
};

export const transcriptCopy = (locale: Locale) => copy[locale];

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

const fallback: TranscriptAdapter = {
  turn: "default",
  modes: ["normal"],
  showThinking: false,
  verbose: false,
  message: () => undefined,
  group: () => "steps",
  tool: (item, locale) => ({ label: toolLabel(item, locale) }),
  summary: () => undefined,
};

function standalone(item: ToolItem, groupFailures = false): boolean {
  if (!groupFailures && item.status === "failed") return true;
  if (item.detail?.type === "mcp" && item.detail.app) return true;
  if (item.content.some(c => c.type === "content" && (c.content.type === "audio" || c.content.type === "resource"))) return true;
  const action = toolAction(item);
  return action === "question" || action === "plan" || action === "send_file" || action === "review" ||
    action === "agent" || action === "workflow" ||
    item.content.some(entry => entry.type === "content" && entry.content.type === "resource_link" && entry.content.kind !== "skill");
}

function targetFields(item: ToolItem, locale: Locale): [string, string][] {
  const words = copy[locale];
  const input = record(item.rawInput);
  const fields: [string, string][] = [];
  const path = toolPath(item);
  const cwd = text(input.cwd);
  if (cwd) fields.push([words.cwd, cwd]);
  if (path && !item.content.some(c => c.type === "diff" || c.type === "patch")) fields.push([words.path, path]);
  return fields;
}

const codex: TranscriptAdapter = {
  ...fallback,
  turn: "phased",
  modes: ["normal", "verbose"],
  message: item => item.proposedPlan ? "plan" : item.phase === "commentary" ? "commentary" : undefined,
  group(item) {
    if (standalone(item)) return undefined;
    switch (toolAction(item)) {
      case "read": case "list": case "find": case "search": return "explore";
      case "command": return "commands";
      case "fetch": case "web_search": return "web";
      case "edit": case "create": case "move": case "delete": return "changes";
      default: return "steps";
    }
  },
  summary(steps, locale) {
    if (steps[0]?.kind !== "tool" || this.group(steps[0]) !== "explore") return undefined;
    const files = new Set<string>();
    let searches = 0, lists = 0;
    for (const step of steps) {
      if (step.kind !== "tool") return undefined;
      switch (toolAction(step)) {
        case "read": files.add(toolPath(step) ?? step.id); break;
        case "list": lists++; break;
        default: searches++;
      }
    }
    const n = files.size;
    const parts = {
      zh: [n && `${n} 个文件`, searches && `${searches} 次搜索`, lists && `${lists} 次目录浏览`],
      en: [n && `${n} file${n === 1 ? "" : "s"}`, searches && `${searches} search${searches === 1 ? "" : "es"}`, lists && `${lists} list${lists === 1 ? "" : "s"}`],
      ja: [n && `ファイル ${n} 件`, searches && `検索 ${searches} 回`, lists && `一覧表示 ${lists} 回`],
    }[locale].filter(Boolean);
    return { zh: "已探索 ", en: "Explored ", ja: "調査済み " }[locale] + parts.join(locale === "en" ? ", " : "、");
  },
  tool(item, locale) {
    const words = copy[locale];
    const label = toolLabel(item, locale);
    const input = record(item.rawInput);
    const fields = targetFields(item, locale);
    if (item.name === "sleep" && item.toolKind === "think" && typeof input.durationMs === "number") {
      return { label: { ...label, verb: words.wait, subject: formatElapsedIn(input.durationMs, locale) } };
    }
    if (item.detail?.type === "review" && text(input.review)) {
      return { label, fields, markdown: text(input.review) };
    }
    if (label.action === "command" && Array.isArray(input.commandActions)) {
      for (const raw of input.commandActions) {
        const action = record(raw);
        const title = action.type === "read" ? words.read : action.type === "listFiles" ? words.list : action.type === "search" ? words.search : undefined;
        const target = [text(action.query), text(action.path)].filter(Boolean).join(" · ");
        if (title && target) fields.push([title, target]);
      }
    }
    if (label.action === "web_search") {
      const action = record(input.action);
      const url = text(action.url);
      const pattern = text(action.pattern);
      if (url) fields.push([words.page, url]);
      if (Array.isArray(action.queries)) {
        for (const query of action.queries) if (text(query)) fields.push([words.search, text(query)]);
      }
      if (label.outcome !== "pending") {
        if (action.type === "openPage" && url) {
          const verb = label.outcome === "running" ? words.opening : words.opened;
          return { label: { ...label, verb, subject: url }, fields };
        }
        if (action.type === "findInPage" && pattern) return { label: { ...label, verb: words.find, subject: pattern }, fields };
      }
    }
    return { label, fields };
  },
};

const claude: TranscriptAdapter = {
  ...fallback,
  turn: "inline",
  modes: ["normal", "thinking", "verbose"],
  // Claude's step summary includes the number of failed calls and expands on jump.
  group: item => standalone(item, true) ? undefined : "steps",
  tool(item, locale) {
    const label = toolLabel(item, locale);
    const words = copy[locale];
    const fields = targetFields(item, locale);
    if (label.action === "question") {
      for (const q of askedQuestions(item)) {
        const header = q.header ?? words.question;
        fields.push([q.multiple ? `${header} · ${words.multiple}` : header, [q.question, ...q.options.map(option => `· ${option}`)].join("\n")]);
      }
    }
    if (this.verbose && item.name && label.outcome !== "pending" && label.subject && label.subject !== item.name) {
      return { label: { ...label, verb: item.name }, fields };
    }
    return { label, fields };
  },
};

function focusOf(item: ToolItem): string {
  const input = record(item.rawInput);
  if (item.name === "update_focus") return text(input.focus) || text(input.Focus);
  if (item.name === "task_boundary") return text(input.TaskName);
  return "";
}

function artifactOf(item: ToolItem): string | undefined {
  const path = toolPath(item);
  if (!path || !["create", "edit"].includes(toolAction(item))) return undefined;
  const input = record(item.rawInput);
  return input.IsArtifact === true || /(?:^|\/)\.gemini\/antigravity(?:-cli|-ide)?\/brain\/[^/]+\/[^/]+$/i.test(path.replaceAll("\\", "/"))
    ? path : undefined;
}

const antigravity: TranscriptAdapter = {
  ...fallback,
  turn: "inline",
  modes: ["normal", "verbose"],
  artifactPath: artifactOf,
  planTitle(item, locale) {
    if (item.markdown && item.id.startsWith("plan:agy-plan:")) return copy[locale].implementation;
    if (!item.title && item.entries.length) return copy[locale].tasks;
    return item.title;
  },
  group(item) {
    if (standalone(item) || focusOf(item) || artifactOf(item)) return undefined;
    return toolAction(item).startsWith("agent_") ? "coordination" : "steps";
  },
  tool(item, locale) {
    const label = toolLabel(item, locale);
    const input = record(item.rawInput);
    const words = copy[locale];
    const fields = targetFields(item, locale);
    const focus = focusOf(item);
    if (focus) {
      if (text(input.TaskStatus)) fields.push([words.status, text(input.TaskStatus)]);
      if (text(input.TaskSummary)) fields.push([words.description, text(input.TaskSummary)]);
      return { label: { ...label, verb: words.focus, subject: focus }, fields, emphasis: "focus" };
    }
    const artifact = artifactOf(item);
    if (artifact) {
      const diff = item.content.find(c => c.type === "diff");
      const markdown = item.status === "completed" && diff?.type === "diff" && diff.oldText == null && /\.md$/i.test(artifact)
        ? diff.newText : undefined;
      const name = fileName(artifact);
      const file = name.toLowerCase();
      const verb = file === "implementation_plan.md" ? words.implementation
        : file === "walkthrough.md" ? words.walkthrough
          : file === "task.md" ? words.tasks : words.artifact;
      return { label: { ...label, verb, subject: name }, fields, emphasis: "artifact", markdown };
    }
    const start = input.StartLine ?? item.locations?.[0]?.line;
    if (typeof start === "number") {
      const end = input.EndLine;
      fields.push([words.range, typeof end === "number" && end > start ? `${start}–${end}` : String(start)]);
    }
    const summary = text(input.toolSummary) || text(input.toolAction) || (item.name && item.title !== item.name ? text(item.title) : "");
    if (summary && summary !== label.subject && !item.detail) fields.push([words.description, summary]);
    return { label, fields };
  },
};

// Gemini's ACP replay often has only the display title and kind. Live locations
// and structured results enrich that title without parsing localized prose.
const gemini: TranscriptAdapter = {
  ...fallback,
  turn: "inline",
  modes: ["normal", "thinking", "verbose"],
  group(item) {
    if (standalone(item)) return undefined;
    switch (item.toolKind) {
      case "read": case "search": return "explore";
      case "fetch": return "web";
      case "execute": return "commands";
      default: return undefined;
    }
  },
  tool(item, locale) {
    const label = toolLabel(item, locale);
    const fields = targetFields(item, locale);
    const seen = new Set(fields.map(([, value]) => value));
    for (const location of item.locations ?? []) {
      const target = location.line == null ? location.path : `${location.path}:${location.line}`;
      if (!seen.has(target)) fields.push([copy[locale].path, target]);
      seen.add(target);
    }
    const title = item.title.trim();
    if (title && title !== label.subject && !item.detail) {
      if (label.subject && !seen.has(label.subject)) fields.push([copy[locale].description, label.subject]);
      return { label: { ...label, subject: title, style: "text" }, fields };
    }
    return { label, fields };
  },
};

// Rows are recycled by both virtual lists. Keep projections by immutable item,
// never by session ID, so pages that leave the store remain collectible.
const presentations = new WeakMap<TranscriptAdapter, Record<Locale, WeakMap<ToolItem, TranscriptTool>>>();

export function transcriptTool(adapter: TranscriptAdapter, item: ToolItem, locale: Locale): TranscriptTool {
  let cache = presentations.get(adapter);
  if (!cache) {
    cache = { zh: new WeakMap(), en: new WeakMap(), ja: new WeakMap() };
    presentations.set(adapter, cache);
  }
  const prior = cache[locale].get(item);
  if (prior) return prior;
  const result = adapter.tool(item, locale);
  cache[locale].set(item, result);
  return result;
}

/** Outline entries point to the original item, including each revision of
 * the same path. No reads of the current file or calls to the original tool. */
export function transcriptDocument(
  item: TimelineItem, adapter: TranscriptAdapter, locale: Locale,
): { title: string; subtitle?: string } | undefined {
  if (adapter.turn === "default") return;
  const words = copy[locale];
  if (item.kind === "plan" && (item.markdown || item.path || item.entries.length)) {
    const title = adapter.planTitle?.(item, locale) ?? item.title ?? (item.markdown ? words.plan : words.tasks);
    return { title, subtitle: item.path ?? (item.markdown ? headingOf(item.markdown) : item.entries[0]?.content) };
  }
  if (item.kind === "agent" && !item.streaming && adapter.turn === "phased") {
    if (item.proposedPlan && item.text.trim()) return { title: words.plan, subtitle: headingOf(item.text) };
    if (hasVisualization(item.text)) {
      const files = transcriptParts(item.text, false)?.flatMap(part => part.type === "visualization" ? [widgetName(part)] : []);
      if (files?.length) return { title: words.visualization, subtitle: files.join(", ") };
    }
  }
  if (item.kind !== "tool" || item.status !== "completed" || item.endUnreported) return;
  if (adapter.artifactPath?.(item)) {
    const { label } = transcriptTool(adapter, item, locale);
    return { title: label.verb || words.artifact, subtitle: toolPath(item) };
  }
  if (item.detail?.type === "mcp" && item.detail.app) {
    return { title: item.detail.tool, subtitle: item.detail.server };
  }
  if (toolAction(item) === "plan" || (adapter.artifactPath && item.name === "exit_plan_mode")) {
    const plan = proposedPlan(item);
    if (plan) return { title: words.plan, subtitle: headingOf(plan) };
  }
  return;
}

// Stable identities double as keys for the completed-turn and streaming prefix caches.
const adapters = new Map<string, TranscriptAdapter>([
  ["codex", codex], ["claude", claude], ["gemini", gemini], ["antigravity", antigravity], ["agy", antigravity],
]);
const thinking = new Map([claude, gemini].map(adapter => [adapter, { ...adapter, showThinking: true }]));
const verbose = new Map([...new Set(adapters.values())].map(adapter => [
  adapter, { ...adapter, verbose: true, showThinking: thinking.has(adapter), group: () => undefined },
]));

export function transcriptAdapter(agent?: string, mode: TranscriptMode = "normal"): TranscriptAdapter {
  const adapter = adapters.get(agent ?? "") ?? fallback;
  if (mode === "thinking") return thinking.get(adapter) ?? adapter;
  if (mode === "verbose") return verbose.get(adapter) ?? fallback;
  return adapter;
}
