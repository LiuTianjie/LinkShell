import { adaptiveScreen } from "@/components/adaptive-page";
import { SignInScreen } from "@/screens/account-screen";

export default adaptiveScreen(SignInScreen, { maxWidth: 460, surface: "background" });
