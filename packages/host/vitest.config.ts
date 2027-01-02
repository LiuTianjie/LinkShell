import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@linkshell/wire": fileURLToPath(new URL("../wire/src/index.ts", import.meta.url)),
    },
  },
  test: {
    setupFiles: ["./test/setup-home.ts"],
    testTimeout: 15_000,
    maxWorkers: 4,
  },
});
