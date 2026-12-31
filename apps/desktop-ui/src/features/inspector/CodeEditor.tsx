import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, indentOnInput, indentUnit, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { Locale } from "@linkshell/client-core";
import "./CodeEditor.css";

export interface CodeEditorHandle {
  /** Puts the cursor at the start of `line` (1-based) and brings it to the top. */
  goToLine(line: number): void;
  scrollTop(): number;
}

interface CodeEditorProps {
  value: string;
  path: string;
  locale: Locale;
  ariaLabel: string;
  /** Where to start: the line the reader was looking at, and the same scroll position. */
  target?: { line: number; scrollTop: number } | null;
  onReady?: (scrollTop: number) => void;
  onChange: (value: string) => void;
  onSave: () => void;
  /** Escape with nothing else to dismiss; true when it was taken. */
  onEscape: (scrollTop: number) => boolean;
}

/** The same token colours as code blocks in the conversation (`--code-token-*`). */
const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword], color: "var(--code-token-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "var(--code-token-string)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.typeName, tags.className, tags.namespace], color: "var(--code-token-function)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.constant(tags.variableName), tags.literal], color: "var(--code-token-constant)" },
  { tag: [tags.comment], color: "var(--code-token-comment)" },
  { tag: [tags.link, tags.url], color: "var(--code-token-link)" },
  { tag: [tags.heading], color: "var(--code-token-keyword)", fontWeight: "600" },
  { tag: [tags.strong], fontWeight: "600" },
  { tag: [tags.inserted], color: "var(--code-token-inserted)" },
  { tag: [tags.deleted], color: "var(--code-token-deleted)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--ls-code)", color: "var(--ls-code-fg)", fontSize: "var(--ls-code-font-size)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "var(--ls-code-line-height)", overflow: "auto" },
  ".cm-content": { padding: "8px 0", caretColor: "var(--ls-fg)", fontVariantLigatures: "none" },
  ".cm-line": { padding: "0 12px 0 8px" },
  ".cm-gutters": { backgroundColor: "var(--ls-code)", color: "var(--ls-fg-4)", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 14px", minWidth: "40px" },
  ".cm-activeLine": { backgroundColor: "var(--ls-hover)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--ls-hover)", color: "var(--ls-fg-2)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": { backgroundColor: "var(--ls-selection)" },
  ".cm-selectionMatch": { backgroundColor: "var(--ls-accent-soft)" },
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": { backgroundColor: "var(--ls-accent-soft)", outline: "none" },
  ".cm-cursor": { borderLeftColor: "var(--ls-fg)", borderLeftWidth: "1.5px" },
  ".cm-panels": { backgroundColor: "var(--ls-card)", color: "var(--ls-fg)", fontFamily: "var(--font-sans)", fontSize: "var(--ls-text-sm)" },
  ".cm-panels-top": { borderBottom: "var(--ls-divider)" },
  ".cm-panels-bottom": { borderTop: "var(--ls-divider)" },
  // Find on the first row, replace on the second, the options last: it fits the narrowest panel.
  ".cm-panel.cm-search": { padding: "8px 34px 8px 10px", display: "grid", gridTemplateColumns: "minmax(0, 1fr) repeat(3, auto)", alignItems: "center", gap: "6px" },
  ".cm-panel.cm-search br": { display: "none" },
  ".cm-panel.cm-search [name=search]": { gridColumn: "1", gridRow: "1", width: "100%" },
  ".cm-panel.cm-search [name=next]": { gridColumn: "2", gridRow: "1" },
  ".cm-panel.cm-search [name=prev]": { gridColumn: "3", gridRow: "1" },
  ".cm-panel.cm-search [name=select]": { gridColumn: "4", gridRow: "1" },
  ".cm-panel.cm-search [name=replace]": { gridColumn: "1", gridRow: "2", width: "100%" },
  ".cm-panel.cm-search button[name=replace]": { gridColumn: "2", width: "auto" },
  ".cm-panel.cm-search [name=replaceAll]": { gridColumn: "3 / span 2", gridRow: "2" },
  ".cm-panel.cm-search label": { gridRow: "3", display: "inline-flex", alignItems: "center", gap: "4px", margin: "0", color: "var(--ls-fg-2)", whiteSpace: "nowrap" },
  ".cm-textfield": { height: "var(--ls-ctrl-xs)", margin: "0", padding: "0 8px", borderRadius: "var(--ls-radius-sm)", border: "var(--ls-hairline) solid var(--ls-border)", backgroundColor: "var(--ls-control-bg)", color: "var(--ls-fg)", fontSize: "var(--ls-text-sm)" },
  ".cm-button": { height: "var(--ls-ctrl-xs)", margin: "0", padding: "0 10px", borderRadius: "var(--ls-radius-sm)", border: "var(--ls-hairline) solid var(--ls-border)", background: "var(--ls-control-bg)", color: "var(--ls-fg)", fontSize: "var(--ls-text-sm)", whiteSpace: "nowrap" },
  ".cm-searchMatch": { backgroundColor: "var(--ls-waiting-soft)" },
  ".cm-searchMatch-selected": { backgroundColor: "var(--ls-accent-soft)", outline: "1px solid var(--ls-accent)" },
  ".cm-panel.cm-search [name=close]": { position: "absolute", insetBlockStart: "6px", insetInlineEnd: "8px", color: "var(--ls-fg-2)", fontSize: "16px" },
});

const PHRASES: Partial<Record<Locale, Record<string, string>>> = {
  zh: { Find: "查找", Replace: "替换", next: "下一个", previous: "上一个", all: "全选", "match case": "区分大小写", regexp: "正则", "by word": "全字", replace: "替换", "replace all": "全部替换", close: "关闭" },
  ja: { Find: "検索", Replace: "置換", next: "次へ", previous: "前へ", all: "すべて選択", "match case": "大文字と小文字を区別", regexp: "正規表現", "by word": "単語単位", replace: "置換", "replace all": "すべて置換", close: "閉じる" },
};

/** CodeMirror for the file inspector: line numbers, highlighting, find and replace, ⌘S. */
export const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(function CodeEditor(props, ref) {
  const host = useRef<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);
  const language = useRef(new Compartment());
  // The view outlives renders: its handlers read the latest props.
  const latest = useRef(props);
  latest.current = props;

  useImperativeHandle(ref, () => ({
    goToLine(line) {
      const editor = view.current;
      if (!editor) return;
      const at = editor.state.doc.line(Math.min(Math.max(1, line), editor.state.doc.lines)).from;
      editor.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "start" }) });
      editor.focus();
    },
    scrollTop: () => view.current?.scrollDOM.scrollTop ?? 0,
  }), []);

  useEffect(() => {
    const { value, locale, ariaLabel, target } = latest.current;
    const save = () => { latest.current.onSave(); return true; };
    const editor = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          highlightSpecialChars(),
          history(),
          drawSelection(),
          indentOnInput(),
          indentUnit.of("  "),
          bracketMatching(),
          highlightSelectionMatches(),
          search({ top: true }),
          syntaxHighlighting(highlight),
          language.current.of([]),
          EditorState.phrases.of(PHRASES[locale] ?? {}),
          EditorView.contentAttributes.of({ "aria-label": ariaLabel, spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
          theme,
          keymap.of([
            { key: "Mod-s", run: save, preventDefault: true },
            { key: "Meta-s", run: save, preventDefault: true },
            { key: "Ctrl-s", run: save, preventDefault: true },
            {
              key: "Tab",
              // Two spaces at the cursor; a selection is indented line by line.
              run: (current) => {
                if (!current.state.selection.main.empty) return indentMore(current);
                current.dispatch(current.state.replaceSelection("  "), { userEvent: "input.indent" });
                return true;
              },
              shift: indentLess,
            },
            ...searchKeymap,
            ...historyKeymap,
            ...defaultKeymap,
            { key: "Escape", run: (current) => latest.current.onEscape(current.scrollDOM.scrollTop) },
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onChange(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = editor;
    editor.focus();
    if (target) {
      const at = editor.state.doc.line(Math.min(Math.max(1, target.line), editor.state.doc.lines)).from;
      editor.dispatch({ selection: { anchor: at } });
      editor.scrollDOM.scrollTop = target.scrollTop;
    }
    latest.current.onReady?.(editor.scrollDOM.scrollTop);
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, []);

  // A draft replaced from outside (reload, revert) shows up in the editor.
  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== props.value) {
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: props.value } });
    }
  }, [props.value]);

  useEffect(() => {
    const name = props.path.split(/[\\/]/).pop() ?? props.path;
    const description = LanguageDescription.matchFilename(languages, name);
    if (!description) {
      view.current?.dispatch({ effects: language.current.reconfigure([]) });
      return undefined;
    }
    let cancelled = false;
    void description.load().then(
      (support) => { if (!cancelled) view.current?.dispatch({ effects: language.current.reconfigure(support) }); },
      () => undefined,
    );
    return () => { cancelled = true; };
  }, [props.path]);

  return (
    <div
      ref={host}
      className="inspector-code-editor"
      // An Escape the editor used (to close find, or to leave editing) goes no further.
      onKeyDown={(event) => { if (event.key === "Escape" && event.defaultPrevented) event.stopPropagation(); }}
    />
  );
});
