import type { MMKV } from "react-native-mmkv";

export type StringStore = Pick<MMKV, "getString" | "set" | "remove" | "getAllKeys" | "contains">;
type Namespace = "preferences" | "outbox" | "snapshot";
export type ReadLegacy = (group: Namespace | "views", key: string) => string[][];

// Resolve on first use so each store can retry a failed native open independently.
export function openStore(id: Namespace): StringStore {
  const { createMMKV } = require("react-native-mmkv") as typeof import("react-native-mmkv");
  return createMMKV({ id: `linkshell.${id}` });
}

export const readLegacy: ReadLegacy = (group, key) => {
  if (process.env.EXPO_OS === "web") return [];
  const { requireNativeModule } = require("expo") as typeof import("expo");
  return requireNativeModule<{ read: ReadLegacy }>("LinkLegacyStorage").read(group, key);
};
