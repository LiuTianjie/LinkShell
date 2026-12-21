import { adaptiveScreen } from "@/components/adaptive-page";
import { DiveSettingsScreen } from "@/screens/dive-settings-screen";

export default adaptiveScreen(DiveSettingsScreen, { maxWidth: 680, surface: "sheet" });
