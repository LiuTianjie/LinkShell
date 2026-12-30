import { Alert, Pressable } from "react-native";
import { Text } from "@/components/fixed-text";
import Svg, { Circle } from "react-native-svg";
import { compactNumber } from "@/lib/format";
import { useLocale } from "@/lib/locale";
import brandColors from "@/theme/brand-colors.json";
import { palette } from "@/theme/colors";
import { type } from "@/theme/type";
import { useColorScheme } from "react-native";

/** How full the context window is, as a small ring. */
export function UsageRing({ used, window }: { used?: number; window?: number }) {
  const dark = useColorScheme() === "dark";
  const { pick } = useLocale();
  if (!used || !window) return null;
  const ratio = Math.min(1, used / window);
  const size = 15;
  const stroke = 2.2;
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;
  // Red only when it is about to run out; short of that it is a reading, not a state, so grey.
  const color = ratio > 0.85 ? brandColors.danger[dark ? 1 : 0] : dark ? palette.dark.secondaryLabel : palette.light.secondaryLabel;
  return (
    // A gauge with its number, so it never reads as a loading spinner.
    <Pressable
      hitSlop={8}
      style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", flexShrink: 0, minWidth: 44, minHeight: 36, paddingHorizontal: 4, gap: 4 }}
      accessibilityRole="button"
      accessibilityLabel={pick({ zh: `上下文已用 ${Math.round(ratio * 100)}%`, en: `Context ${Math.round(ratio * 100)}% used`, ja: `コンテキスト使用率 ${Math.round(ratio * 100)}%` })}
      onPress={() =>
        Alert.alert(
          pick({ zh: `上下文已用 ${Math.round(ratio * 100)}%`, en: `Context ${Math.round(ratio * 100)}% used`, ja: `コンテキスト使用率 ${Math.round(ratio * 100)}%` }),
          pick({ zh: `${compactNumber(used)} / ${compactNumber(window)} Token。快满时 Agent 会自动压缩较早的内容。`, en: `${compactNumber(used)} / ${compactNumber(window)} tokens. When it's nearly full, the Agent compacts earlier content automatically.`, ja: `${compactNumber(used)} / ${compactNumber(window)} トークン。上限が近づくとエージェントが古い内容を自動で圧縮します。` }),
        )
      }
    >
      <Svg width={size} height={size}>
        <Circle cx={size / 2} cy={size / 2} r={r} stroke={(dark ? palette.dark : palette.light).track} strokeWidth={stroke} fill="none" />
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          stroke={color}
          strokeWidth={stroke}
          fill="none"
          strokeDasharray={`${circumference * ratio} ${circumference}`}
          strokeLinecap="round"
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </Svg>
      <Text numberOfLines={1} style={[type.caption, { fontWeight: "600", fontVariant: ["tabular-nums"], color }]}>{Math.round(ratio * 100)}%</Text>
    </Pressable>
  );
}
