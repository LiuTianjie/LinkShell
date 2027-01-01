import type { TerminalKeyModifiers } from "../../../modules/link-terminal/src";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { Icon, type IconProps } from "@/components/icon";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";
import { TerminalPress } from "./terminal-press";
import { SnippetBar } from "./snippet-bar";

type Panel = "keys" | "edit" | "symbols" | "snippets";
type KeyIcon = Pick<IconProps, "sf" | "md">;
interface KeyBarProps {
  ctrl: boolean;
  alt: boolean;
  cmd: boolean;
  showCmd: boolean;
  keyboardOpen: boolean;
  compact: boolean;
  hasDraft: boolean;
  onToggleCtrl: () => void;
  onToggleAlt: () => void;
  onToggleCmd: () => void;
  onKeyboard: () => void;
  onDraft: () => void;
  onVoice: () => void;
  onKey: (key: string, modifiers?: TerminalKeyModifiers) => void;
  onPaste: () => void;
  onImage: () => void;
  onFile: () => void;
  onInsert: (text: string) => void;
  onCaptureOutput: () => void;
  onHistory: () => void;
}

function Key({
  label, title, icon, active, onPress, primary,
}: {
  label: string;
  title?: string;
  icon?: KeyIcon;
  active?: boolean;
  primary?: boolean;
  onPress: () => void;
}) {
  const color = active ? colors.onAccent : primary ? colors.accent : colors.label;
  return (
    <TerminalPress
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={active === undefined ? undefined : { selected: active }}
      onPress={() => { haptics.selection(); onPress(); }}
      style={({ pressed }) => [
        styles.key,
        { backgroundColor: active ? colors.accentFill : primary ? colors.accentSoft : colors.fill, opacity: pressed ? 0.6 : 1 },
      ]}
    >
      {icon ? <Icon {...icon} color={color} size={17} weight="medium" /> : (
        <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.legend, { color }]}>{title ?? label}</Text>
      )}
    </TerminalPress>
  );
}

const arrows: Record<string, KeyIcon> = {
  left: { sf: "arrow.left", md: "arrow_back" },
  right: { sf: "arrow.right", md: "arrow_forward" },
  up: { sf: "arrow.up", md: "arrow_upward" },
  down: { sf: "arrow.down", md: "arrow_downward" },
};

export function KeyBar(props: KeyBarProps) {
  const { pick } = useLocale();
  const [width, setWidth] = useState(0);
  const [open, setOpen] = useState(false);
  const expanded = open && !props.compact;
  const [panel, setPanel] = useState<Panel>("keys");
  // A tablet's tools pane can be narrower than a phone. Keep the main row
  // stable across keyboard transitions, even with a floating keyboard.
  const wide = width >= 468;
  const pasteVisible = width >= 370;
  const tabs: Record<Panel, string> = {
    keys: pick({ zh: "常用", en: "Keys", ja: "キー" }),
    edit: pick({ zh: "编辑", en: "Edit", ja: "編集" }),
    symbols: pick({ zh: "符号", en: "Symbols", ja: "記号" }),
    snippets: pick({ zh: "指令", en: "Snippets", ja: "定型文" }),
  };
  const directions = {
    up: pick({ zh: "向上", en: "Up", ja: "上" }),
    down: pick({ zh: "向下", en: "Down", ja: "下" }),
    left: pick({ zh: "向左", en: "Left", ja: "左" }),
    right: pick({ zh: "向右", en: "Right", ja: "右" }),
  };
  const arrow = (name: keyof typeof directions) => (
    <Key label={directions[name]} icon={arrows[name]} onPress={() => props.onKey(name)} />
  );
  const key = (name: string, title = name, modifiers?: TerminalKeyModifiers) => (
    <Key key={title} label={modifiers?.ctrl ? 'Ctrl+' + name.toUpperCase() : modifiers?.shift ? 'Shift+' + name : title}
      title={title} onPress={() => props.onKey(name, modifiers)} />
  );
  const control = (name: string) => key(name, '^' + name.toUpperCase(), { ctrl: true });
  const paste = <Key label={pick({ zh: "粘贴", en: "Paste", ja: "貼り付け" })} icon={{ sf: "doc.on.clipboard", md: "content_paste" }} onPress={props.onPaste} />;
  const armed = [props.ctrl && "Ctrl", props.alt && "Alt", props.cmd && "⌘"].filter(Boolean).join("+");
  const togglePanel = () => {
    if (!expanded && armed) setPanel("keys");
    if (props.compact) props.onKeyboard();
    setOpen(!expanded);
  };
  return (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)} style={styles.bar}>
      {expanded && (
        <>
          <View style={styles.row}>
            {(Object.keys(tabs) as Panel[]).map((tab) => (
              <Pressable key={tab} accessibilityRole="tab" accessibilityState={{ selected: panel === tab }}
                onPress={() => setPanel(tab)}
                style={({ pressed }) => [styles.tab, { backgroundColor: tab === panel ? colors.accentSoft : "transparent", opacity: pressed ? 0.6 : 1 }]}
              >
                <Text numberOfLines={1} adjustsFontSizeToFit style={[type.footnote, { fontWeight: "600", color: tab === panel ? colors.accent : colors.secondaryLabel }]}>{tabs[tab]}</Text>
              </Pressable>
            ))}
          </View>
          {panel === "keys" && (
            <>
              <View style={styles.row}>
                {control("c")}
                {key("tab", "⇧Tab", { shift: true })}
                {key("enter", "⇧↵", { shift: true })}
                {key("/")}{key("@")}{key("!")}
                {pasteVisible ? key("backspace", "⌫") : paste}
              </View>
              <View style={styles.row}>
                <Key label="Ctrl" active={props.ctrl} onPress={props.onToggleCtrl} />
                <Key label="Alt" active={props.alt} onPress={props.onToggleAlt} />
                {props.showCmd && <Key label="Command" title="⌘" active={props.cmd} onPress={props.onToggleCmd} />}
                {wide ? <>{key("home", "Home")}{key("end", "End")}</> : <>{arrow("left")}{arrow("right")}</>}
                <Key label={pick({ zh: "上传图片", en: "Upload image", ja: "画像をアップロード" })} icon={{ sf: "photo", md: "image" }} onPress={props.onImage} />
                <Key label={pick({ zh: "上传文件", en: "Upload file", ja: "ファイルをアップロード" })} icon={{ sf: "paperclip", md: "attach_file" }} onPress={props.onFile} />
                <Key label={pick({ zh: "语音输入", en: "Dictate", ja: "音声入力" })} icon={{ sf: "mic", md: "mic" }} onPress={props.onVoice} />
              </View>
            </>
          )}
          {panel === "edit" && (
            <>
              <View style={styles.row}>
                <Key label={pick({ zh: "查看历史", en: "History", ja: "履歴" })} icon={{ sf: "clock.arrow.circlepath", md: "history" }} onPress={props.onHistory} />
                {key("home", "Home")}{key("end", "End")}{key("pageUp", "PgUp")}{key("pageDown", "PgDn")}
                {key("backspace", "⌫")}{paste}
              </View>
              <View style={styles.row}>{["a", "e", "w", "u", "k", "r", "j", "l"].map(control)}</View>
            </>
          )}
          {panel === "symbols" && (
            <>
              <View style={styles.row}>{Array.from("/~-_|&$>", (name) => key(name))}</View>
              <View style={styles.row}>{Array.from("'\"`\\()[]", (name) => key(name))}</View>
            </>
          )}
          {panel === "snippets" && (
            <SnippetBar onPaste={props.onInsert} onKey={props.onKey} onCaptureOutput={props.onCaptureOutput} />
          )}
        </>
      )}
      <View style={styles.row}>
        <Key label={pick({ zh: "扩展按键", en: "More keys", ja: "追加キー" }) + (armed ? ' · ' + armed : '')}
          active={expanded || !!armed}
          icon={armed && (!expanded || panel !== "keys") ? undefined : { sf: expanded ? "chevron.down" : "square.grid.2x2", md: expanded ? "expand_more" : "grid_view" }}
          title={armed} onPress={togglePanel} />
        {key("escape", "Esc")}{key("tab", "Tab")}
        {wide && arrow("left")}{arrow("up")}{arrow("down")}{wide && arrow("right")}
        <Key label={pick({ zh: "回车", en: "Enter", ja: "改行" })} primary icon={{ sf: "return", md: "keyboard_return" }} onPress={() => props.onKey("enter")} />
        {pasteVisible && paste}
        <Key label={pick({ zh: "多行草稿", en: "Multiline draft", ja: "複数行の下書き" })}
          icon={{ sf: "square.and.pencil", md: "edit_note" }} active={props.hasDraft} onPress={props.onDraft} />
        <Key label={props.keyboardOpen ? pick({ zh: "收起键盘", en: "Hide keyboard", ja: "キーボードを閉じる" }) : pick({ zh: "打开键盘", en: "Show keyboard", ja: "キーボードを表示" })}
          icon={props.keyboardOpen ? { sf: "keyboard.chevron.compact.down", md: "keyboard_hide" } : { sf: "keyboard", md: "keyboard" }}
          onPress={() => { if (!props.keyboardOpen) setOpen(false); props.onKeyboard(); }} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { padding: 6, gap: 5 },
  row: { flexDirection: "row", gap: 4 },
  tab: { flex: 1, height: 34, alignItems: "center", justifyContent: "center", borderRadius: radius.control },
  key: { flex: 1, height: 40, alignItems: "center", justifyContent: "center", borderRadius: radius.control, borderCurve: "continuous" },
  legend: { ...type.footnote, fontFamily: mono, fontWeight: "600" },
});
