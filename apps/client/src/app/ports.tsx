import { useColorScheme, View } from "react-native";
import { useOverlapInsets } from "@/lib/use-overlap-insets";
import { PortsScreen } from "@/screens/ports-screen";
import { colors } from "@/theme/colors";

// `fitToContents` form sheets must not wrap children in a `flex: 1` AdaptivePage container.
export default function PortsRoute() {
  useColorScheme();
  const side = useOverlapInsets();
  return (
    <View style={{ backgroundColor: colors.sheet, paddingLeft: side.left, paddingRight: side.right }}>
      {side.probe}
      <View style={{ width: "100%", maxWidth: 680, alignSelf: "center" }}>
        <PortsScreen />
      </View>
    </View>
  );
}
