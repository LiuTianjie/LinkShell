import type { StringStore } from "../src/lib/mmkv";

export function memoryStore(): StringStore {
  const data = new Map<string, string>();
  return {
    getString: (key) => data.get(key),
    set(key, value) {
      if (typeof value !== "string") throw new Error("Expected a string");
      data.set(key, value);
    },
    remove: (key) => data.delete(key),
    contains: (key) => data.has(key),
    getAllKeys: () => [...data.keys()],
  };
}
