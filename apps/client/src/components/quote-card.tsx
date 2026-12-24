import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { fadeEntering, fadeExiting, smoothLayout } from "@/lib/motion";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";

/**
 * Neutral, layered quote card used in both the composer and sent user/side messages.
 * Intentionally uses a clean neutral card surface with hairline separator and subtle
 * quote glyph — never a loud yellow/orange left vertical bar.
 */
export function QuoteCard({
  text,
  source,
  variant = "composer",
  maxLines,
  onRemove,
  animated = true,
}: {
  text: string;
  source?: string;
  /** "composer": sits inside composer Glass/sheet surface; "bubble": sits inside a sent userBubble. */
  variant?: "composer" | "bubble";
  maxLines?: number;
  onRemove?: () => void;
  animated?: boolean;
}) {
  const reduced = useReducedMotion();
  const { pick } = useLocale();
  const [expanded, setExpanded] = useState(false);

  const lineCount = text.split("\n").length;
  const defaultLines = maxLines ?? (variant === "composer" ? 2 : 3);
  const canExpand = variant === "bubble" && (lineCount > defaultLines || text.length > 140);
  const surface = variant === "bubble" ? colors.card : colors.inset;
  const corner = variant === "bubble" ? radius.chip : radius.control;

  const content = (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: corner,
        borderCurve: "continuous",
        backgroundColor: surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.separator,
      }}
    >
      <View style={{ paddingTop: 2, flexShrink: 0 }}>
        <Icon sf="quote.opening" md="format_quote" size={11} color={colors.tertiaryLabel} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text
          numberOfLines={canExpand && expanded ? undefined : defaultLines}
          style={[
            type.footnote,
            {
              color: colors.secondaryLabel,
              textAlign: "left",
            },
          ]}
        >
          {text}
        </Text>
        {source || (variant === "composer" && lineCount > 2) ? (
          <Text numberOfLines={1} style={[type.caption2, { color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}>
            {[
              source,
              variant === "composer" && lineCount > 2
                ? pick({ zh: `${lineCount} 行`, en: `${lineCount} lines`, ja: `${lineCount} 行` })
                : undefined,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        ) : null}
      </View>
      {onRemove ? (
        <Pressable
          onPress={() => {
            haptics.selection();
            onRemove();
          }}
          accessibilityRole="button"
          accessibilityLabel={pick({ zh: "移除引用", en: "Remove quote", ja: "引用を削除" })}
          hitSlop={8}
          style={({ pressed }) => ({
            width: 24,
            height: 24,
            borderRadius: 12,
            marginTop: -2,
            marginRight: -2,
            alignItems: "center",
            justifyContent: "center",
            opacity: pressed ? 0.6 : 1,
          })}
        >
          <Icon sf="xmark" md="close" size={11} color={colors.tertiaryLabel} weight="semibold" />
        </Pressable>
      ) : null}
    </View>
  );

  const interactive = canExpand ? (
    <Pressable
      onPress={() => {
        haptics.selection();
        setExpanded((value) => !value);
      }}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      accessibilityLabel={
        expanded
          ? pick({ zh: "收起引用内容", en: "Collapse quote", ja: "引用を折りたたむ" })
          : pick({ zh: "展开引用内容", en: "Expand quote", ja: "引用を展開" })
      }
    >
      {content}
    </Pressable>
  ) : (
    content
  );

  if (!animated) return interactive;

  return (
    <Animated.View
      entering={fadeEntering(reduced)}
      exiting={fadeExiting(reduced)}
      layout={smoothLayout(reduced)}
    >
      {interactive}
    </Animated.View>
  );
}
