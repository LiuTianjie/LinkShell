import { createSessionPreferences } from "@linkshell/client-core";
import Storage from "@/lib/storage";

export const sessionPreferences = createSessionPreferences({
  getItem: (key) => Storage.getItemSync(key),
  setItem: (key, value) => Storage.setItemSync(key, value),
});
