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
import { PressableFeedback, PressedWash } from "@/components/pressable-feedback";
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
import { listLayout, radius, type } from "@/theme/type";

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
export function fileGlyph(name: string): Glyph {
  if (IMAGE.test(name)) return { sf: "photo", md: "image" };
  if (MEDIA.test(name)) return { sf: "play.rectangle", md: "movie" };
  if (ARCHIVE.test(name)) return { sf: "archivebox", md: "folder_zip" };
  if (CODE.test(name)) return { sf: "chevron.left.forwardslash.chevron.right", md: "code" };
  if (PROSE.test(name)) return { sf: "doc.text", md: "description" };
  return { sf: "doc", md: "draft" };
}

const FOLDER: Glyph = { sf: "folder", md: "folder" };

/** A folder's short path for a breadcrumb: what leads to it, and its own name. */
function crumbs(path: string): [lead: string, name: string] {
  const short = shortPath(path);
  const cut = Math.max(short.lastIndexOf("/"), short.lastIndexOf("\\"));
  return cut < 0 || cut === short.length - 1 ? ["", short] : [short.slice(0, cut + 1), short.slice(cut + 1)];
}

/** How far a pane row's highlight reaches past its content, as the lifted row of a menu does. */
const HIGHLIGHT_OUTSET = 8;

const Row = memo(function Row({
  entry,
  position,
  onPress,
  onRename,
  onDelete,
  selected,
  pane,
}: {
  entry: DirectoryEntry;
  position: RowPosition;
  selected?: boolean;
  /** Listed in a column beside something else: denser, and the row in use is marked like a sidebar's. */
  pane: boolean;
  onPress: (entry: DirectoryEntry) => void;
  onRename: (entry: DirectoryEntry) => void;
  onDelete: (entry: DirectoryEntry) => void;
}) {
  const menu = useRef<FloatingMenuHandle>(null);
  const { pick } = useLocale();
  const bottom = position === "last" || position === "only";
  const highlight = pane
    ? ({ left: -HIGHLIGHT_OUTSET, right: -HIGHLIGHT_OUTSET, borderRadius: radius.control, borderCurve: "continuous" } as const)
    : null;
  return (
    <OwnedFloatingMenu
      handle={menu}
      previewBackground={pane ? colors.plain : colors.background}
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
        onLongPress={() => menu.current?.open()}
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
      >
        {({ pressed }) => (
          <View style={{ flexDirection: "row", alignItems: "center", gap: listLayout.gap, minHeight: pane ? PANE_ROW : PAGE_ROW, paddingVertical: 8 }}>
            {selected ? <View pointerEvents="none" style={[StyleSheet.absoluteFill, highlight, { backgroundColor: colors.accentSoft }]} /> : null}
            <PressedWash pressed={pressed} style={highlight} />
            <View style={{ width: listLayout.icon, alignItems: "center" }}>
              {/* Folders and files are told apart by their shape; colour is kept for what is selected. */}
              <Icon {...(entry.file ? fileGlyph(entry.name) : FOLDER)} size={pane ? 17 : 19} color={colors.secondaryLabel} />
            </View>
            <Text numberOfLines={1} ellipsizeMode="middle" style={[pane ? type.subhead : type.callout, { flex: 1, minWidth: 0, color: colors.label }]}>
              {entry.name}
            </Text>
            {entry.file ? (
              entry.size !== undefined ? (
                <Text style={[pane ? type.caption : type.footnote, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>{fileSize(entry.size)}</Text>
              ) : null
            ) : (
              <Icon sf="chevron.right" md="chevron_right" size={12} color={colors.quaternaryLabel} weight="semibold" />
            )}
            {bottom || selected ? null : (
              <View style={{ position: "absolute", left: listLayout.icon + listLayout.gap, right: 0, bottom: 0, height: StyleSheet.hairlineWidth, backgroundColor: colors.fill }} />
            )}
          </View>
        )}
      </PressableFeedback>
    </OwnedFloatingMenu>
  );
});

const PAGE_ROW = 46;
const PANE_ROW = 40;
/** The breadcrumb line's glyphs: each in a 44 pt target, the last one's edge on the margin. */
const CRUMB_GLYPH = 17;

function HeaderTitle({ name, path, maxWidth }: { name: string; path: string; maxWidth: number }) {
  return (
    <View style={{ alignItems: Platform.OS === "ios" ? "center" : "flex-start", maxWidth }}>
      <Text numberOfLines={1} style={[type.headline, { color: colors.label }]}>
        {name}
      </Text>
      {path ? (
        <Text numberOfLines={1} ellipsizeMode="head" style={[type.caption, { color: colors.tertiaryLabel }]}>
          {path}
        </Text>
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
  active = true,
  onPathChange,
}: {
  initialPath?: string;
  embedded?: boolean;
  compact?: boolean;
  active?: boolean;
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
    if (!online || !active) return;
    let cancelled = false;
    setError(null);
    link
      .call("fs.list", { path: activePath || undefined, hidden, files: true })
      .then((result) => !cancelled && setListing(result))
      .catch((reason: unknown) => !cancelled && setError(describeActionError(reason)));
    return () => {
      cancelled = true;
    };
  }, [link, online, active, activePath, hidden, round]);

  const path = listing?.path ?? activePath ?? "";
  const parentPath = path ? parentDirectory(path) : "";
  const canGoUp = Boolean(path && parentPath && parentPath !== path);
  useEffect(() => {
    if (embedded && path) onPathChange?.(path);
  }, [embedded, onPathChange, path]);
  const branch = branchOf(useGitInfo(path || undefined));
  const entries = listing?.entries ?? [];
  // A column beside the reader, or the tools pane: the list is a sidebar there, not a page.
  const pane = embedded || wide;
  const [crumbLead, crumbName] = crumbs(path);
  // A narrow column has no room for the branch beside the path: it heads the list instead.
  const branchInCrumbs = embedded && (wide ? listWidth : width) >= 320;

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
              // No line under the bar: the list starts on the same surface, as on every other page.
              headerShadowVisible: false,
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
      <ContentPane style={{ width: wide ? listWidth : "100%", display: showList ? "flex" : "none", borderRightWidth: wide ? StyleSheet.hairlineWidth : 0, borderRightColor: colors.fill }}>
      {embedded ? (
        // One line says where this is and takes you up: the pane already has a header above it.
        <View
          style={{
            minHeight: 44,
            paddingHorizontal: listLayout.inset,
            flexDirection: "row",
            alignItems: "center",
            gap: listLayout.gap,
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: colors.fill,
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
            hitSlop={{ top: 11, bottom: 11, left: listLayout.inset, right: listLayout.gap }}
            // The rows' icon column: the arrow stands over the folder glyphs, the path over their names.
            style={{ width: listLayout.icon, height: 22, alignItems: "center", justifyContent: "center" }}
          >
            <Icon sf="chevron.left" md="arrow_back" size={14} color={canGoUp ? colors.label : colors.quaternaryLabel} weight="semibold" />
          </PadSpringPressable>
          <Text numberOfLines={1} ellipsizeMode="head" style={[type.footnote, { flex: 1, minWidth: 0, color: colors.tertiaryLabel }]}>
            {path ? crumbLead : ""}
            <Text style={{ color: colors.label, fontWeight: "600" }}>{path ? crumbName : pick({ zh: "文件", en: "Files", ja: "ファイル" })}</Text>
          </Text>
          {branch && branchInCrumbs ? (
            <View style={{ flexShrink: 0, maxWidth: "36%" }}>
              <BranchTag branch={branch} max={16} />
            </View>
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", marginLeft: -listLayout.gap, marginRight: -(44 - CRUMB_GLYPH) / 2 }}>
            {wide && selected ? (
              <PadSpringPressable
                onPress={() => {
                  haptics.selection();
                  setCollapsed(true);
                }}
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: "收起文件列表", en: "Hide file list", ja: "ファイル一覧を隠す" })}
                style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
              >
                <Icon sf="sidebar.left" md="menu_open" size={CRUMB_GLYPH} color={colors.secondaryLabel} />
              </PadSpringPressable>
            ) : null}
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
                accessible
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: "目录选项", en: "Folder options", ja: "フォルダのオプション" })}
                style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
              >
                <Icon sf="ellipsis" md="more_horiz" size={CRUMB_GLYPH} color={colors.secondaryLabel} />
              </View>
            </AppMenu>
          </View>
        </View>
      ) : null}
      <LegendList<DirectoryEntry>
        data={error ? [] : entries}
        keyExtractor={(entry) => entry.path}
        renderItem={({ item, index }) => (
          <Row
            entry={item}
            position={positionOf(index, entries.length)}
            pane={pane}
            onPress={open}
            onRename={(entry) => {
              haptics.selection();
              setRenameTarget(entry);
            }}
            onDelete={handleDeleteEntry}
            selected={selected === item.path}
          />
        )}
        estimatedItemSize={pane ? PANE_ROW : PAGE_ROW}
        ListHeaderComponent={branch && !branchInCrumbs ? (
          // The folder's branch, said once above its files, as a project's page says it.
          <View style={{ flexDirection: "row", paddingBottom: 8 }}>
            <BranchTag branch={branch} font={type.footnote} max={28} />
          </View>
        ) : null}
        contentInsetAdjustmentBehavior={embedded ? "never" : "automatic"}
        contentContainerStyle={{
          paddingHorizontal: listLayout.inset,
          paddingTop: embedded ? 4 : 8,
          paddingBottom: !embedded && Platform.OS === "android" ? 16 + insets.bottom : 16,
        }}
        // A pane's list is on the pane's own surface; a page's on the page's.
        style={{ flex: 1, backgroundColor: embedded ? colors.plain : colors.background }}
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
              message={hidden ? undefined : embedded ? pick({ zh: "隐藏文件没有显示，可在上方的 ··· 中打开。", en: "Hidden files aren't shown. Turn them on from ··· above.", ja: "隠しファイルは非表示です。上の ··· から表示できます。" }) : pick({ zh: "隐藏文件没有显示，可以在右上角打开。", en: "Hidden files aren't shown. Turn them on at the top right.", ja: "隠しファイルは非表示です。右上から表示できます。" })}
            />
          )
        }
        ListFooterComponent={
          listing?.truncated && !error ? (
            <Text style={[type.footnote, { color: colors.secondaryLabel, textAlign: "center", paddingTop: 14 }]}>{pick({ zh: "只显示前 1000 项", en: "Showing the first 1,000 items", ja: "先頭 1000 件のみ表示" })}</Text>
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
                backLabel={wide ? pick({ zh: "显示文件列表", en: "Show file list", ja: "ファイル一覧を表示" }) : pick({ zh: "返回文件列表", en: "Back to files", ja: "ファイル一覧に戻る" })}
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
              // The navigation bar already shows and hides the list: no second button for it here.
              hideBack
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
