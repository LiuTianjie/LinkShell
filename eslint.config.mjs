import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

// Which way the workspaces depend on each other. wire stands alone; host, gateway and client-core build on
// wire and nothing else; the CLI on those four; no package reaches into apps/; the phone app and the desktop
// workspace do not import each other. Sources only: the end-to-end tests start a host, a gateway and a client
// together on purpose. What is not an import is not seen here: the host finding @linkshell/mac's archive, the
// gateway's build copying apps/desktop-ui.
const PACKAGE_NAMES = { wire: "@linkshell/wire", host: "@linkshell/host", gateway: "@linkshell/gateway", "client-core": "@linkshell/client-core", cli: "linkshell-cli" };

/** Matches an import of one of `packages` (directory names) or of anything in apps/, by package name or by path. */
function packagesAndApps(packages) {
  const byName = packages.map((directory) => PACKAGE_NAMES[directory]).join("|");
  const byPath = packages.join("|");
  return [
    ...(packages.length > 0 ? [`^(?:${byName})(?:/|$)`, `^(?:\\.\\./)+(?:packages/)?(?:${byPath})/(?:src|dist)/`] : []),
    "^@linkshell/(?:client|desktop|desktop-ui|mac|windows)(?:/|$)",
    "^(?:\\.\\./)+apps/",
  ].join("|");
}

function restrictImports(files, pattern, message) {
  return {
    files,
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ regex: pattern, message }] }],
      // import() is an expression, which the rule above does not read. A selector's regex cannot hold a slash.
      "no-restricted-syntax": ["error", { selector: `ImportExpression[source.value=/${pattern.replaceAll("/", "\\x2F")}/]`, message }],
    },
  };
}

// One configuration for the whole workspace. TypeScript already catches what the compiler can; this is for
// what it lets through: promises nobody waits for, hooks that miss a dependency, code left unused.
export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "packages/gateway/web-client/**",
      "**/build/**",
      "artifacts/**",
      "tmp/**",
      "temp/**",
      ".claude/worktrees/**",
      "**/.expo/**",
      "apps/client/ios/**",
      "apps/client/android/**",
      "apps/client/modules/*/ios/**",
      "apps/client/modules/*/android/**",
      "apps/mac/**",
      "docs/**",
      "promo/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      // An unused argument is often part of a signature; a leading underscore says it is deliberate.
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
      // `catch {}` is how the code says "this may fail and that is fine", usually with the reason beside it.
      "no-empty": ["error", { allowEmptyCatch: true }],
      // Cases that share a result are listed one under another, sometimes with a comment between them.
      "no-fallthrough": ["error", { allowEmptyCase: true }],
      // Two things that refer to each other: one has to be named before it exists.
      "prefer-const": ["error", { ignoreReadBeforeAssign: true }],
    },
  },
  {
    // The rules that need types: the ones that find real bugs in asynchronous code.
    // Sources only: tests and scripts are outside the packages' tsconfig projects.
    files: ["packages/*/src/**/*.ts", "apps/client/src/**/*.{ts,tsx}", "apps/desktop/src/**/*.ts", "apps/desktop-ui/src/**/*.{ts,tsx}"],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: false }],
      "@typescript-eslint/await-thenable": "error",
    },
  },
  {
    files: ["apps/client/src/**/*.{ts,tsx}", "apps/desktop-ui/src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
      // How React Native takes an image, and how a development-only module stays out of release bundles.
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  {
    files: ["apps/desktop-ui/**/*.{ts,tsx,js}"],
    languageOptions: { globals: globals.browser },
  },
  restrictImports(
    ["packages/wire/src/**/*.ts"],
    packagesAndApps(["host", "gateway", "client-core", "cli"]),
    "@linkshell/wire depends on no other workspace: everything else is built on it.",
  ),
  restrictImports(
    ["packages/host/src/**/*.ts"],
    packagesAndApps(["gateway", "client-core", "cli"]),
    "@linkshell/host may import @linkshell/wire only.",
  ),
  restrictImports(
    ["packages/gateway/src/**/*.ts"],
    packagesAndApps(["host", "client-core", "cli"]),
    "@linkshell/gateway may import @linkshell/wire only.",
  ),
  restrictImports(
    ["packages/client-core/src/**/*.ts"],
    packagesAndApps(["host", "gateway", "cli"]),
    "@linkshell/client-core may import @linkshell/wire only.",
  ),
  restrictImports(["packages/cli/src/**/*.ts"], packagesAndApps([]), "A package does not import from apps/."),
  restrictImports(
    ["apps/client/src/**/*.{ts,tsx}", "apps/client/modules/**/*.{ts,tsx}"],
    "^@linkshell/desktop-ui(?:/|$)|^(?:\\.\\./)+(?:apps/)?desktop-ui/",
    "The phone app and the desktop workspace do not import each other: what both need belongs in @linkshell/client-core.",
  ),
  restrictImports(
    ["apps/desktop-ui/src/**/*.{ts,tsx}"],
    // The theme is the exception: one set of brand colours and marks for every surface, kept in the app.
    "^@linkshell/client(?:/|$)|^(?:\\.\\./)+(?:apps/)?client/(?!src/theme/)",
    "The desktop workspace imports nothing from the phone app but its theme (apps/client/src/theme): what both need belongs in @linkshell/client-core.",
  ),
  {
    files: ["**/*.cjs", "apps/client/*.js", "apps/client/plugins/**/*.js"],
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
);
