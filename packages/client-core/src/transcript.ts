import { parentDirectory, parseFileLink } from "./file-links.js";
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
  previews?: { label: string; source: string }[];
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
    preview: "预览", closePreview: "收起预览", video: "查看录像", openFile: "打开文件", videoFailed: "无法读取录像", videoUnsupported: "设备无法播放这段录像，请打开原文件", videoTooLarge: "录像超过 64 MiB，请打开原文件", cancel: "取消", retry: "重试",
    section: "引用章节", closeSections: "收起章节", snapshot: "全文", patch: "局部变更", record: "记录", visualization: "交互内容", multiple: "可多选", documents: "产物", quote: "引用到回复", wait: "等待", implementation: "实施计划", walkthrough: "完成说明", tasks: "任务清单",
    view: "会话显示", normal: "普通", thinking: "显示思考", verbose: "详细",
    plan: "拟议计划", cwd: "工作目录", path: "路径", search: "搜索", read: "读取", list: "列目录",
    page: "网页", find: "页内查找", opened: "已打开网页", opening: "正在打开网页", question: "问题",
    focus: "当前任务", artifact: "产物", status: "进度", description: "说明", range: "行号",
  },
  en: {
    preview: "Preview", closePreview: "Hide preview", video: "View recording", openFile: "Open file", videoFailed: "Unable to load recording", videoUnsupported: "Cannot play this recording on this device. Open the original file.", videoTooLarge: "Recording exceeds 64 MiB. Open the original file.", cancel: "Cancel", retry: "Retry",
    section: "Quote section", closeSections: "Hide sections", snapshot: "Full text", patch: "Partial change", record: "Entry", visualization: "Interactive content", multiple: "Choose any", documents: "Artifacts", quote: "Quote in reply", wait: "Wait", implementation: "Implementation plan", walkthrough: "Walkthrough", tasks: "Task list",
    view: "Transcript view", normal: "Normal", thinking: "Thinking", verbose: "Verbose",
    plan: "Proposed plan", cwd: "Working directory", path: "Path", search: "Search", read: "Read", list: "List files",
    page: "Page", find: "Find in page", opened: "Opened page", opening: "Opening page", question: "Question",
    focus: "Focus", artifact: "Artifact", status: "Progress", description: "Description", range: "Lines",
  },
  ja: {
    preview: "プレビュー", closePreview: "プレビューを閉じる", video: "録画を見る", openFile: "ファイルを開く", videoFailed: "録画を読み込めません", videoUnsupported: "この端末では再生できません。元のファイルを開いてください", videoTooLarge: "録画が 64 MiB を超えています。元のファイルを開いてください", cancel: "キャンセル", retry: "再試行",
    section: "セクションを引用", closeSections: "セクションを閉じる", snapshot: "全文", patch: "部分変更", record: "履歴", visualization: "インタラクティブ表示", multiple: "複数選択可", documents: "成果物", quote: "返信に引用", wait: "待機", implementation: "実装計画", walkthrough: "作業レポート", tasks: "タスクリスト",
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
    const previews: NonNullable<TranscriptTool["previews"]> = [];
    if (label.action === "question") {
      for (const q of askedQuestions(item)) {
        const header = q.header ?? words.question;
        for (const preview of q.previews) previews.push({ ...preview, label: q.header ? `${q.header} · ${preview.label}` : preview.label });
        fields.push([q.multiple ? `${header} · ${words.multiple}` : header, [q.question, ...q.options.map(option => `· ${option}`)].join("\n")]);
      }
    }
    if (this.verbose && item.name && label.outcome !== "pending" && label.subject && label.subject !== item.name) {
      return { label: { ...label, verb: item.name }, fields, previews };
    }
    return { label, fields, previews };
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
      // Host history can retain only a prefix of a large write (host/slim.ts).
      const markdown = item.status === "completed" && !item.endUnreported && diff?.type === "diff"
        && diff.oldText == null && /\.md$/i.test(artifact)
        && !/\n… \[已(?:省略 \d+ KB，完整内容在电脑上|截断 \d+ KB 超长内容)\]$/.test(diff.newText.slice(-80))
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

/** Files embedded in a document are relative to that document, including
 * Walkthrough images beside a plan in the agent's own artifact directory. */
export function transcriptDocumentBase(path: string | null | undefined, cwd: string | undefined): string | undefined {
  const file = path && parseFileLink(path, cwd);
  return (file && parentDirectory(file.path)) || cwd;
}

type DocumentEntry = { title: string; subtitle?: string };

/** Number only writes of the exact same path in the loaded part of this session.
 * A partial edit is a change to review, never a reconstructed file snapshot. */
export function transcriptDocuments(items: readonly TimelineItem[], adapter: TranscriptAdapter, locale: Locale) {
  const documents = new Map<string, DocumentEntry>();
  if (adapter.turn === "default") return documents;
  const groups = new Map<string, DocumentEntry[]>();
  const words = copy[locale];
  for (const item of items) {
    const doc = transcriptDocument(item, adapter, locale);
    if (!doc) continue;
    documents.set(item.id, doc);
    const path = item.kind === "plan" ? item.path : item.kind === "tool" ? adapter.artifactPath?.(item) : undefined;
    if (!path) continue;
    const history = groups.get(path) ?? [];
    history.push(doc);
    groups.set(path, history);
    if (item.kind !== "tool") continue;
    const name = fileName(path);
    if (doc.title !== name && doc.title === words.artifact) doc.title = name;
    if (transcriptTool(adapter, item, locale).markdown) doc.title += ` · ${words.snapshot}`;
    else if (item.content.some(c => c.type === "patch" || (c.type === "diff" && c.oldText != null))) {
      doc.title += ` · ${words.patch}`;
    }
  }
  for (const history of groups.values()) {
    if (history.length < 2) continue;
    history.forEach((entry, index) => {
      entry.title = `${words.record} ${index + 1}/${history.length} · ${entry.title}`;
    });
  }
  return documents;
}

/** Keep offsets into one Markdown source. Selecting a parent includes its
 * subsections, without eagerly copying a long document for every heading. */
export function documentSections(markdown: string) {
  const sections: { title: string; line: number; level: number; start: number; end: number }[] = [];
  const parents: typeof sections = [];
  let fence = "";
  let offset = 0;
  let line = 0;
  for (const raw of markdown.split("\n")) {
    const start = offset;
    offset += raw.length + 1;
    line++;
    const delimiter = /^ {0,3}(\x60{3,}|~{3,})/.exec(raw)?.[1];
    if (fence) {
      if (delimiter && delimiter[0] === fence[0] && delimiter.length >= fence.length && raw.trim() === delimiter) fence = "";
      continue;
    }
    if (delimiter) { fence = delimiter; continue; }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+)/.exec(raw);
    if (!heading) continue;
    const title = heading[2]!.trim().replace(/[ \t]+#+$/, "");
    if (!title) continue;
    const level = heading[1]!.length;
    while (parents.length && parents.at(-1)!.level >= level) parents.pop()!.end = start;
    const section = { title, level, line, start, end: markdown.length };
    parents.push(section);
    sections.push(section);
  }
  // A lone document heading would duplicate the full quote button.
  return sections.filter(section => section.start > 0 || section.end < markdown.length);
}

export function sectionQuote(text: string, source: string, section: ReturnType<typeof documentSections>[number]): string {
  return `${fileName(source)} · L${section.line}\n${text.slice(section.start, section.end).trimEnd()}`;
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
