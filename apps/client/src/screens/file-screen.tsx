import { WebView } from "react-native-webview";
import {
  appendFileChunk,
  countTextLines,
  FileChangedWhileReadingError,
  isHtmlPath,
  isMermaidPath,
  parentDirectory,
  staticHtmlPreview,
  type FileReadResult,
} from "@linkshell/client-core";
import { fromBase64 } from "@linkshell/wire";
import * as Clipboard from "expo-clipboard";
import { Image } from "expo-image";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Platform, Pressable, ScrollView, StyleSheet, useColorScheme, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { usePageInsets } from "@/components/adaptive-page";
import { AppMenu } from "@/components/app-menu";
import { AcpFileEditor } from "@/components/acp-file-editor";
import { useFileSave } from "@/components/file-save-actions";
import { Icon, type IconProps } from "@/components/icon";
import { TextPromptModal } from "@/components/text-prompt-modal";
import { ContentWidth, useContentWidth } from "@/lib/content-width";
import { HeaderActions, useHeaderTitleWidth, type HeaderMenuItem } from "@/components/header-actions";
import { ScrollableState } from "@/components/scrollable-state";
import { Markdown } from "@/components/markdown";
import { MermaidBlock } from "@/components/mermaid-block";
import { EmptyState, LoadingState } from "@/components/state-views";
import { errorCode } from "@/lib/action-error";
import { deleteConfirmCopy, renameTargetPath } from "@/lib/file-actions";
import { describeActionError, useLocale } from "@/lib/locale";
import { localText } from "@/lib/locale-text";
import { useConnection, useClient } from "@/lib/client";
import { baseName, fileSize, relativeTime, shortPath } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { copyImageUriToClipboard } from "@/lib/image-clipboard";
import { LinkBase } from "@/lib/links";
import { colors, palette } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";

type Loaded = FileReadResult;

type FileChunkMergeResult =
  | { status: "appended"; file: FileReadResult }
  | { status: "changed" };

/**
 * Merges a subsequent paginated `fs.read` chunk using `@linkshell/client-core`'s revision guard (F1).
 * Never stitches two different file versions together when the file changed on disk mid-read.
 */
export function mergeFilePreviewChunk(
  current: FileReadResult,
  chunk: FileReadResult,
  expectedOffset: number,
): FileChunkMergeResult {
  try {
    return { status: "appended", file: appendFileChunk(current, chunk, expectedOffset) };
  } catch (reason) {
    if (reason instanceof FileChangedWhileReadingError) {
      return { status: "changed" };
    }
    throw reason;
  }
}

const MARKDOWN = /\.(md|mdx|markdown)$/i;
const SVG_FILE = /\.svg$/i;
const LINE_HEIGHT = 19;

/** Text comes a part at a time, and no more of it than this is ever on screen (or in memory). */
const PART = 262_144;
const MAX_TEXT = 2 * 1024 * 1024;

/** Whether the viewer has taken all it will of a file that goes on. */
function atLimit(file: Loaded): boolean {
  // A part can end a few bytes early, on a whole character.
  return file.truncated && MAX_TEXT - (file.nextOffset ?? MAX_TEXT) < 1024;
}

/** The end of a file that goes on: load the next part, or say why there is no more. */
function MoreRow({
  file,
  state,
  onPress,
  onReload,
}: {
  file: Loaded;
  state: "idle" | "loading" | "failed" | "changed";
  onPress: () => void;
  onReload: () => void;
}) {
  const width = useContentWidth();
  const { pick } = useLocale();
  if (!file.truncated && state !== "changed") return null;
  const note = { color: colors.secondaryLabel, textAlign: "center" } as const;
  if (state === "changed") {
    return (
      <Pressable
        onPress={onReload}
        accessibilityRole="button"
        accessibilityLabel={pick({ zh: "重新加载文件", en: "Reload file", ja: "ファイルを再読み込み" })}
        style={{ width, alignItems: "center", gap: 3, paddingHorizontal: 16, paddingVertical: 14 }}
      >
        <Text style={[type.subhead, { color: colors.waiting, fontWeight: "600" }]}>
          {pick({ zh: "文件已更新，点按重新加载", en: "File changed. Tap to reload", ja: "ファイルが更新されました。タップで再読み込み" })}
        </Text>
        <Text style={[type.caption, note]}>
          {pick({ zh: "读取期间文件内容发生了变化，已停止拼接旧版本", en: "The file changed while loading, so the old version is no longer appended", ja: "読み込み中に内容が変わったため、古い版の続きは読み込みません" })}
        </Text>
      </Pressable>
    );
  }
  if (atLimit(file)) {
    return (
      // Stay within the current pane beside lines that run past it.
      <View style={{ width, paddingHorizontal: 16, paddingVertical: 14 }}>
        <Text style={[type.footnote, note]}>{pick({ zh: `文件较大，只显示前 2 MB（共 ${fileSize(file.size)}）`, en: `Large file: showing the first 2 MB of ${fileSize(file.size)}`, ja: `大きなファイルのため先頭 2 MB のみ表示（全 ${fileSize(file.size)}）` })}</Text>
      </View>
    );
  }
  return (
    <Pressable
      disabled={state === "loading"}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={pick({ zh: "继续加载", en: "Load more", ja: "続きを読み込む" })}
      style={{ width, alignItems: "center", gap: 3, paddingHorizontal: 16, paddingVertical: 14 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, minHeight: 20 }}>
        {state === "loading" ? <ActivityIndicator size="small" color={colors.secondaryLabel} /> : null}
        <Text style={[type.subhead, { color: state === "failed" ? colors.danger : colors.accent, fontWeight: "600" }]}>
          {state === "loading" ? pick({ zh: "正在加载…", en: "Loading…", ja: "読み込み中…" }) : state === "failed" ? pick({ zh: "加载失败，点按重试", en: "Couldn't load. Tap to retry", ja: "読み込めませんでした。タップで再試行" }) : pick({ zh: "继续加载", en: "Load more", ja: "続きを読み込む" })}
        </Text>
      </View>
      <Text style={[type.caption, note, { fontVariant: ["tabular-nums"] }]}>
        {pick({ zh: `已显示 ${fileSize(file.nextOffset ?? 0)}，共 ${fileSize(file.size)}`, en: `Showing ${fileSize(file.nextOffset ?? 0)} of ${fileSize(file.size)}`, ja: `${fileSize(file.size)} 中 ${fileSize(file.nextOffset ?? 0)} を表示` })}
      </Text>
    </Pressable>
  );
}

/** Code and logs: line numbers, no wrapping, the linked line (or range) highlighted and scrolled to. */
function CodeView({
  text,
  line,
  endLine,
  wrap,
  footer,
}: {
  text: string;
  line?: number;
  endLine?: number;
  wrap: boolean;
  footer?: React.ReactElement;
}) {
  const insets = usePageInsets();
  const width = useContentWidth();
  const lines = useMemo(() => text.replace(/\n$/, "").split("\n"), [text]);
  const gutter = String(lines.length).length * 8 + 18;
  const list = useRef<FlatList<string>>(null);
  const longest = useMemo(
    () => lines.reduce((max, l) => Math.max(max, Math.min(l.length, 1000)), 0),
    [lines],
  );
  // Menlo advances ~0.6em: 13pt code is ~7.9pt a character.
  const minRowWidth = Math.max(width ?? 0, gutter + longest * 7.9 + 16);

  // Once per target line: a part loaded later mustn't pull the reader back, while a new line jump scrolls again.
  const shownForLine = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!line || line > lines.length || shownForLine.current === line) return;
    const timer = setTimeout(() => {
      shownForLine.current = line;
      list.current?.scrollToIndex({ index: Math.max(line - 6, 0), animated: false });
    }, 60);
    return () => clearTimeout(timer);
  }, [line, lines.length]);

  const body = (
      <FlatList
        ref={list}
        data={lines}
        keyExtractor={(_, index) => String(index)}
        getItemLayout={wrap ? undefined : (_, index) => ({ length: LINE_HEIGHT, offset: LINE_HEIGHT * index, index })}
        onScrollToIndexFailed={({ index }) => setTimeout(() => list.current?.scrollToIndex({ index, animated: false }), 120)}
        initialNumToRender={80}
        windowSize={15}
        contentContainerStyle={{ paddingVertical: 10, paddingBottom: insets.bottom + 24 }}
        style={{ minWidth: width, ...(wrap ? { flex: 1 } : {}) }}
        ListFooterComponent={footer}
        renderItem={({ item, index }) => {
          const lineNum = index + 1;
          const current =
            line !== undefined && lineNum >= line && lineNum <= (endLine ?? line);
          return (
            <View
              style={{
                flexDirection: "row",
                minHeight: LINE_HEIGHT,
                ...(wrap ? {} : { minWidth: minRowWidth }),
                backgroundColor: current ? colors.accentSoft : undefined,
              }}
            >
              <Text
                style={{
                  width: gutter,
                  paddingRight: 10,
                  textAlign: "right",
                  fontFamily: mono,
                  fontSize: 12,
                  lineHeight: LINE_HEIGHT,
                  color: current ? colors.accent : colors.tertiaryLabel,
                }}
              >
                {index + 1}
              </Text>
              <Text
                selectable
                style={{
                  fontFamily: mono,
                  fontSize: 13,
                  lineHeight: LINE_HEIGHT,
                  color: colors.codeText,
                  paddingRight: 16,
                  ...(wrap ? { flex: 1 } : {}),
                }}
              >
                {item || " "}
              </Text>
            </View>
          );
        }}
      />
  );
  if (wrap) return body;
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} bounces={false}>
      {body}
    </ScrollView>
  );
}

/** Prose-like files wrap; code keeps its lines. */
const WRAPS = /\.(log|txt|out|err|csv|tsv|rst|adoc|org)$|^[^.]+$/i;

/** A file on the computer, opened from a link in a message or from the project's files. */
export function FileScreen() {
  const { path, line, endLine } = useLocalSearchParams<{ path: string; line?: string; endLine?: string }>();
  return <FileContent key={path} path={path} line={line} endLine={endLine} />;
}

/** A pane keeps the same reader mounted while the directory column is hidden. */
export function FileContent({
  path,
  line,
  endLine,
  embedded = false,
  compact = false,
  onBack,
  hideBack = false,
  backIcon,
  backLabel,
  onRenamed,
  onDeleted,
}: {
  path: string;
  line?: string;
  endLine?: string;
  embedded?: boolean;
  compact?: boolean;
  onBack?: () => void;
  hideBack?: boolean;
  backIcon?: Pick<IconProps, "sf" | "md">;
  backLabel?: string;
  onRenamed?: (fromPath: string, toPath: string) => void;
  onDeleted?: (deletedPath: string) => void;
}) {
  const [paneWidth, setPaneWidth] = useState<number | null>(null);
  const scheme = useColorScheme();
  const headerTitleWidth = useHeaderTitleWidth(1);
  const { link } = useConnection();
  const { pick, t } = useLocale();
  const insets = usePageInsets();
  const [currentPath, setCurrentPath] = useState(path);
  const [file, setFile] = useState<Loaded | null>(null);
  const fileRef = useRef<Loaded | null>(null);
  fileRef.current = file;
  const [error, setError] = useState<{ message: string; tooLarge: boolean } | null>(null);
  const [more, setMore] = useState<"idle" | "loading" | "failed" | "changed">("idle");
  const parsedStart = line ? Number(line) : undefined;
  const parsedEnd = endLine ? Number(endLine) : undefined;
  const target = parsedStart && Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : undefined;
  const targetEnd =
    target !== undefined
      ? parsedEnd && Number.isFinite(parsedEnd) && parsedEnd >= target
        ? parsedEnd
        : target
      : undefined;
  const [previewOverride, setPreviewOverride] = useState<{ path: string; mode: "preview" | "source" }>();
  useEffect(() => {
    setPreviewOverride(undefined);
  }, [currentPath, line, endLine]);
  const showHtmlPreview =
    isHtmlPath(currentPath) &&
    (previewOverride?.path === currentPath ? previewOverride.mode === "preview" : !target);
  const html = useMemo(
    () =>
      showHtmlPreview && file?.path === currentPath && file.kind === "text"
        ? { html: staticHtmlPreview(file.text ?? "", scheme === "dark" ? "dark" : "light") }
        : undefined,
    [file, currentPath, showHtmlPreview, scheme],
  );
  const [wrap, setWrap] = useState(() => WRAPS.test(baseName(path)));
  const [editing, setEditing] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [mutating, setMutating] = useState(false);
  const open = useRef(true);
  const generation = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const online = useClient((state) => state.status === "online");

  useEffect(() => {
    setCurrentPath(path);
  }, [path]);

  useEffect(() => {
    const request = ++generation.current;
    open.current = true;
    const prev = fileRef.current;
    const samePath = prev?.path === currentPath;
    if (!samePath) {
      // (The screen can be pointed at another file without being left.)
      setFile(null);
    }
    setError(null);
    setMore("idle");
    const knownRevision =
      samePath && prev && prev.modifiedAt > 0
        ? { size: prev.size, modifiedAt: prev.modifiedAt }
        : undefined;
    link
      .call(
        "fs.read",
        {
          path: currentPath,
          maxBytes: PART,
          ...(knownRevision ? { knownRevision } : {}),
        },
        20_000,
      )
      .then((result) => {
        if (!open.current || request !== generation.current) return;
        if (result.unchanged && prev) return;
        setFile(result);
      })
      .catch(async (reason: unknown) => {
        if (!open.current || request !== generation.current) return;
        // An agent links to a folder of results as readily as to a file: show the folder.
        if (errorCode(reason) === "invalid_params" && (await link.call("fs.list", { path: currentPath, files: true }, 20_000).then(() => true, () => false))) {
          if (open.current && request === generation.current) router.replace({ pathname: "/files", params: { path: currentPath } });
          return;
        }
        if (!open.current || request !== generation.current) return;
        // Too big for a phone: the computer says so, with the size.
        const tooLarge = errorCode(reason) === "too_large";
        setError({ message: describeActionError(reason), tooLarge });
      });
    return () => {
      open.current = false;
    };
  }, [link, currentPath, attempt]);
  // A file that failed to open while the computer was out of reach opens by itself once it is back.
  const failedToOpen = !!error && !error.tooLarge;
  useEffect(() => {
    if (online && failedToOpen) setAttempt((value) => value + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the link coming back retries; a failure while online waits for the button.
  }, [online]);

  const reload = useCallback(() => {
    haptics.selection();
    setAttempt((value) => value + 1);
  }, []);

  const loadMore = useCallback(() => {
    if (!file || file.kind !== "text" || !file.truncated || file.nextOffset === undefined || atLimit(file) || more === "loading" || more === "changed") return;
    const offset = file.nextOffset;
    setMore("loading");
    const request = generation.current;
    link.call("fs.read", { path: currentPath, offset, maxBytes: Math.min(PART, MAX_TEXT - offset) }, 20_000).then(
      (part) => {
        if (!open.current || request !== generation.current) return;
        const current = fileRef.current;
        if (!current || current.nextOffset !== offset) {
          setMore("idle");
          return;
        }
        const merged = mergeFilePreviewChunk(current, part, offset);
        if (merged.status === "changed") {
          setMore("changed");
          Alert.alert(
            localText({ zh: "文件内容已更新", en: "File changed", ja: "ファイルが更新されました" }),
            localText({ zh: "读取期间该文件在电脑上发生了变化，已停止拼接旧内容。是否从头重新加载？", en: "The file changed on the computer while loading, so the old content is no longer appended. Reload from the start?", ja: "読み込み中にコンピュータ上でファイルが変わったため、古い内容の続きは読み込みません。最初から読み込み直しますか？" }),
            [
              { text: localText({ zh: "稍后", en: "Later", ja: "後で" }), style: "cancel" },
              { text: localText({ zh: "重新加载", en: "Reload", ja: "再読み込み" }), onPress: reload },
            ],
          );
          return;
        }
        setFile(merged.file);
        setMore("idle");
      },
      () => open.current && request === generation.current && setMore("failed"),
    );
  }, [file, link, more, currentPath, reload]);

  // A link to a line further down than the first part reaches: keep loading up to it.
  const neededLine = targetEnd ?? target;
  const lineCount = useMemo(
    () => (neededLine && file?.text ? countTextLines(file.text) : 0),
    [neededLine, file?.text],
  );
  useEffect(() => {
    if (neededLine && more === "idle" && lineCount > 0 && lineCount <= neededLine) loadMore();
  }, [neededLine, more, lineCount, loadMore]);

  const name = baseName(currentPath);
  const isMarkdownFile = MARKDOWN.test(currentPath);
  const isMermaidFile = isMermaidPath(currentPath);
  const isSvgFile = SVG_FILE.test(currentPath);
  const svgSourceText = useMemo(() => {
    if (!file || file.kind !== "image" || !file.data) return undefined;
    if (file.mimeType !== "image/svg+xml" && !isSvgFile) return undefined;
    try {
      return new TextDecoder("utf-8", { fatal: false }).decode(fromBase64(file.data));
    } catch {
      return undefined;
    }
  }, [file, isSvgFile]);
  const sourceText = file?.text ?? svgSourceText;
  const showSvgImage =
    file?.kind === "image" &&
    (svgSourceText === undefined ||
      (previewOverride?.path === currentPath ? previewOverride.mode === "preview" : !target));
  const markdown =
    isMarkdownFile &&
    (previewOverride?.path === currentPath ? previewOverride.mode === "preview" : !target);
  const mermaidPreview =
    isMermaidFile &&
    (previewOverride?.path === currentPath ? previewOverride.mode === "preview" : !target);
  const directory = parentDirectory(currentPath);
  const footer = file ? <MoreRow file={file} state={more} onPress={loadMore} onReload={reload} /> : undefined;

  const submitRename = useCallback(
    async (nextName: string) => {
      const targetResult = renameTargetPath(currentPath, nextName);
      if (!targetResult.ok) {
        Alert.alert(localText({ zh: "重命名失败", en: "Rename failed", ja: "名前を変更できませんでした" }), targetResult.error);
        return;
      }
      setMutating(true);
      try {
        const result = await link.call("fs.rename", { from: currentPath, to: targetResult.path }, 20_000);
        haptics.success();
        setRenameOpen(false);
        const oldPath = currentPath;
        setCurrentPath(result.path);
        if (onRenamed) {
          onRenamed(oldPath, result.path);
        } else {
          router.setParams({ path: result.path });
        }
      } catch (reason: unknown) {
        haptics.error();
        Alert.alert(localText({ zh: "重命名失败", en: "Rename failed", ja: "名前を変更できませんでした" }), describeActionError(reason));
      } finally {
        setMutating(false);
      }
    },
    [currentPath, link, onRenamed],
  );

  const confirmDelete = useCallback(() => {
    const copy = deleteConfirmCopy({ name, isFile: true });
    Alert.alert(copy.title, copy.message, [
      { text: localText({ zh: "取消", en: "Cancel", ja: "キャンセル" }), style: "cancel" },
      {
        text: localText({ zh: "删除", en: "Delete", ja: "削除" }),
        style: "destructive",
        onPress: () => {
          void (async () => {
            setMutating(true);
            try {
              await link.call("fs.delete", { path: currentPath }, 20_000);
              haptics.success();
              if (onDeleted) onDeleted(currentPath);
              else router.back();
            } catch (reason: unknown) {
              haptics.error();
              Alert.alert(localText({ zh: "删除失败", en: "Delete failed", ja: "削除に失敗しました" }), describeActionError(reason));
            } finally {
              setMutating(false);
            }
          })();
        },
      },
    ]);
  }, [currentPath, link, name, onDeleted]);

  const saving = useFileSave(currentPath);
  const savable = !editing && (!!file || !!error?.tooLarge);
  const items: HeaderMenuItem[] = [
    ...(file?.kind === "text" && isHtmlPath(currentPath)
      ? [
          {
            title: html ? pick({ zh: "查看源代码", en: "View Source", ja: "ソースを表示" }) : pick({ zh: "静态预览", en: "Static Preview", ja: "静的プレビュー" }),
            icon: { sf: "doc.text" as const, md: "description" as const },
            onPress: () =>
              setPreviewOverride({ path: currentPath, mode: html ? "source" : "preview" }),
          },
        ]
      : []),
    ...(file?.kind === "text" && isMarkdownFile
      ? [
          {
            title: markdown ? pick({ zh: "查看源代码", en: "View Source", ja: "ソースを表示" }) : pick({ zh: "渲染预览", en: "Rendered Preview", ja: "レンダリング表示" }),
            icon: { sf: "doc.text" as const, md: "description" as const },
            onPress: () =>
              setPreviewOverride({ path: currentPath, mode: markdown ? "source" : "preview" }),
          },
        ]
      : []),
    ...(file?.kind === "text" && isMermaidFile
      ? [
          {
            title: mermaidPreview ? pick({ zh: "查看源代码", en: "View Source", ja: "ソースを表示" }) : pick({ zh: "图表预览", en: "Diagram Preview", ja: "図のプレビュー" }),
            icon: { sf: "doc.text" as const, md: "description" as const },
            onPress: () =>
              setPreviewOverride({ path: currentPath, mode: mermaidPreview ? "source" : "preview" }),
          },
        ]
      : []),
    ...(svgSourceText !== undefined
      ? [
          {
            title: showSvgImage ? pick({ zh: "查看源代码", en: "View Source", ja: "ソースを表示" }) : pick({ zh: "图片预览", en: "Image Preview", ja: "画像プレビュー" }),
            icon: { sf: "doc.text" as const, md: "description" as const },
            onPress: () =>
              setPreviewOverride({ path: currentPath, mode: showSvgImage ? "source" : "preview" }),
          },
        ]
      : []),
    ...(file?.kind === "text" && !file.truncated ? [{ title: pick({ zh: "AI 编辑建议", en: "AI Edit Suggestions", ja: "AI 編集提案" }), icon: { sf: "pencil" as const, md: "edit" as const }, onPress: () => setEditing(true) }] : []),
    ...(file?.kind === "image" && file.data && showSvgImage && svgSourceText === undefined
      ? [
          {
            title: pick({ zh: "复制图片", en: "Copy Image", ja: "画像をコピー" }),
            icon: { sf: "doc.on.doc", md: "content_copy" } as const,
            onPress: () => {
              const uri = `data:${file.mimeType ?? "image/png"};base64,${file.data}`;
              void copyImageUriToClipboard(uri, file.mimeType).then(
                () => haptics.success(),
                (reason: unknown) => {
                  haptics.error();
                  Alert.alert(pick({ zh: "无法复制图片", en: "Couldn't copy image", ja: "画像をコピーできませんでした" }), reason instanceof Error && reason.message ? reason.message : pick({ zh: "请重试", en: "Please try again", ja: "もう一度お試しください" }));
                },
              );
            },
          },
        ]
      : []),
    ...(sourceText !== undefined
      ? [
          {
            title: pick({ zh: "复制内容", en: "Copy Contents", ja: "内容をコピー" }),
            icon: { sf: "doc.on.doc", md: "content_copy" } as const,
            onPress: () => {
              void Clipboard.setStringAsync(sourceText);
              haptics.success();
            },
          },
        ]
      : []),
    ...(!markdown && !mermaidPreview && !showSvgImage && sourceText !== undefined
      ? [{ title: wrap ? pick({ zh: "不换行", en: "No Wrap", ja: "折り返さない" }) : pick({ zh: "自动换行", en: "Wrap Lines", ja: "折り返す" }), icon: { sf: "text.word.spacing", md: "wrap_text" } as const, onPress: () => setWrap((value) => !value) }]
      : []),
    {
      title: pick({ zh: "复制路径", en: "Copy Path", ja: "パスをコピー" }),
      icon: { sf: "link", md: "link" },
      onPress: () => {
        void Clipboard.setStringAsync(currentPath);
        haptics.success();
      },
    },
    ...(savable ? saving.items.map((item) => ({ ...item, section: "save" })) : []),
    {
      title: pick({ zh: "重命名", en: "Rename", ja: "名前を変更" }),
      icon: { sf: "square.and.pencil", md: "drive_file_rename_outline" },
      section: "manage",
      onPress: () => {
        haptics.selection();
        setRenameOpen(true);
      },
    },
    {
      title: pick({ zh: "删除", en: "Delete", ja: "削除" }),
      icon: { sf: "trash", md: "delete" },
      destructive: true,
      section: "manage",
      onPress: confirmDelete,
    },
  ];

  return (
    <View
      onLayout={(event) => {
        const next = Math.round(event.nativeEvent.layout.width);
        if (next > 0) setPaneWidth((prev) => (prev === next ? prev : next));
      }}
      style={{ flex: 1, minWidth: 0, backgroundColor: markdown || mermaidPreview || html ? colors.plain : colors.code }}
    >
      <ContentWidth value={paneWidth}>
      {embedded ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: compact ? 10 : 12,
            minHeight: compact ? 46 : 58,
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: colors.separator,
          }}
        >
          {hideBack ? null : (
            <Pressable
              onPress={onBack}
              hitSlop={compact ? 7 : 0}
              accessibilityRole="button"
              accessibilityLabel={backLabel ?? pick({ zh: "返回文件列表", en: "Back to files", ja: "ファイル一覧に戻る" })}
              style={({ pressed }) => ({
                width: compact ? 30 : 44,
                height: compact ? 30 : 44,
                borderRadius: radius.control,
                borderCurve: "continuous",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: compact
                  ? pressed
                    ? colors.fillStrong
                    : backIcon
                      ? "transparent"
                      : colors.accentSoft
                  : pressed
                    ? colors.fill
                    : "transparent",
              })}
            >
              <Icon {...(backIcon ?? { sf: "sidebar.left", md: "menu_open" })} size={compact ? 16 : 20} color={colors.accent} />
            </Pressable>
          )}
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text numberOfLines={1} style={[type.headline, { color: colors.label }]}>{name}</Text>
            <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel }]}>{file ? `${fileSize(file.size)} · ${relativeTime(file.modifiedAt)}` : shortPath(directory)}</Text>
          </View>
          <AppMenu
            actions={items.map((item, index) => ({
              id: String(index),
              title: item.title,
              image: item.icon.sf,
              ...(item.destructive ? { attributes: { destructive: true } } : {}),
            }))}
            onPressAction={({ nativeEvent }) => items[Number(nativeEvent.event)]?.onPress?.()}
          >
            <View accessibilityRole="button" accessibilityLabel={pick({ zh: "文件操作", en: "File actions", ja: "ファイル操作" })} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}><Icon sf="ellipsis" md="more_vert" size={20} color={colors.accent} /></View>
          </AppMenu>
        </View>
      ) : <>

      <Stack.Screen
        options={{
          title: name,
          headerTitle: () => (
            <View style={{ alignItems: Platform.OS === "ios" ? "center" : "flex-start", maxWidth: Math.min(240, headerTitleWidth) }}>
              <Text numberOfLines={1} style={[type.headline, { color: colors.label }]}>
                {name}
              </Text>
              <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel }]}>
                {file ? `${fileSize(file.size)} · ${relativeTime(file.modifiedAt)}` : shortPath(directory)}
              </Text>
            </View>
          ),
          headerShadowVisible: false,
          headerTransparent: false,
          headerStyle: { backgroundColor: (markdown || mermaidPreview || html ? colors.plain : colors.code) as string },
        }}
      />
      <HeaderActions
        actions={[
          {
            kind: "menu",
            key: "more",
            icon: { sf: "ellipsis", md: "more_vert" },
            label: pick({ zh: "更多", en: "More", ja: "その他" }),
            items,
          },
        ]}
      />
      </>}
      {savable ? saving.strip : null}
      {editing ? <AcpFileEditor path={currentPath} onClose={() => { setEditing(false); setAttempt((value) => value + 1); }} /> : error ? (
        <ScrollableState>
          {error.tooLarge ? (
            <EmptyState icon={{ sf: "doc.badge.ellipsis", md: "draft" }} title={error.message} message={pick({ zh: "可以保存到手机后用别的 App 打开。", en: "Save it to the phone and open it in another app.", ja: "端末に保存して別のアプリで開けます。" })} action={saving.busy ? undefined : { title: pick({ zh: "保存到文件", en: "Save to Files", ja: "ファイルに保存" }), onPress: saving.save }} />
          ) : (
            <EmptyState icon={{ sf: "doc.questionmark", md: "draft" }} title={pick({ zh: "打不开这个文件", en: "Can't open this file", ja: "このファイルを開けません" })} message={error.message} action={{ title: t("common.retry"), onPress: () => setAttempt((value) => value + 1) }} />
          )}
        </ScrollableState>
      ) : !file ? (
        <ScrollableState><LoadingState label={pick({ zh: "正在读取…", en: "Loading…", ja: "読み込み中…" })} /></ScrollableState>
      ) : file.kind === "image" && showSvgImage ? (
        <Image source={{ uri: `data:${file.mimeType};base64,${file.data}` }} style={{ flex: 1, margin: 16 }} contentFit="contain" />
      ) : file.kind === "binary" ? (
        <ScrollableState>
          <EmptyState icon={{ sf: "doc", md: "description" }} title={pick({ zh: "这个文件没法预览", en: "Can't preview this file", ja: "このファイルはプレビューできません" })} message={`${fileSize(file.size)} · ${pick({ zh: "可以保存到手机后用别的 App 打开。", en: "Save it to the phone and open it in another app.", ja: "端末に保存して別のアプリで開けます。" })}`} action={saving.busy ? undefined : { title: pick({ zh: "保存到文件", en: "Save to Files", ja: "ファイルに保存" }), onPress: saving.save }} />
        </ScrollableState>
      ) : html ? (
        <><WebView source={html} originWhitelist={["*"]} javaScriptEnabled={false} domStorageEnabled={false} allowFileAccess={false} allowUniversalAccessFromFileURLs={false} style={{ flex: 1, backgroundColor: "transparent" }} containerStyle={{ flex: 1, backgroundColor: colors.plain }} onShouldStartLoadWithRequest={request => request.url === "about:blank" || request.url.startsWith("data:text/html")} />{footer}</>
      ) : mermaidPreview ? (
        <ScrollView contentContainerStyle={{ paddingVertical: 18, paddingBottom: insets.bottom + 32 }}>
          <View style={{ paddingHorizontal: 18 }}>
            <MermaidBlock
              code={file.text ?? ""}
              colors={scheme === "dark" ? palette.dark : palette.light}
              dark={scheme === "dark"}
            />
          </View>
          {footer}
        </ScrollView>
      ) : markdown ? (
        <LinkBase value={directory}>
          <ScrollView contentContainerStyle={{ paddingVertical: 18, paddingBottom: insets.bottom + 32 }}>
            <View style={{ paddingHorizontal: 18 }}>
              <Markdown text={file.text ?? ""} />
            </View>
            {footer}
          </ScrollView>
        </LinkBase>
      ) : (
        <CodeView key={currentPath} text={sourceText ?? ""} line={target} endLine={targetEnd} wrap={wrap} footer={footer} />
      )}
      </ContentWidth>
      <TextPromptModal
        visible={renameOpen}
        title={pick({ zh: "重命名文件", en: "Rename File", ja: "ファイル名を変更" })}
        initialValue={name}
        placeholder={pick({ zh: "输入新文件名", en: "New file name", ja: "新しいファイル名" })}
        confirmLabel={pick({ zh: "重命名", en: "Rename", ja: "名前を変更" })}
        busy={mutating}
        validate={(value) => {
          const check = renameTargetPath(currentPath, value);
          return check.ok ? null : check.error;
        }}
        onCancel={() => {
          if (!mutating) setRenameOpen(false);
        }}
        onConfirm={submitRename}
      />
    </View>
  );
}
