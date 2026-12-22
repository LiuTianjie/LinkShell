import { router } from "expo-router";
import { localText } from "@/lib/locale-text";
import type { PageAction } from "./page-header";

export const NEW_SESSION: PageAction = {
  key: "new",
  icon: { sf: "square.and.pencil", md: "edit_square" },
  // A getter so the label follows the app language each time a header reads it.
  get label() {
    return localText({ zh: "新建会话", en: "New session", ja: "新規セッション" });
  },
  onPress: () => router.push("/new"),
};
