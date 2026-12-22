import {
  parentDirectory,
} from "@linkshell/client-core";
import { LegendList } from "@legendapp/list/react-native";
import type { DirectoryEntry } from "@linkshell/wire";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Alert, Platform, StyleSheet, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { usePageInsets } from "@/components/adaptive-page";
import { AppMenu, OwnedFloatingMenu, type FloatingMenuHandle } from "@/components/app-menu";
import { ScrollableState } from "@/components/scrollable-state";
import { BranchTag } from "@/components/branch-tag";
import { HeaderActions, useHeaderTitleWidth } from "@/components/header-actions";
import { Icon, type IconProps } from "@/components/icon";
import { PadPaneGlide, PadSpringPressable } from "@/components/pad/pad-motion";
import { PressableFeedback } from "@/components/pressable-feedback";
import { positionOf, type RowPosition } from "@/components/session-row";
import { EmptyState, LoadingState, LockedComputer, unreachable, WaitingForComputer } from "@/components/state-views";
import { TextPromptModal } from "@/components/text-prompt-modal";
import { deleteConfirmCopy, isSameOrChildPath, renameTargetPath, rewritePathPrefix } from "@/lib/file-actions";
import { describeActionError, useLocale } from "@/lib/locale";
import { localText } from "@/lib/locale-text";
import { useClient, useConnection } from "@/lib/client";
import { baseName, fileSize, shortPath } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { useFilePreferences } from "@/lib/file-preferences";
import { openFile } from "@/lib/links";
import { branchOf, useGitInfo } from "@/lib/worktree";
import { ContentPane, useContentWidth } from "@/lib/content-width";
import { FileContent } from "./file-screen";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";

interface Listing {
  path: string;
  home: string;
  entries: DirectoryEntry[];
  truncated?: boolean;
}

type Glyph = Pick<IconProps, "sf" | "md">;

const IMAGE = /\.(png|jpe?g|gif|webp|svg|heic|bmp|ico|tiff?)$/i;
const MEDIA = /\.(mp4|mov|mkv|avi|webm|mp3|wav|m4a|flac|ogg)$/i;
const ARCHIVE = /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|dmg|pkg|apk|ipa|jar)$/i;
const CODE =
  /\.(m?[jt]sx?|cjs|json|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|zsh|bash|sql|s?css|html?|xml|ya?ml|toml|vue|svelte|lua|dart|gradle)$/i;
const PROSE = /\.(md|mdx|markdown|txt|log|rst|csv|tsv|pdf)$/i;

/** A rough kind from the name alone; nothing is read to draw a row. */
function fileGlyph(name: string): Glyph {
  if (IMAGE.test(name)) return { sf: "photo", md: "image" };
  if (MEDIA.test(name)) return { sf: "play.rectangle", md: "movie" };
  if (ARCHIVE.test(name)) return { sf: "archivebox", md: "folder_zip" };
  if (CODE.test(name)) return { sf: "chevron.left.forwardslash.chevron.right", md: "code" };
  if (PROSE.test(name)) return { sf: "doc.text", md: "description" };
  return { sf: "doc", md: "draft" };
}

const Row = memo(function Row({
  entry,
  position,
  onPress,
  onRename,
  onDelete,
  selected,
}: {
  entry: DirectoryEntry;
  position: RowPosition;
  selected?: boolean;
  onPress: (entry: DirectoryEntry) => void;
  onRename: (entry: DirectoryEntry) => void;
  onDelete: (entry: DirectoryEntry) => void;
}) {
  const menu = useRef<FloatingMenuHandle>(null);
  const { pick } = useLocale();
  const top = position === "first" || position === "only";
  const bottom = position === "last" || position === "only";
  const glyph: Glyph = entry.file ? fileGlyph(entry.name) : { sf: "folder.fill", md: "folder" };
  return (
    <OwnedFloatingMenu
      handle={menu}
      title={entry.name}
      actions={[
        { id: "rename", title: pick({ zh: "重命名", en: "Rename", ja: "名前を変更" }), image: "square.and.pencil" },
        { id: "delete", title: pick({ zh: "删除", en: "Delete", ja: "削除" }), image: "trash", attributes: { destructive: true } },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "rename") onRename(entry);
        else if (nativeEvent.event === "delete") onDelete(entry);
      }}
    >
      <PressableFeedback
        onPress={() => onPress(entry)}
        onLongPress={() => {
          haptics.selection();
          menu.current?.open();
        }}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityLabel={entry.file ? pick({ zh: `文件 ${entry.name}`, en: `File ${entry.name}`, ja: `ファイル ${entry.name}` }) : pick({ zh: `文件夹 ${entry.name}`, en: `Folder ${entry.name}`, ja: `フォルダ ${entry.name}` })}
        accessibilityActions={[
          { name: "rename", label: pick({ zh: "重命名", en: "Rename", ja: "名前を変更" }) },
          { name: "delete", label: pick({ zh: "删除", en: "Delete", ja: "削除" }) },
        ]}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === "rename") onRename(entry);
          else if (event.nativeEvent.actionName === "delete") onDelete(entry);
        }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingLeft: 14,
          backgroundColor: selected ? colors.accentSoft : colors.card,
          borderTopLeftRadius: top ? radius.card : 0,
          borderTopRightRadius: top ? radius.card : 0,
          borderBottomLeftRadius: bottom ? radius.card : 0,
          borderBottomRightRadius: bottom ? radius.card : 0,
          borderCurve: "continuous",
        }}
      >
        <View style={{ width: 24, alignItems: "center" }}>
          <Icon {...glyph} size={entry.file ? 18 : 20} color={entry.file ? colors.secondaryLabel : colors.accent} />
        </View>
        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            minHeight: 46,
            paddingVertical: 10,
            paddingRight: 14,
            borderBottomWidth: bottom ? 0 : StyleSheet.hairlineWidth,
            borderBottomColor: colors.separator,
          }}
        >
          <Text numberOfLines={1} ellipsizeMode="middle" style={[type.callout, { flex: 1, color: colors.label }]}>
            {entry.name}
          </Text>
          {entry.file ? (
            entry.size !== undefined ? (
              <Text style={[type.footnote, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>{fileSize(entry.size)}</Text>
            ) : null
          ) : (
            <Icon sf="chevron.right" md="chevron_right" size={11} color={colors.tertiaryLabel} weight="semibold" />
          )}
        </View>
      </PressableFeedback>
    </OwnedFloatingMenu>
  );
});

function HeaderTitle({ name, path, maxWidth }: { name: string; path: string; maxWidth: number }) {
  return (
    <View style={{ alignItems: Platform.OS === "ios" ? "center" : "flex-start", maxWidth }}>
      <Text numberOfLines={1} style={[type.headline, { color: colors.label }]}>
        {name}
      </Text>
      {path ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} ellipsizeMode="head" style={[type.caption, { flexShrink: 1, color: colors.secondaryLabel }]}>
            {path}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/**
 * A directory on the computer: its folders, then its files. Folders open
 * here, files in the viewer. Only names and sizes are listed; a file is read
 * when it is opened.
 */
export function FilesScreen() {
  const params = useLocalSearchParams<{ path?: string }>();
  return <FilesContent initialPath={params.path} />;
}

/**
 * Reusable directory browser. Standalone routes push folders and files normally;
 * embedded mode (iPad right-side tab) navigates folders and previews files in place.
 */
export function FilesContent({
  initialPath,
  embedded = false,
  compact = false,
  onPathChange,
}: {
  initialPath?: string;
  embedded?: boolean;
  compact?: boolean;
  onPathChange?: (path: string) => void;
}) {
  const insets = usePageInsets();
  const { pick, t } = useLocale();
  const parentWidth = useContentWidth();
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const width = measuredWidth ?? parentWidth;
  const { fontScale } = useWindowDimensions();
  const wide = width >= (embedded ? Math.max(680, 660 * fontScale) : Math.max(760, 720 * fontScale));
  const [selected, setSelected] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const headerTitleWidth = useHeaderTitleWidth(selected ? 2 : 1);
  const showList = !selected || (wide && !collapsed);
  const listWidth = wide ? Math.min(340, Math.round(width * 0.36)) : width;
  const [dirPath, setDirPath] = useState<string | undefined>(initialPath);
  const navigatedRef = useRef(false);
  useEffect(() => {
    if (!navigatedRef.current && initialPath !== undefined) {
      setDirPath((prev) => (prev === initialPath ? prev : initialPath));
    }
  }, [initialPath]);
  const activePath = embedded ? dirPath : initialPath;
  const { link } = useConnection();
  const online = useClient((state) => state.status === "online");
  const offline = useClient((state) => unreachable(state.status));
  const locked = useClient((state) => state.status === "locked");
  const { hidden, setHidden } = useFilePreferences();
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [renameTarget, setRenameTarget] = useState<DirectoryEntry | null>(null);
  const [mutating, setMutating] = useState(false);
  const focused = useIsFocused();
  const leftFocusRef = useRef(false);

  // Refresh cleanly when navigating back from a child file screen (e.g. after rename/delete).
  useEffect(() => {
    if (embedded) return;
    if (!focused) {
      leftFocusRef.current = true;
      return;
    }
    if (leftFocusRef.current) {
      leftFocusRef.current = false;
      setRound((value) => value + 1);
    }
  }, [embedded, focused]);

  // (Again) whenever the computer comes back, and on "刷新".
  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    setError(null);
    link
      .call("fs.list", { path: activePath || undefined, hidden, files: true })
      .then((result) => !cancelled && setListing(result))
      .catch((reason: unknown) => !cancelled && setError(describeActionError(reason)));
    return () => {
      cancelled = true;
    };
  }, [link, online, activePath, hidden, round]);

  const path = listing?.path ?? activePath ?? "";
  const parentPath = path ? parentDirectory(path) : "";
  const canGoUp = Boolean(path && parentPath && parentPath !== path);
  useEffect(() => {
    if (embedded && path) onPathChange?.(path);
  }, [embedded, onPathChange, path]);
  const branch = branchOf(useGitInfo(path || undefined));
  const entries = listing?.entries ?? [];

  const goToDirectory = (nextPath: string) => {
    navigatedRef.current = true;
    setListing(null);
    if (!wide) setSelected(null);
    setDirPath(nextPath);
  };

  const open = (entry: DirectoryEntry) => {
    haptics.selection();
    if (entry.file) {
      if (wide || embedded) setSelected(entry.path);
      else openFile({ path: entry.path });
    } else if (embedded) {
      goToDirectory(entry.path);
    } else {
      router.push({ pathname: "/files", params: { path: entry.path } });
    }
  };

  const handleRenameSubmit = useCallback(
    async (nextName: string) => {
      if (!renameTarget) return;
      const targetResult = renameTargetPath(renameTarget.path, nextName);
      if (!targetResult.ok) {
        Alert.alert(localText({ zh: "重命名失败", en: "Rename failed", ja: "名前を変更できませんでした" }), targetResult.error);
        return;
      }
      setMutating(true);
      try {
        const result = await link.call("fs.rename", { from: renameTarget.path, to: targetResult.path }, 20_000);
        haptics.success();
        const oldPath = renameTarget.path;
        setRenameTarget(null);
        setSelected((current) => (current ? rewritePathPrefix(current, oldPath, result.path) : current));
        setRound((value) => value + 1);
      } catch (reason: unknown) {
        haptics.error();
        Alert.alert(localText({ zh: "重命名失败", en: "Rename failed", ja: "名前を変更できませんでした" }), describeActionError(reason));
      } finally {
        setMutating(false);
      }
    },
    [link, renameTarget],
  );

  const handleDeleteEntry = useCallback(
    (entry: DirectoryEntry) => {
      const copy = deleteConfirmCopy({ name: entry.name, isFile: Boolean(entry.file) });
      Alert.alert(copy.title, copy.message, [
        { text: localText({ zh: "取消", en: "Cancel", ja: "キャンセル" }), style: "cancel" },
        {
          text: localText({ zh: "删除", en: "Delete", ja: "削除" }),
          style: "destructive",
          onPress: () => {
            void (async () => {
              setMutating(true);
              try {
                await link.call("fs.delete", { path: entry.path, recursive: !entry.file }, 20_000);
                haptics.success();
                setSelected((current) => (isSameOrChildPath(current, entry.path) ? null : current));
                setRound((value) => value + 1);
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
    },
    [link],
  );

  return (
    <>
      {embedded ? null : (
        <>
          <Stack.Screen
            options={{
              title: path ? baseName(path) : pick({ zh: "文件", en: "Files", ja: "ファイル" }),
              headerTitle: () => <HeaderTitle name={path ? baseName(path) : pick({ zh: "文件", en: "Files", ja: "ファイル" })} path={path ? shortPath(path) : ""} maxWidth={headerTitleWidth} />,
            }}
          />
          <HeaderActions
            actions={[
              ...(selected ? [{ kind: "button" as const, key: "files", icon: { sf: "sidebar.left" as const, md: "menu_open" as const }, label: showList ? pick({ zh: "收起文件列表", en: "Hide file list", ja: "ファイル一覧を隠す" }) : pick({ zh: "显示文件列表", en: "Show file list", ja: "ファイル一覧を表示" }), onPress: () => wide ? setCollapsed((value) => !value) : setSelected(null) }] : []),
              {
                kind: "menu",
                key: "more",
                icon: { sf: "ellipsis", md: "more_vert" },
                label: pick({ zh: "更多", en: "More", ja: "その他" }),
                items: [
                  {
                    title: hidden ? pick({ zh: "不显示隐藏文件", en: "Hide Hidden Files", ja: "隠しファイルを隠す" }) : pick({ zh: "显示隐藏文件", en: "Show Hidden Files", ja: "隠しファイルを表示" }),
                    icon: hidden ? { sf: "eye.slash", md: "visibility_off" } : { sf: "eye", md: "visibility" },
                    onPress: () => setHidden(!hidden),
                  },
                  { title: t("common.refresh"), icon: { sf: "arrow.clockwise", md: "refresh" }, onPress: () => setRound((value) => value + 1) },
                ],
              },
            ]}
          />
        </>
      )}
      <View
        onLayout={(event) => {
          const next = Math.round(event.nativeEvent.layout.width);
          if (next > 0) setMeasuredWidth((prev) => (prev === next ? prev : next));
        }}
        style={{ flex: 1, flexDirection: "row", minHeight: 0 }}
      >
      <ContentPane style={{ width: wide ? listWidth : "100%", display: showList ? "flex" : "none", borderRightWidth: wide ? StyleSheet.hairlineWidth : 0, borderRightColor: colors.separator }}>
      {embedded ? (
        <View
          style={{
            minHeight: 46,
            paddingHorizontal: 10,
            paddingVertical: 4,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            backgroundColor: colors.plain,
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: colors.separator,
          }}
        >
          <PadSpringPressable
            disabled={!canGoUp}
            onPress={() => {
              haptics.selection();
              goToDirectory(parentPath);
            }}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "返回上一级目录", en: "Up one folder", ja: "1 つ上のフォルダへ" })}
            accessibilityState={{ disabled: !canGoUp }}
            hitSlop={4}
            style={{
              width: 28,
              height: 28,
              borderRadius: radius.control,
              borderCurve: "continuous",
              alignItems: "center",
              justifyContent: "center",
              opacity: canGoUp ? 1 : 0.35,
            }}
          >
            <Icon sf="chevron.left" md="arrow_back" size={14} color={colors.label} weight="semibold" />
          </PadSpringPressable>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} ellipsizeMode="middle" style={[type.footnote, { color: colors.label, fontWeight: "600" }]}>
              {path ? baseName(path) : pick({ zh: "文件", en: "Files", ja: "ファイル" })}
            </Text>
            {path ? (
              <Text numberOfLines={1} ellipsizeMode="head" style={[type.caption, { color: colors.tertiaryLabel }]}>
                {shortPath(path)}
              </Text>
            ) : null}
          </View>
          <AppMenu
            actions={[
              {
                id: "hidden",
                title: hidden ? pick({ zh: "不显示隐藏文件", en: "Hide Hidden Files", ja: "隠しファイルを隠す" }) : pick({ zh: "显示隐藏文件", en: "Show Hidden Files", ja: "隠しファイルを表示" }),
                ...(Platform.OS === "ios" ? { image: hidden ? "eye.slash" : "eye" } : {}),
                ...(hidden ? { state: "on" as const } : {}),
              },
              {
                id: "refresh",
                title: t("common.refresh"),
                ...(Platform.OS === "ios" ? { image: "arrow.clockwise" } : {}),
              },
            ]}
            shouldOpenOnLongPress={false}
            onOpenMenu={() => haptics.selection()}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event === "hidden") setHidden(!hidden);
              else if (nativeEvent.event === "refresh") setRound((value) => value + 1);
            }}
          >
            <View
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: "目录选项", en: "Folder options", ja: "フォルダのオプション" })}
              hitSlop={4}
              style={{
                width: 28,
                height: 28,
                borderRadius: radius.control,
                borderCurve: "continuous",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon sf="ellipsis" md="more_vert" size={15} color={colors.secondaryLabel} />
            </View>
          </AppMenu>
          {wide && selected ? (
            <PadSpringPressable
              onPress={() => {
                haptics.selection();
                setCollapsed(true);
              }}
              accessibilityRole="button"
              accessibilityLabel={pick({ zh: "收起文件列表", en: "Hide file list", ja: "ファイル一覧を隠す" })}
              hitSlop={4}
              style={{
                width: 28,
                height: 28,
                borderRadius: radius.control,
                borderCurve: "continuous",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: colors.fill,
              }}
            >
              <Icon sf="sidebar.left" md="menu_open" size={14} color={colors.secondaryLabel} />
            </PadSpringPressable>
          ) : null}
        </View>
      ) : null}
      <LegendList<DirectoryEntry>
        data={error ? [] : entries}
        keyExtractor={(entry) => entry.path}
        renderItem={({ item, index }) => (
          <Row
            entry={item}
            position={positionOf(index, entries.length)}
            onPress={open}
            onRename={(entry) => {
              haptics.selection();
              setRenameTarget(entry);
            }}
            onDelete={handleDeleteEntry}
            selected={selected === item.path}
          />
        )}
        estimatedItemSize={46}
        ListHeaderComponent={branch ? (
          // A tag like the terminal's directory: the folder's branch, said once above its files.
          <View style={{ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", height: 26, paddingHorizontal: 10, marginBottom: 12, borderRadius: radius.chip, borderCurve: "continuous", backgroundColor: colors.fill }}>
            <BranchTag branch={branch} max={28} />
          </View>
        ) : null}
        contentInsetAdjustmentBehavior={embedded ? "never" : "automatic"}
        contentContainerStyle={{
          padding: embedded ? 12 : 16,
          paddingBottom: !embedded && Platform.OS === "android" ? 16 + insets.bottom : embedded ? 12 : 16,
        }}
        style={{ flex: 1, backgroundColor: colors.background }}
        ListEmptyComponent={
          error ? (
            <EmptyState
              icon={{ sf: "exclamationmark.triangle", md: "warning" }}
              title={pick({ zh: "打不开这个文件夹", en: "Can't open this folder", ja: "このフォルダを開けません" })}
              message={error}
              action={{ title: t("common.retry"), onPress: () => setRound((value) => value + 1) }}
            />
          ) : !listing ? (
            locked ? <LockedComputer /> : offline ? <WaitingForComputer what={pick({ zh: "这个文件夹里的文件", en: "the files in this folder", ja: "このフォルダ内のファイル" })} /> : <LoadingState label={pick({ zh: "正在读取…", en: "Loading…", ja: "読み込み中…" })} />
          ) : (
            <EmptyState
              icon={{ sf: "folder", md: "folder_open" }}
              title={pick({ zh: "这个文件夹是空的", en: "This folder is empty", ja: "このフォルダは空です" })}
              message={hidden ? undefined : embedded ? pick({ zh: "隐藏文件没有显示，可在目录栏 ··· 中打开。", en: "Hidden files aren't shown. Turn them on from ··· in the folder bar.", ja: "隠しファイルは非表示です。フォルダバーの ··· から表示できます。" }) : pick({ zh: "隐藏文件没有显示，可以在右上角打开。", en: "Hidden files aren't shown. Turn them on at the top right.", ja: "隠しファイルは非表示です。右上から表示できます。" })}
            />
          )
        }
        ListFooterComponent={
          listing?.truncated && !error ? (
            <Text style={[type.footnote, { color: colors.tertiaryLabel, textAlign: "center", paddingTop: 14 }]}>{pick({ zh: "只显示前 1000 项", en: "Showing the first 1,000 items", ja: "先頭 1000 件のみ表示" })}</Text>
          ) : null
        }
      />
      </ContentPane>
      <View style={{ flex: 1, minWidth: 0, display: wide || selected ? "flex" : "none", backgroundColor: colors.plain }}>
        {selected ? (
          embedded ? (
            <PadPaneGlide triggerKey={showList ? 1 : 0} active={Boolean(selected)} offsetX={showList ? 12 : -12}>
              <FileContent
                key={selected}
                path={selected}
                embedded
                compact={compact}
                hideBack={wide && showList}
                backIcon={!wide ? { sf: "chevron.left", md: "arrow_back" } : undefined}
                backLabel={wide ? (showList ? pick({ zh: "收起文件列表", en: "Hide file list", ja: "ファイル一覧を隠す" }) : pick({ zh: "显示文件列表", en: "Show file list", ja: "ファイル一覧を表示" })) : pick({ zh: "返回文件列表", en: "Back to files", ja: "ファイル一覧に戻る" })}
                onBack={() => (wide ? setCollapsed((value) => !value) : setSelected(null))}
                onRenamed={(fromPath, toPath) => {
                  setSelected((current) => (current ? rewritePathPrefix(current, fromPath, toPath) : current));
                  setRound((value) => value + 1);
                }}
                onDeleted={(deletedPath) => {
                  setSelected((current) => (isSameOrChildPath(current, deletedPath) ? null : current));
                  setRound((value) => value + 1);
                }}
              />
            </PadPaneGlide>
          ) : (
            <FileContent
              key={selected}
              path={selected}
              embedded
              compact={compact}
              backLabel={wide ? (showList ? pick({ zh: "收起文件列表", en: "Hide file list", ja: "ファイル一覧を隠す" }) : pick({ zh: "显示文件列表", en: "Show file list", ja: "ファイル一覧を表示" })) : pick({ zh: "返回文件列表", en: "Back to files", ja: "ファイル一覧に戻る" })}
              onBack={() => (wide ? setCollapsed((value) => !value) : setSelected(null))}
              onRenamed={(fromPath, toPath) => {
                setSelected((current) => (current ? rewritePathPrefix(current, fromPath, toPath) : current));
                setRound((value) => value + 1);
              }}
              onDeleted={(deletedPath) => {
                setSelected((current) => (isSameOrChildPath(current, deletedPath) ? null : current));
                setRound((value) => value + 1);
              }}
            />
          )
        ) : (
          <ScrollableState><EmptyState icon={{ sf: "doc.text.magnifyingglass", md: "find_in_page" }} title={pick({ zh: "选择文件以预览", en: "Select a file to preview", ja: "ファイルを選んでプレビュー" })} message={pick({ zh: "在左侧浏览目录，在这里查看代码、文档和图片。", en: "Browse folders on the left; view code, documents and images here.", ja: "左側でフォルダを開き、ここでコード・文書・画像を表示します。" })} /></ScrollableState>
        )}
      </View>
      </View>
      <TextPromptModal
        visible={renameTarget !== null}
        title={renameTarget?.file ? pick({ zh: "重命名文件", en: "Rename File", ja: "ファイル名を変更" }) : pick({ zh: "重命名文件夹", en: "Rename Folder", ja: "フォルダ名を変更" })}
        initialValue={renameTarget?.name ?? ""}
        placeholder={renameTarget?.file ? pick({ zh: "输入新文件名", en: "New file name", ja: "新しいファイル名" }) : pick({ zh: "输入新文件夹名", en: "New folder name", ja: "新しいフォルダ名" })}
        confirmLabel={pick({ zh: "重命名", en: "Rename", ja: "名前を変更" })}
        busy={mutating}
        validate={(value) => {
          if (!renameTarget) return null;
          const check = renameTargetPath(renameTarget.path, value);
          return check.ok ? null : check.error;
        }}
        onCancel={() => {
          if (!mutating) setRenameTarget(null);
        }}
        onConfirm={handleRenameSubmit}
      />
    </>
  );
}
