import { View, type ColorValue } from "react-native";
import { Text } from "@/components/fixed-text";
import { colors } from "@/theme/colors";
import { groupTitle, type } from "@/theme/type";

export function SectionHeader({ title, count, tone, compact = false }: { title: string; count?: number; tone?: ColorValue; compact?: boolean }) {
  return (
    <View
      accessibilityRole="header"
      style={{ flexDirection: "row", alignItems: "baseline", gap: 6, paddingHorizontal: compact ? 6 : 0, paddingTop: compact ? 12 : 16, paddingBottom: 4 }}
    >
      <Text style={[groupTitle, { flexShrink: 1, color: tone ?? (compact ? colors.secondaryLabel : colors.label) }]}>{title}</Text>
      {count ? (
        <Text style={[type.footnote, { fontWeight: "500", color: tone ?? colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
          {count}
        </Text>
      ) : null}
    </View>
  );
}
