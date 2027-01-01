import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { adaptiveScreen, usePageInsets } from "@/components/adaptive-page";
import { DictationSettings } from "@/components/dictation-settings";
import { useAccount } from "@/lib/account";

function DictationScreen() {
  const insets = usePageInsets();
  const owner = useAccount((state) => state.session?.userId);
  return (
    <KeyboardAwareScrollView keyboardShouldPersistTaps="handled" bottomOffset={24}
      contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: Math.max(24, insets.bottom) + 20 }}>
      <DictationSettings key={owner ?? "local"} />
    </KeyboardAwareScrollView>
  );
}

export default adaptiveScreen(DictationScreen, { maxWidth: 680, surface: "background" });
