#!/usr/bin/env node
// The desktop's main process ships as its compiled dist alone (scripts/package.mjs and
// apps/windows/scripts/electron.mjs copy `dist`, no node_modules), so it cannot import the
// Fusion control connection from the packages that own it. It carries copies instead, committed
// so that a bare `tsc -p tsconfig.json` still builds:
//
//   node scripts/sync-fusion-wire.mjs    write the copies again after changing a source
//
// test/fusion-wire.test.mjs fails when a copy is not what this would write.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const WIRE_IMPORT = 'from "@linkshell/wire";';

export const fusionCopies = [
  {
    source: "packages/wire/src/fusion-constants.ts",
    copy: "apps/desktop/src/main/fusion/constants.ts",
    render: (text) => text,
  },
  {
    source: "packages/host/src/fusion/wire.ts",
    copy: "apps/desktop/src/main/fusion/wire.ts",
    // The one difference: the constants come from the copy beside it.
    render(text) {
      if (text.split(WIRE_IMPORT).length !== 2) throw new Error(`${this.source} must import from @linkshell/wire exactly once`);
      return text.replace(WIRE_IMPORT, 'from "./constants.js";');
    },
  },
];

export const read = (path) => readFileSync(resolve(root, path), "utf8");

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  for (const entry of fusionCopies) writeFileSync(resolve(root, entry.copy), entry.render(read(entry.source)));
}
