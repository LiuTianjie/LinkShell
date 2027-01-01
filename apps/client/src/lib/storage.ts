import { openStore, readLegacy, type StringStore } from "./mmkv";

let preferences: StringStore | undefined;
const IMPORTED = "migration:preferences-v1";

function storage(): StringStore {
  if (preferences) return preferences;
  const store = openStore("preferences");
  if (!store.contains(IMPORTED)) {
    // Commit the marker last. Interrupted upgrades never replace a newer value.
    for (const [key, value] of readLegacy("preferences", "")) {
      if (key && value !== undefined && !store.contains(key)) store.set(key, value);
    }
    store.set(IMPORTED, "1");
  }
  preferences = store;
  return store;
}

export default {
  getItemSync(key: string): string | null {
    return storage().getString(key) ?? null;
  },
  setItemSync(key: string, value: string): void {
    storage().set(key, value);
  },
  removeItemSync(key: string): void {
    storage().remove(key);
  },
};
