import {
  createCssVariablesTheme,
  createHighlighterCore,
  type HighlighterCore,
  type LanguageRegistration,
} from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

/** A run of code in one CSS variable colour; undefined means the block's default text colour. */
export interface HighlightToken {
  content: string;
  color?: string;
}

const grammarLoaders: Record<string, () => Promise<{ default: LanguageRegistration[] }>> = {
  astro: () => import("shiki/langs/astro.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  bat: () => import("shiki/langs/bat.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  clojure: () => import("shiki/langs/clojure.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  dart: () => import("shiki/langs/dart.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  dockerfile: () => import("shiki/langs/dockerfile.mjs"),
  elixir: () => import("shiki/langs/elixir.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  haskell: () => import("shiki/langs/haskell.mjs"),
  hcl: () => import("shiki/langs/hcl.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  latex: () => import("shiki/langs/latex.mjs"),
  less: () => import("shiki/langs/less.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  makefile: () => import("shiki/langs/makefile.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  mermaid: () => import("shiki/langs/mermaid.mjs"),
  nginx: () => import("shiki/langs/nginx.mjs"),
  nix: () => import("shiki/langs/nix.mjs"),
  "objective-c": () => import("shiki/langs/objective-c.mjs"),
  perl: () => import("shiki/langs/perl.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  prisma: () => import("shiki/langs/prisma.mjs"),
  proto: () => import("shiki/langs/proto.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  r: () => import("shiki/langs/r.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  sass: () => import("shiki/langs/sass.mjs"),
  scala: () => import("shiki/langs/scala.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  terraform: () => import("shiki/langs/terraform.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  vim: () => import("shiki/langs/vim.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  zig: () => import("shiki/langs/zig.mjs"),
};

const loadableGrammars = Object.keys(grammarLoaders);
const grammarSet = new Set(loadableGrammars);

const languageAliases: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  node: "javascript",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  console: "bash",
  shellscript: "bash",
  fish: "bash",
  ksh: "bash",
  py: "python",
  python3: "python",
  rb: "ruby",
  rs: "rust",
  golang: "go",
  yml: "yaml",
  md: "markdown",
  mdx: "markdown",
  mmd: "mermaid",
  kt: "kotlin",
  kts: "kotlin",
  objc: "objective-c",
  "objective-c": "objective-c",
  m: "objective-c",
  mm: "objective-c",
  cs: "csharp",
  "c#": "csharp",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  h: "c",
  docker: "dockerfile",
  containerfile: "dockerfile",
  tf: "terraform",
  tfvars: "terraform",
  ps1: "powershell",
  pwsh: "powershell",
  ps: "powershell",
  cmd: "bat",
  batch: "bat",
  htm: "html",
  xhtml: "html",
  svg: "xml",
  plist: "xml",
  xsd: "xml",
  patch: "diff",
  gql: "graphql",
  tex: "latex",
  mk: "makefile",
  make: "makefile",
  protobuf: "proto",
  conf: "ini",
  cfg: "ini",
  properties: "ini",
  env: "ini",
  json5: "jsonc",
  jsonl: "json",
  ndjson: "json",
  babelrc: "json",
  eslintrc: "jsonc",
  ex: "elixir",
  exs: "elixir",
  hs: "haskell",
  clj: "clojure",
  cljs: "clojure",
  pl: "perl",
  rmd: "r",
};

const knownFileNames: Record<string, string> = {
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  gemfile: "ruby",
  rakefile: "ruby",
  podfile: "ruby",
  brewfile: "ruby",
  "cmakelists.txt": "makefile",
  ".bashrc": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
  ".env": "ini",
  ".gitconfig": "ini",
  ".editorconfig": "ini",
};

export function grammarFor(language: string | undefined): string | undefined {
  if (!language) return undefined;
  const name = language.trim().toLowerCase();
  const resolved = languageAliases[name] ?? name;
  return grammarSet.has(resolved) ? resolved : undefined;
}

export function grammarForPath(path: string): string | undefined {
  const leaf = path.split(/[\\/]/).at(-1);
  if (!leaf) return undefined;
  const name = leaf.toLowerCase();
  if (knownFileNames[name]) return knownFileNames[name];
  if (name.startsWith("dockerfile.")) return "dockerfile";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? grammarFor(name.slice(dot + 1)) : undefined;
}

const shikiTheme = createCssVariablesTheme({
  name: "linkshell",
  variablePrefix: "--code-",
  fontStyle: false,
});
const plainColor = "var(--code-foreground)";

let highlighterPromise: Promise<HighlighterCore> | undefined;
const loadingGrammars = new Map<string, Promise<void>>();

async function ensureLanguageLoaded(language: string): Promise<HighlighterCore> {
  highlighterPromise ??= createHighlighterCore({
    themes: [shikiTheme],
    langs: [],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });
  const core = await highlighterPromise;
  if (!core.getLoadedLanguages().includes(language)) {
    let pending = loadingGrammars.get(language);
    if (!pending) {
      const loader = grammarLoaders[language];
      if (!loader) throw new Error(`Unsupported Shiki grammar: ${language}`);
      pending = loader().then((mod) => core.loadLanguage(...mod.default));
      loadingGrammars.set(language, pending);
      pending.catch(() => loadingGrammars.delete(language));
    }
    await pending;
  }
  return core;
}

export async function tokenizeInProcess(
  code: string,
  language: string,
): Promise<HighlightToken[][]> {
  const core = await ensureLanguageLoaded(language);
  const rawLines = core.codeToTokensBase(code, { lang: language, theme: "linkshell" });
  const out: HighlightToken[][] = new Array(rawLines.length);
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    out[i] = line.map((token) =>
      token.color && token.color !== plainColor
        ? { content: token.content, color: token.color }
        : { content: token.content },
    );
  }
  return out;
}
