import type { DirectoryEntry } from "@linkshell/wire";
import { router } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, View } from "react-native";
import { Text, TextInput } from "@/components/fixed-text";
import { KeyboardAwareScrollView, type KeyboardAwareScrollViewRef } from "react-native-keyboard-controller";
import { usePageInsets } from "@/components/adaptive-page";
import { Button } from "@/components/button";
import { Icon } from "@/components/icon";
import { useClient, useConnection } from "@/lib/client";
import { LoadingState, LockedComputer, unreachable, WaitingForComputer } from "@/components/state-views";
import { describeActionError, useLocale } from "@/lib/locale";
import { pickDirectory } from "@/lib/directory-pick";
import { shortPath } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { useFilePreferences } from "@/lib/file-preferences";
import { SheetHeader } from "@/components/sheet-header";
import { colors } from "@/theme/colors";
import { type, radius } from "@/theme/type";

/** Whether `target` is equal to or inside `root`, handling both POSIX and Windows paths. */
function isInsideRoot(target: string, root: string): boolean {
  const normTarget = target.replace(/[\\/]+$/, "").toLowerCase();
  const normRoot = root.replace(/[\\/]+$/, "").toLowerCase();
  if (!normRoot) return target === root;
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`) || normTarget.startsWith(`${normRoot}\\`);
}

/** Path segments from the home directory or volume/filesystem root down, for the tappable path bar. */
function crumbs(path: string, home: string): { name: string; path: string }[] {
  const winDrive = /^([A-Za-z]:)(?:[\\/](.*))?$/.exec(path);
  const inHome = home ? isInsideRoot(path, home) : false;
  if (inHome) {
    const sep = home.includes("\\") ? "\\" : "/";
    const trimmedHome = home.replace(/[\\/]+$/, "");
    const rest = path.slice(trimmedHome.length).split(/[\\/]+/).filter(Boolean);
    const out = [{ name: "~", path: home }];
    let current = trimmedHome;
    for (const part of rest) {
      current = `${current}${sep}${part}`;
      out.push({ name: part, path: current });
    }
    return out;
  }
  if (winDrive) {
    const driveRoot = `${winDrive[1]}\\`;
    const rest = (winDrive[2] ?? "").split(/[\\/]+/).filter(Boolean);
    const out = [{ name: winDrive[1]!, path: driveRoot }];
    let current = winDrive[1]!;
    for (const part of rest) {
      current = `${current}\\${part}`;
      out.push({ name: part, path: current });
    }
    return out;
  }
  const rest = path.split("/").filter(Boolean);
  const out = [{ name: "/", path: "/" }];
  let current = "";
  for (const part of rest) {
    current = `${current}/${part}`;
    out.push({ name: part, path: current });
  }
  return out;
}

function Row({ entry, detail, onPress, last }: { entry: DirectoryEntry; detail?: string; onPress: () => void; last: boolean }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingLeft: 14,
        backgroundColor: pressed ? colors.fill : undefined,
      })}
    >
      <View
        style={{
          width: 30,
          height: 30,
          borderRadius: radius.chip,
          borderCurve: "continuous",
          backgroundColor: entry.project ? colors.accentSoft : colors.fill,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon
          sf={entry.project ? "chevron.left.forwardslash.chevron.right" : "folder"}
          md={entry.project ? "code" : "folder"}
          size={14}
          color={entry.project ? colors.accent : colors.secondaryLabel}
          weight="medium"
        />
      </View>
      <View
        style={{
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingVertical: 11,
          paddingRight: 14,
          borderBottomWidth: last ? 0 : 0.5,
          borderBottomColor: colors.separator,
        }}
      >
        <View style={{ flex: 1, gap: 1 }}>
          <Text numberOfLines={1} style={[type.callout, { color: colors.label }]}>
            {entry.name}
          </Text>
          {detail ? (
            <Text numberOfLines={1} style={[type.caption, { color: colors.tertiaryLabel }]}>
              {detail}
            </Text>
          ) : null}
        </View>
        <Icon sf="chevron.right" md="chevron_right" size={11} color={colors.tertiaryLabel} weight="semibold" />
      </View>
    </Pressable>
  );
}

/** Browse or search directories, then confirm the current folder in the system toolbar. */
export function BrowseScreen() {
  const { link } = useConnection();
  const { pick, t } = useLocale();
  const online = useClient((state) => state.status === "online");
  const insets = usePageInsets();
  const [path, setPath] = useState<string | undefined>(undefined);
  const { hidden, setHidden } = useFilePreferences();
  const [listing, setListing] = useState<{
    path: string;
    parent?: string;
    home: string;
    volumes?: { name: string; path: string }[];
    entries: DirectoryEntry[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ query: string; entries: DirectoryEntry[] } | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRound, setSearchRound] = useState(0);
  const linkStatus = useClient((state) => state.status);
  const scroll = useRef<KeyboardAwareScrollViewRef>(null);
  const crumbBar = useRef<ScrollView>(null);

  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    setError(null);
    link
      .call("fs.list", { path, hidden })
      .then((result) => {
        if (cancelled) return;
        setListing(result);
        scroll.current?.scrollTo({ y: 0, animated: false });
      })
      .catch((reason: unknown) => !cancelled && setError(describeActionError(reason)));
    return () => {
      cancelled = true;
    };
  }, [link, online, path, hidden, round]);

  // Search as you type, after a short pause.
  useEffect(() => {
    const text = query.trim();
    if (!text || !online) {
      setResults(null);
      setSearching(false);
      setSearchError(null);
      return;
    }
    setSearching(true);
    setSearchError(null);
    let cancelled = false;
    const timer = setTimeout(() => {
      link
        .call("fs.search", { query: text }, 10_000)
        .then((result) => !cancelled && setResults({ query: text, entries: result.entries }))
        // A search that failed is not a search that found nothing.
        .catch((reason: unknown) => {
          if (cancelled) return;
          setResults({ query: text, entries: [] });
          setSearchError(describeActionError(reason));
        })
        .finally(() => !cancelled && setSearching(false));
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [link, online, query, searchRound]);

  const trail = useMemo(() => (listing ? crumbs(listing.path, listing.home) : []), [listing]);
  const open = (target: string) => {
    haptics.selection();
    setQuery("");
    setPath(target);
  };
  // New folder: a name field at the top of the list, then straight into it.
  const [naming, setNaming] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  // Its own message under the name field: the listing behind it is still good.
  const [makeError, setMakeError] = useState<string | null>(null);
  const makeFolder = async () => {
    const name = naming?.trim();
    if (!name || !listing || making) return;
    setMaking(true);
    setMakeError(null);
    try {
      const result = await link.call("fs.mkdir", { parent: listing.path, name });
      setNaming(null);
      haptics.success();
      open(result.path);
    } catch (reason) {
      haptics.error();
      setMakeError(describeActionError(reason));
    } finally {
      setMaking(false);
    }
  };
  const choose = (target: string) => {
    haptics.success();
    pickDirectory(target);
    router.back();
  };

  const searchMode = query.trim().length > 0;
  const rows = searchMode ? (results?.entries ?? []) : (listing?.entries ?? []);

  return (
    <View style={{ flex: 1, backgroundColor: colors.sheet }}>
      <SheetHeader title={pick({ zh: "选择目录", en: "Choose Folder", ja: "フォルダを選択" })} actions={listing && !searchMode ? [{ key: "folder", label: pick({ zh: "新建文件夹", en: "New Folder", ja: "新規フォルダ" }), icon: { sf: "folder.badge.plus", md: "create_new_folder" }, onPress: () => { haptics.selection(); setNaming((value) => value === null ? "" : null); } }, { key: "choose", label: pick({ zh: "使用当前目录", en: "Use This Folder", ja: "このフォルダを使用" }), icon: { sf: "checkmark", md: "check" }, onPress: () => choose(listing.path), disabled: making, prominent: true }] : []} />

      <View style={{ flex: 1, overflow: "hidden" }}>
      <KeyboardAwareScrollView
        ref={scroll}
        bottomOffset={24}
        contentInsetAdjustmentBehavior="never"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingTop: 12, paddingBottom: insets.bottom + 16 }}
      >
      <View style={{ paddingHorizontal: 16, gap: 10 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            minHeight: 44,
            paddingHorizontal: 12,
            borderRadius: radius.control,
            borderCurve: "continuous",
            backgroundColor: colors.fill,
          }}
        >
          <Icon sf="magnifyingglass" md="search" size={15} color={colors.secondaryLabel} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={pick({ zh: "搜索电脑上的目录", en: "Search folders on the computer", ja: "コンピュータ上のフォルダを検索" })}
            placeholderTextColor={colors.placeholder as string}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            clearButtonMode="while-editing"
            style={[type.callout, { flex: 1, minHeight: 44, color: colors.label, paddingVertical: 10 }]}
          />
          {searching ? <ActivityIndicator size="small" color={colors.secondaryLabel} /> : null}
        </View>

        {!searchMode && listing?.volumes?.length ? (
          <ScrollView
            horizontal
            style={{ flexGrow: 0 }}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ alignItems: "center", gap: 8, paddingVertical: 2 }}
          >
            {(() => {
              const activeVol = listing.volumes!.find((v) => isInsideRoot(listing.path, v.path));
              const homeActive = isInsideRoot(listing.path, listing.home) && (!activeVol || isInsideRoot(listing.home, activeVol.path));
              return (
                <>
                  <Pressable
                    onPress={() => open(listing.home)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      minHeight: 34,
                      paddingHorizontal: 10,
                      borderRadius: radius.chip,
                      backgroundColor: homeActive ? colors.accentSoft : pressed ? colors.fill : colors.sheetCard,
                    })}
                  >
                    <Icon sf="house" md="home" size={13} color={homeActive ? colors.accent : colors.secondaryLabel} weight="medium" />
                    <Text style={[type.footnote, { color: homeActive ? colors.accent : colors.secondaryLabel, fontWeight: homeActive ? "600" : "500" }]}>
                      {pick({ zh: "主目录", en: "Home", ja: "ホーム" })}
                    </Text>
                  </Pressable>
                  {listing.volumes!.map((vol) => {
                    const active = activeVol?.path === vol.path && !homeActive;
                    return (
                      <Pressable
                        key={vol.path}
                        onPress={() => open(vol.path)}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 5,
                          minHeight: 34,
                          paddingHorizontal: 10,
                          borderRadius: radius.chip,
                          backgroundColor: active ? colors.accentSoft : pressed ? colors.fill : colors.sheetCard,
                        })}
                      >
                        <Icon sf="externaldrive" md="storage" size={13} color={active ? colors.accent : colors.secondaryLabel} weight="medium" />
                        <Text style={[type.footnote, { color: active ? colors.accent : colors.secondaryLabel, fontWeight: active ? "600" : "500" }]}>
                          {vol.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </>
              );
            })()}
          </ScrollView>
        ) : null}

        {!searchMode && trail.length ? (
          <View style={{ minHeight: 44 }}>
            <ScrollView
              ref={crumbBar}
              horizontal
              style={{ flexGrow: 0 }}
              showsHorizontalScrollIndicator={false}
              onContentSizeChange={() => crumbBar.current?.scrollToEnd({ animated: false })}
              contentContainerStyle={{ alignItems: "center", minHeight: 44, gap: 2, paddingRight: 8 }}
            >
              {trail.map((crumb, index) => {
                const current = index === trail.length - 1;
                return (
                  <View key={crumb.path} style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                    {index > 0 ? (
                      <Icon sf="chevron.right" md="chevron_right" size={9} color={colors.tertiaryLabel} weight="semibold" />
                    ) : null}
                    <Pressable
                      disabled={current}
                      onPress={() => open(crumb.path)}
                      style={({ pressed }) => ({
                        minWidth: 44,
                        minHeight: 44,
                        alignItems: "center",
                        justifyContent: "center",
                        paddingHorizontal: 8,
                        paddingVertical: 10,
                        borderRadius: radius.chip,
                        backgroundColor: current ? colors.accentSoft : pressed ? colors.fill : undefined,
                      })}
                    >
                      <Text
                        style={[
                          type.footnote,
                          { color: current ? colors.accent : colors.secondaryLabel, fontWeight: current ? "600" : "500" },
                        ]}
                      >
                        {crumb.name}
                      </Text>
                    </Pressable>
                  </View>
                );
              })}
            </ScrollView>
          </View>
        ) : null}
        {!searchMode ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
            {listing?.parent ? (
              <Button
                title={pick({ zh: "上一级", en: "Up", ja: "上へ" })}
                variant="plain"
                size="small"
                icon={{ sf: "arrow.up", md: "arrow_upward" }}
                onPress={() => open(listing.parent!)}
              />
            ) : null}
            <Button title={hidden ? pick({ zh: "不显示隐藏文件夹", en: "Hide Hidden Folders", ja: "隠しフォルダを隠す" }) : pick({ zh: "显示隐藏文件夹", en: "Show Hidden Folders", ja: "隠しフォルダを表示" })} variant="plain" size="small" icon={hidden ? { sf: "eye.slash", md: "visibility_off" } : { sf: "eye", md: "visibility" }} onPress={() => { haptics.selection(); setHidden(!hidden); }} />
          </View>
        ) : null}
      </View>

      <View style={{ padding: 16 }}>
          {naming !== null && !searchMode ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                marginBottom: 12,
                paddingLeft: 14,
                paddingRight: 6,
                minHeight: 52,
                paddingVertical: 4,
                borderRadius: radius.card,
                borderCurve: "continuous",
                backgroundColor: colors.sheetCard,
              }}
            >
              <Icon sf="folder.badge.plus" md="create_new_folder" size={18} color={colors.accent} />
              <TextInput
                value={naming}
                onChangeText={setNaming}
                autoFocus
                placeholder={pick({ zh: "新文件夹的名字", en: "New folder name", ja: "新しいフォルダ名" })}
                placeholderTextColor={colors.placeholder as string}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="done"
                onSubmitEditing={() => void makeFolder()}
                style={[type.callout, { flex: 1, minHeight: 44, color: colors.label, paddingVertical: 10 }]}
              />
              <Button title={pick({ zh: "创建", en: "Create", ja: "作成" })} variant="primary" size="small" disabled={!naming.trim() || making} onPress={() => void makeFolder()} />
            </View>
          ) : null}
          {naming !== null && makeError ? <Text selectable style={[type.footnote, { color: colors.danger, paddingHorizontal: 8 }]}>{makeError}</Text> : null}
          {error && !searchMode ? (
            <View style={{ gap: 8 }}>
              <Text style={[type.subhead, { color: colors.danger, padding: 8 }]}>{error}</Text>
              <Button title={pick({ zh: "重新读取目录", en: "Reload Folder", ja: "フォルダを再読み込み" })} disabled={!online} onPress={() => setRound((value) => value + 1)} />
            </View>
          ) : !listing && !searchMode ? (
            linkStatus === "locked" ? <LockedComputer /> : unreachable(linkStatus) ? <WaitingForComputer what={pick({ zh: "电脑上的目录", en: "the folders on the computer", ja: "コンピュータ上のフォルダ" })} /> : <LoadingState label={pick({ zh: "正在读取…", en: "Loading…", ja: "読み込み中…" })} />
          ) : searchMode && searchError && !searching ? (
            <View style={{ gap: 8, marginTop: 20 }}>
              <Text selectable style={[type.subhead, { color: colors.secondaryLabel, textAlign: "center" }]}>{pick({ zh: `搜索没有完成：${searchError}`, en: `Search didn't finish: ${searchError}`, ja: `検索が完了しませんでした：${searchError}` })}</Text>
              <Button title={t("common.retry")} disabled={!online} onPress={() => setSearchRound((value) => value + 1)} />
            </View>
          ) : rows.length === 0 ? (
            <Text style={[type.subhead, { color: colors.tertiaryLabel, textAlign: "center", marginTop: 28 }]}>
              {searchMode ? (searching ? pick({ zh: "正在搜索…", en: "Searching…", ja: "検索中…" }) : pick({ zh: `没有找到「${query.trim()}」`, en: `Nothing found for "${query.trim()}"`, ja: `「${query.trim()}」は見つかりませんでした` })) : pick({ zh: "这里没有子目录", en: "No subfolders here", ja: "サブフォルダはありません" })}
            </Text>
          ) : (
            <View style={{ backgroundColor: colors.sheetCard, borderRadius: radius.card, borderCurve: "continuous", overflow: "hidden" }}>
              {rows.map((entry, index) => (
                <Row
                  key={entry.path}
                  entry={entry}
                  detail={searchMode ? shortPath(entry.path) : undefined}
                  last={index === rows.length - 1}
                  onPress={() => open(entry.path)}
                />
              ))}
            </View>
          )}
      </View>


      </KeyboardAwareScrollView>
      </View>
    </View>
  );
}
