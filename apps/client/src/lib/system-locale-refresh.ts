import { useEffect } from "react";
import { AppState } from "react-native";
import { refreshMobileSystemLocale } from "./locale";

/**
 * Rereads the system language when the app comes back, while it follows the system: Android keeps
 * the JavaScript running when the language changes in Settings (iOS restarts the app).
 */
export function useSystemLocaleRefresh(followsSystem: boolean): void {
  useEffect(() => {
    if (!followsSystem) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refreshMobileSystemLocale();
    });
    return () => subscription.remove();
  }, [followsSystem]);
}
