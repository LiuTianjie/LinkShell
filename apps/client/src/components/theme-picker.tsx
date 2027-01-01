import { Pressable, StyleSheet, View } from "react-native";
import Svg, { Circle, ClipPath, Defs, G, Path, Rect } from "react-native-svg";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import type { ThemePreference } from "@/lib/theme-preference";
import brand from "@/theme/brand-colors.json";
import { colors } from "@/theme/colors";
import { listLayout, radius, type } from "@/theme/type";

/** The selection ring and the gap inside it. */
const RING = 4;

// The previews always show the target palette, regardless of the current theme.
function Conversation({ dark }: { dark: boolean }) {
  const index = dark ? 1 : 0;
  const ink = brand.label[index];
  const accent = brand.accent[index];
  return (
    <G>
      <Rect width={112} height={80} fill={brand.plain[index]} />
      <Rect x={48} y={12} width={52} height={15} rx={7.5} fill={brand.userBubble[index]} />
      <Rect x={57} y={18} width={34} height={3} rx={1.5} fill={ink} opacity={0.42} />
      <Circle cx={17} cy={38} r={5} fill={accent} />
      <Rect x={27} y={36} width={56} height={4} rx={2} fill={ink} opacity={0.68} />
      <Rect x={27} y={45} width={36} height={4} rx={2} fill={ink} opacity={0.24} />
      <Rect x={12} y={58} width={88} height={14} rx={7} fill={brand.userBubble[index]} />
      <Circle cx={93} cy={65} r={5} fill={brand.accentFill[index]} />
      <Path d="M93 67.5v-5m-2 2 2-2 2 2" stroke={brand.plain[0]} strokeLinecap="round" strokeLinejoin="round" />
    </G>
  );
}

export function ThemePicker({ selected, onChange }: { selected: ThemePreference; onChange: (theme: ThemePreference) => void }) {
  const { pick } = useLocale();
  const options = [
    { value: "system", label: pick({ zh: "跟随系统", en: "System", ja: "自動" }) },
    { value: "light", label: pick({ zh: "浅色", en: "Light", ja: "ライト" }) },
    { value: "dark", label: pick({ zh: "深色", en: "Dark", ja: "ダーク" }) },
  ] as const;
  return (
    // Pulled out by the ring's room, so the pictures, not their empty rings, stand on the page margin.
    <View style={{ flexDirection: "row", gap: listLayout.gap - 2 * RING, marginHorizontal: -RING, paddingTop: 10 }} accessibilityRole="radiogroup">
      {options.map(({ value, label }) => {
        const active = selected === value;
        return (
          <Pressable key={value} accessibilityRole="radio" accessibilityState={{ checked: active }} accessibilityLabel={label}
            onPress={() => {
              if (active) return;
              haptics.selection();
              onChange(value);
            }}
            style={({ pressed }) => ({ flex: 1, minWidth: 0, gap: 8, opacity: pressed ? 0.65 : 1 })}>
            {/* The ring's room is always there, so choosing another theme moves nothing. */}
            <View pointerEvents="none" style={[styles.preview, { borderColor: active ? colors.accent : "transparent" }]}>
              <View style={styles.picture}>
                <Svg width="100%" height="100%" viewBox="0 0 112 80" preserveAspectRatio="none">
                  <Conversation dark={value === "dark"} />
                  {value === "system" ? (
                    <>
                      <Defs><ClipPath id="night"><Path d="M68 0h44v80H44Z" /></ClipPath></Defs>
                      <G clipPath="url(#night)"><Conversation dark /></G>
                    </>
                  ) : null}
                </Svg>
                {/* The picture's own edge: the light one is the card's white and the dark one the dark page's black. */}
                <View style={[StyleSheet.absoluteFill, styles.edge, { borderColor: colors.separator }]} />
              </View>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4 }}>
              {active ? <Icon sf="checkmark.circle.fill" md="check_circle" size={15} color={colors.accent} /> : null}
              <Text numberOfLines={1} style={[type.footnote, { flexShrink: 1, color: colors.label, fontWeight: "500" }]}>
                {label}
              </Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  preview: { aspectRatio: 1.36, borderWidth: 2, padding: RING - 2, borderRadius: radius.control, borderCurve: "continuous" },
  picture: { flex: 1, overflow: "hidden", borderRadius: radius.chip, borderCurve: "continuous" },
  edge: { borderWidth: 1, borderRadius: radius.chip, borderCurve: "continuous" },
});
