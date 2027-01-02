import { adaptiveScreen } from "@/components/adaptive-page";
import { DesktopUnlockScreen } from "@/screens/desktop-unlock-screen";

export default adaptiveScreen(DesktopUnlockScreen, { maxWidth: 600, surface: "sheet" });
