import { MaterialSymbolsRounded_500Medium } from "@expo-google-fonts/material-symbols-rounded/500Medium";
import { MaterialSymbolsRounded_600SemiBold } from "@expo-google-fonts/material-symbols-rounded/600SemiBold";
import { SymbolView, type SymbolViewProps } from "expo-symbols";
import type { ColorValue, StyleProp, ViewStyle } from "react-native";
import { colors } from "@/theme/colors";

type SFSymbol = Extract<SymbolViewProps["name"], string>;
type AndroidName = Extract<SymbolViewProps["name"], { android?: unknown }>["android"];
type Weight = "regular" | "medium" | "semibold" | "bold";

export interface IconProps {
  /** SF Symbol (iOS). */
  sf: SFSymbol;
  /** Material Symbol (Android, web). */
  md: AndroidName;
  size?: number;
  color?: ColorValue;
  weight?: Weight;
  animation?: SymbolViewProps["animationSpec"];
  style?: StyleProp<ViewStyle>;
}

// Material Symbols Rounded in two weights: the lighter one stands in for regular and medium.
const ROUNDED_MEDIUM = { name: "MaterialSymbolsRounded_500Medium", font: MaterialSymbolsRounded_500Medium as number };
const ROUNDED_SEMIBOLD = { name: "MaterialSymbolsRounded_600SemiBold", font: MaterialSymbolsRounded_600SemiBold as number };

/**
 * SF Symbols on iOS, Material Symbols Rounded everywhere else. SF Symbols have one design (a
 * rounded font does not change them), so softness on iOS comes from the weight and from which
 * glyph is chosen. Medium is the resting weight: a regular symbol beside 15–17 pt text reads as
 * thinner than the text.
 */
export function Icon({ sf, md, size = 20, color = colors.label, weight = "medium", animation, style }: IconProps) {
  return (
    <SymbolView
      name={{ ios: sf, android: md, web: md }}
      size={size}
      tintColor={color}
      weight={{ ios: weight, android: weight === "semibold" || weight === "bold" ? ROUNDED_SEMIBOLD : ROUNDED_MEDIUM }}
      animationSpec={animation}
      style={[{ width: size, height: size }, style]}
      // Decorative: what it means is said by the control around it. VoiceOver read the symbol's own name ("Forward", "lock.shield").
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    />
  );
}
