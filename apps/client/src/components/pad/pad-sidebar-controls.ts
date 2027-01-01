import { StyleSheet } from "react-native";
import { colors } from "@/theme/colors";
import { radius } from "@/theme/type";

// Align the three navigation tabs with the three actions in the header.
export const sidebarControls = StyleSheet.create({
  group: { flexDirection: "row", alignItems: "center", gap: 4 },
  button: {
    width: 32,
    height: 32,
    borderRadius: radius.control,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.fill,
  },
  active: { backgroundColor: colors.accentSoft },
});
