import type { PortInfo } from "@linkshell/wire";
import { router } from "expo-router";
import { memo } from "react";
import { StyleSheet, View } from "react-native";
import { baseName } from "@/lib/format";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { listLayout, type } from "@/theme/type";
import { Text } from "./fixed-text";
import { Icon } from "./icon";
import { PressableFeedback, PressedWash } from "./pressable-feedback";
import type { RowPosition } from "./session-row";

export function openPreview(port: number, title?: string) {
  router.push({ pathname: "/preview", params: { port: String(port), ...(title ? { title } : {}) } });
}

/**
 * A server on the computer: its page title (or address) and port, then its project and process.
 * The row has no background of its own: it is listed in a sheet and in the session's tools pane,
 * and sits on whichever surface that is.
 */
export const PortRow = memo(function PortRow({ entry, position, onPress }: { entry: PortInfo; position: RowPosition; onPress?: () => void }) {
  const { pick } = useLocale();
  const project = entry.cwd ? baseName(entry.cwd) : undefined;
  const address = `localhost:${entry.port}`;
  const last = position === "last" || position === "only";
  return (
    <PressableFeedback
      onPress={onPress ?? (() => openPreview(entry.port, entry.title))}
      accessibilityRole="button"
      accessibilityLabel={[entry.title ?? address, entry.title ? address : undefined, project, entry.process].filter(Boolean).join(pick({ zh: "，", en: ", ", ja: "、" }))}
    >
      {({ pressed }) => (
        <View>
          <PressedWash pressed={pressed} />
          {/* The session row's grid: the glyph sits on the title's line, the second line starts at the text edge. */}
          <View style={{ minHeight: 52, justifyContent: "center", paddingVertical: 10, gap: 3 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: listLayout.gap }}>
              <View style={{ width: listLayout.icon, alignItems: "center" }}>
                <Icon sf="globe" md="language" size={19} color={colors.secondaryLabel} />
              </View>
              <Text numberOfLines={1} style={[type.callout, { flex: 1, minWidth: 0, fontWeight: "600", color: colors.label }]}>
                {entry.title ?? address}
              </Text>
              {entry.title ? (
                <Text numberOfLines={1} style={[type.footnote, { flexShrink: 0, color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>
                  :{entry.port}
                </Text>
              ) : null}
            </View>
            {project || entry.process ? (
              <Text numberOfLines={1} style={[type.footnote, { paddingLeft: listLayout.icon + listLayout.gap, color: colors.secondaryLabel }]}>
                {project ? <Text style={{ fontWeight: "500" }}>{project}</Text> : null}
                {project && entry.process ? <Text style={{ color: colors.quaternaryLabel }}>{" · "}</Text> : null}
                {entry.process}
              </Text>
            ) : null}
          </View>
          {last ? null : (
            <View style={{ position: "absolute", left: listLayout.icon + listLayout.gap, right: 0, bottom: 0, height: StyleSheet.hairlineWidth, backgroundColor: colors.fill }} />
          )}
        </View>
      )}
    </PressableFeedback>
  );
});
