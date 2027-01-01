import Storage from "expo-sqlite/kv-store";
import { Appearance } from "react-native";
import { create } from "zustand";

export type ThemePreference = "system" | "light" | "dark";
const KEY = "appearance.theme";

function loadTheme(): ThemePreference {
  try {
    const saved = Storage.getItemSync(KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch { /* Follow the system when storage is unavailable. */ }
  return "system";
}

// Restore before the navigator reads useColorScheme. Keep the choice separate
// from the effective color so a system change never overwrites a manual choice.
const initialTheme = loadTheme();
if (initialTheme !== "system") Appearance.setColorScheme(initialTheme);

export const useThemePreference = create<{
  theme: ThemePreference;
  setTheme: (theme: ThemePreference) => void;
}>((set) => ({
  theme: initialTheme,
  setTheme: (theme) => {
    Appearance.setColorScheme(theme === "system" ? "unspecified" : theme);
    set({ theme });
    try { Storage.setItemSync(KEY, theme); }
    catch { /* Keep the choice for this app run. */ }
  },
}));
