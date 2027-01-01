import type { TerminalInfo } from "@linkshell/wire";
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { memo } from "react";
import { Alert, useColorScheme, View } from "react-native";
import { useConnectionFor } from "@/lib/client";
import { useComputers } from "@/lib/computers";
import { RelativeTime } from "./relative-time";
import { baseName } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { localText } from "@/lib/locale-text";
import { terminalState } from "@/lib/terminals";
import brandColors from "@/theme/brand-colors.json";
import { colors } from "@/theme/colors";
import { Icon } from "./icon";
import { ListRow, type RowPosition } from "./session-row";
import { StatusDot } from "./status";

export function openTerminal(id: string, computerKey?: string) {
  if (computerKey) {
    useComputers.getState().select(computerKey);
  }
  router.push({ pathname: "/terminal/[id]", params: computerKey ? { id, computerKey } : { id } });
}

function confirmDeleteTerminal(terminal: TerminalInfo, close: () => void) {
  const state = terminalState(terminal);
  Alert.alert(
    state.ended
      ? localText({ zh: `删除“${state.title}”？`, en: `Delete "${state.title}"?`, ja: `「${state.title}」を削除しますか？` })
      : localText({ zh: `关闭并删除“${state.title}”？`, en: `Close and delete "${state.title}"?`, ja: `「${state.title}」を閉じて削除しますか？` }),
    state.ended
      ? localText({ zh: "这条终端记录会从列表里移除。", en: "This terminal record will be removed from the list.", ja: "このターミナルの記録は一覧から削除されます。" })
      : localText({ zh: "正在运行的终端进程会被停止，并从列表里移除。", en: "The running terminal process will be stopped and removed from the list.", ja: "実行中のターミナルプロセスは停止され、一覧から削除されます。" }),
    [
      { text: localText({ zh: "取消", en: "Cancel", ja: "キャンセル" }), style: "cancel" },
      {
        text: localText({ zh: "删除", en: "Delete", ja: "削除" }),
        style: "destructive",
        onPress: close,
      },
    ],
  );
}

/** The terminal tile is a mark like an agent's, dark in both appearances: a console square with a green prompt. */
const TERMINAL_TILE = {
  light: "#1d1e24",
  // Lifted off dark cards so it never sinks into them.
  dark: "#2c2d35",
  prompt: brandColors.diffAddText[1],
  ended: "#8b8d98",
} as const;

/** A terminal's icon, sized like an agent tile: a console square. An ended one keeps its tile and greys its prompt. */
export function TerminalTile({ size = 20, dimmed = false, busy = false }: { size?: number; dimmed?: boolean; busy?: boolean }) {
  const dark = useColorScheme() === "dark";
  return (
    <View style={{ width: size, height: size }}>
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size * 0.26,
          borderCurve: "continuous",
          backgroundColor: dark ? TERMINAL_TILE.dark : TERMINAL_TILE.light,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon sf="chevron.right" md="chevron_right" size={size * 0.56} color={dimmed ? TERMINAL_TILE.ended : TERMINAL_TILE.prompt} weight="bold" />
      </View>
      {busy ? (
        <View style={{ position: "absolute", right: -4, bottom: -4, padding: 1.5, borderRadius: 999, backgroundColor: colors.background }}>
          <StatusDot />
        </View>
      ) : null}
    </View>
  );
}

export const TerminalRow = memo(function TerminalRow({
  terminal,
  computerKey,
  computerName,
  position = "only",
  sidebar = false,
  showProject = true,
}: {
  terminal: TerminalInfo;
  computerKey?: string;
  computerName?: string;
  position?: RowPosition;
  sidebar?: boolean;
  showProject?: boolean;
}) {
  const { link } = useConnectionFor(computerKey);
  const { pick } = useLocale();
  const state = terminalState(terminal);
  const project = showProject && !state.named ? baseName(terminal.cwd) : undefined;
  return (
    <ListRow
      sidebar={sidebar}
      leading={<TerminalTile size={sidebar ? 16 : 20} busy={state.busy} dimmed={state.ended} />}
      title={state.title}
      titleMono={state.mono}
      time={<RelativeTime at={terminal.activeAt} />}
      project={project}
      detail={state.detail}
      detailColor={state.busy ? colors.running : state.failed ? colors.danger : colors.secondaryLabel}
      trailingDetail={computerName}
      warn={state.failed}
      position={position}
      onPress={() => openTerminal(terminal.id, computerKey)}
      accessibilityLabel={[pick({ zh: "终端", en: "Terminal", ja: "ターミナル" }), state.title, computerName, project, state.detail].filter(Boolean).join(pick({ zh: "，", en: ", ", ja: "、" }))}
      menu={[
        {
          title: pick({ zh: "复制工作目录", en: "Copy Working Directory", ja: "作業ディレクトリをコピー" }),
          icon: { sf: "folder", md: "folder" },
          onPress: () => {
            void Clipboard.setStringAsync(terminal.cwd);
            haptics.success();
          },
        },
        {
          title: pick({ zh: "删除", en: "Delete", ja: "削除" }),
          icon: { sf: "trash", md: "delete" },
          destructive: true,
          onPress: () =>
            confirmDeleteTerminal(terminal, () => {
              void link
                .call("terminals.close", { terminalId: terminal.id })
                .then(() => haptics.success())
                .catch((error: unknown) => Alert.alert(pick({ zh: "删除失败", en: "Delete failed", ja: "削除に失敗しました" }), error instanceof Error ? error.message : String(error)));
            }),
        },
      ]}
    />
  );
});
