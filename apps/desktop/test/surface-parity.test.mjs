import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

test("Windows and macOS cold-start ground, loading shell, and titleBarOverlay match tokens.css", () => {
  const mainSource = readFileSync(resolve(here, "../src/main/main.ts"), "utf8");
  const tokensCss = readFileSync(resolve(here, "../../desktop-ui/src/styles/tokens.css"), "utf8");

  assert.match(tokensCss, /--ls-ground:\s*light-dark\(#ebe9e2,\s*#10100f\)/);
  assert.match(
    mainSource,
    /const ground = \(\) => \(nativeTheme\.shouldUseDarkColors \? "#10100f" : "#ebe9e2"\);/,
  );
  assert.match(
    mainSource,
    /const overlay = \(focused = true\) => \(\{\s*color: "#00000000",\s*symbolColor: focused\s*\?\s*\(nativeTheme\.shouldUseDarkColors \? "#f2f0ea" : "#1a1918"\)\s*:\s*\(nativeTheme\.shouldUseDarkColors \? "#98958c" : "#64615b"\),\s*height: TOOLBAR,\s*\}\);/,
  );
  assert.match(mainSource, /setTitleBarOverlay\(overlay\(true\)\)/);
  assert.match(mainSource, /setTitleBarOverlay\(overlay\(false\)\)/);
  assert.match(mainSource, /const TOOLBAR = 38;/);
  assert.match(tokensCss, /--chrome-h:\s*38px;/);
  assert.match(mainSource, /<meta name="color-scheme" content="light dark">/);
  assert.match(mainSource, /background:light-dark\(#ebe9e2,#10100f\)/);
  assert.doesNotMatch(mainSource, /background:light-dark\(#f2f3f6,#090a0c\)/);
  assert.match(mainSource, /vibrancy: "sidebar"/);
  assert.match(mainSource, /send\("linkshell-desktop-focus", \{ focused: true \}\)/);
  assert.match(mainSource, /send\("linkshell-desktop-focus", \{ focused: false \}\)/);
  assert.match(mainSource, /nativeTheme\.on\("updated",\s*updateWindowSurface\)/);
});
