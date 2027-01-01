import type { TerminalInfo } from "@linkshell/wire";
import { useCallback } from "react";
import { Alert, Pressable, StyleSheet, View } from "react-native";
import { AppMenu } from "@/components/app-menu";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { EmptyState } from "@/components/state-views";
import { useConnection } from "@/lib/client";
import { haptics } from "@/lib/haptics";
import { describeActionError, useLocale } from "@/lib/locale";
import { TerminalContent } from "@/screens/terminal-screen";
import { colors } from "@/theme/colors";
import { groupTitle, radius, type } from "@/theme/type";
import { PadSpringPressable } from "./pad-motion";

/** Dedicated iPad embedded terminal tool pane; never mounted on phones or iPhone Duo. */
export function PadTerminalPane({
  terminalId,
  cwdTerminals,
  active = true,
  onTerminalChange,
  onSelectTerminal,
  onCloseTerminal,
  onCreateTerminal,
}: {
  terminalId: string | null;
  cwdTerminals: TerminalInfo[];
  active?: boolean;
  onTerminalChange?: (terminalId: string | null) => void;
  onSelectTerminal?: (terminalId: string | null) => void;
  onCloseTerminal?: (terminalId: string) => Promise<void> | void;
  onCreateTerminal?: () => void;
}) {
  const { link } = useConnection();
  const { t, pick } = useLocale();
  const select = onSelectTerminal ?? onTerminalChange;
  const fallbackLabel = pick({ zh: "终端", en: "Terminal", ja: "ターミナル" });

  const pickNextAfterClose = useCallback(
    (closedId: string) => {
      const next = cwdTerminals.find((entry) => entry.id !== closedId);
      select?.(next ? next.id : null);
    },
    [cwdTerminals, select],
  );

  const confirmCloseActive = useCallback(() => {
    if (!terminalId) return;
    const targetId = terminalId;
    Alert.alert(
      pick({ zh: "关闭这个终端？", en: "Close this terminal?", ja: "このターミナルを閉じますか？" }),
      pick({
        zh: "里面正在运行的程序会被结束，记录会一起删除。",
        en: "Running processes inside it will be terminated and its history deleted.",
        ja: "実行中のプロセスは終了し、履歴も削除されます。",
      }),
      [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: pick({ zh: "关闭", en: "Close", ja: "閉じる" }),
          style: "destructive",
          onPress: () => {
            void (async () => {
              try {
                if (onCloseTerminal) {
                  await onCloseTerminal(targetId);
                } else {
                  await link.call("terminals.close", { terminalId: targetId });
                }
                pickNextAfterClose(targetId);
              } catch (reason) {
                Alert.alert(
                  pick({ zh: "关闭失败", en: "Failed to close", ja: "閉じられませんでした" }),
                  describeActionError(reason),
                );
              }
            })();
          },
        },
      ],
    );
  }, [link, onCloseTerminal, pick, pickNextAfterClose, t, terminalId]);

  if (terminalId) {
    const activeIndex = Math.max(0, cwdTerminals.findIndex((entry) => entry.id === terminalId));
    const activeEntry = cwdTerminals[activeIndex];
    const activeLabel = activeEntry?.title || activeEntry?.command || `${fallbackLabel} ${activeIndex + 1}`;
    const showSwitcher = cwdTerminals.length > 1;
    return (
      <View style={{ flex: 1 }}>
        <View
          style={{
            minHeight: 36,
            paddingHorizontal: 8,
            paddingVertical: 4,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            backgroundColor: colors.plain,
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: colors.fill,
          }}
        >
          {/* Avoid double-layer tabs beneath SessionTools: switch multiple terminals via a single compact menu trigger. */}
          {showSwitcher ? (
            <AppMenu
              title={pick({ zh: "切换终端", en: "Switch terminal", ja: "ターミナルを切り替え" })}
              shouldOpenOnLongPress={false}
              onOpenMenu={() => haptics.selection()}
              actions={cwdTerminals.map((entry, index) => ({
                id: entry.id,
                title: entry.title || entry.command || `${fallbackLabel} ${index + 1}`,
                state: entry.id === terminalId ? ("on" as const) : ("off" as const),
              }))}
              onPressAction={({ nativeEvent }) => select?.(nativeEvent.event)}
            >
              <View
                accessibilityRole="button"
                accessibilityLabel={pick({ zh: `切换终端：${activeLabel}`, en: `Switch terminal: ${activeLabel}`, ja: `ターミナルを切り替え：${activeLabel}` })}
                style={{
                  flex: 1,
                  minWidth: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  height: 28,
                  paddingHorizontal: 8,
                  borderRadius: radius.chip,
                  borderCurve: "continuous",
                  backgroundColor: colors.fill,
                }}
              >
                <Icon sf="terminal" md="terminal" size={12} color={colors.secondaryLabel} />
                <Text numberOfLines={1} style={[type.caption, { color: colors.label, fontWeight: "600", flexShrink: 1 }]}>
                  {activeLabel}
                </Text>
                <Text style={[type.caption2, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>
                  {activeIndex + 1}/{cwdTerminals.length}
                </Text>
                <Icon sf="chevron.up.chevron.down" md="unfold_more" size={11} weight="semibold" color={colors.quaternaryLabel} />
              </View>
            </AppMenu>
          ) : (
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 4 }}>
              <Icon sf="terminal" md="terminal" size={12} color={colors.secondaryLabel} />
              <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel, fontWeight: "500", flexShrink: 1 }]}>
                {activeLabel}
              </Text>
            </View>
          )}
          <PadSpringPressable
            onPress={() => {
              haptics.selection();
              confirmCloseActive();
            }}
            accessibilityRole="button"
            accessibilityLabel={pick({ zh: "关闭终端", en: "Close terminal", ja: "ターミナルを閉じる" })}
            hitSlop={4}
            style={{
              width: 26,
              height: 26,
              borderRadius: radius.chip,
              borderCurve: "continuous",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon sf="trash" md="delete" size={13} color={colors.secondaryLabel} />
          </PadSpringPressable>
        </View>
        <View style={{ flex: 1 }}>
          <TerminalContent
            key={terminalId}
            terminalId={terminalId}
            embedded
            active={active}
            onReplaceTerminal={(nextId) => select?.(nextId)}
            onClosed={() => pickNextAfterClose(terminalId)}
          />
        </View>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, justifyContent: "center", paddingHorizontal: 16 }}>
      <EmptyState
        icon={{ sf: "terminal", md: "terminal" }}
        title={pick({ zh: "还没有打开的终端", en: "No open terminal", ja: "開いているターミナルがありません" })}
        action={onCreateTerminal ? { title: pick({ zh: "新建终端", en: "New Terminal", ja: "新しいターミナル" }), onPress: onCreateTerminal } : undefined}
      />
      {cwdTerminals.length > 0 ? (
        <View style={{ width: "100%", maxWidth: 360, alignSelf: "center" }}>
          <Text style={[groupTitle, { color: colors.label, paddingBottom: 4 }]}>
            {pick({ zh: "当前目录已有的终端", en: "Existing terminals in this directory", ja: "このディレクトリの既存ターミナル" })}
          </Text>
          {cwdTerminals.map((entry, index) => (
            <Pressable
              key={entry.id}
              onPress={() => {
                haptics.selection();
                select?.(entry.id);
              }}
              accessibilityRole="button"
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                minHeight: 44,
                borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth,
                borderTopColor: colors.fill,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <Icon sf="terminal" md="terminal" size={15} color={colors.secondaryLabel} />
              <Text numberOfLines={1} style={[type.subhead, { flex: 1, color: colors.label }]}>
                {entry.title || entry.command || fallbackLabel}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}
