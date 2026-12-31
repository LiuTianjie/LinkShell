// Styles live next to their components; tests that check a rule read them back by module.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src");

const MODULES = {
  tokens: ["styles/tokens.css"],
  global: ["styles/base.css", "styles/shared.css"],
  primitives: ["primitives", "icons"],
  shell: ["features/shell", "features/agents"],
  session: ["features/session"],
  inspector: ["features/inspector"],
  // xterm's own stylesheet has to be overridden with !important, so it is read apart.
  terminal: ["features/inspector/terminal.css"],
  remote: ["features/remote"],
  system: ["features/system"],
} as const;

export type StyleModule = keyof typeof MODULES;

export const ALL_MODULES = Object.keys(MODULES) as StyleModule[];

function cssUnder(path: string): string[] {
  if (path.endsWith(".css")) return existsSync(path) ? [path] : [];
  return readdirSync(path, { withFileTypes: true })
    .flatMap((entry) => {
      const child = join(path, entry.name);
      if (entry.isDirectory()) return cssUnder(child);
      // CSS modules are scoped to their component; the global rules are what these tests look at.
      return child.endsWith(".css") && !child.endsWith(".module.css") && entry.name !== "terminal.css" ? [child] : [];
    })
    .sort();
}

/** Every stylesheet of the given modules, named relative to `src/`. */
export function styleFiles(...modules: StyleModule[]): Array<{ file: string; css: string }> {
  return modules
    .flatMap((module) => MODULES[module].flatMap((path) => cssUnder(join(SRC, path))))
    .map((path) => ({ file: relative(SRC, path).split(sep).join("/"), css: readFileSync(path, "utf8") }));
}

export function readStyles(...modules: StyleModule[]): string {
  return styleFiles(...modules)
    .map(({ css }) => css)
    .join("\n");
}
