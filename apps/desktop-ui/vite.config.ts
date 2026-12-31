import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";
import { fileURLToPath } from "node:url";

/**
 * The workspace renders what agents write, so only its own scripts run: no inline or evaluated code,
 * no plugins, no `<base>`. Pages agents make run in `widget-frame.html`, which has its own sandbox.
 * Connections stay open because gateways are the user's choice. Added to the built page only: the
 * development server needs inline scripts.
 */
const CONTENT_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: http: https:",
  "font-src 'self' data:",
  "media-src 'self' data: blob: https:",
  "connect-src 'self' data: blob: http: https: ws: wss:",
  "worker-src 'self' blob:",
  "frame-src 'self' data: blob: http://localhost:* http://127.0.0.1:* https: linkshell-app:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

function contentPolicy(): Plugin {
  return {
    name: "linkshell-content-policy",
    apply: "build",
    transformIndexHtml(html, context) {
      if (!context.filename.endsWith("index.html")) return html;
      return [{ tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: CONTENT_POLICY }, injectTo: "head-prepend" }];
    },
  };
}

export default defineConfig({
  plugins: [tailwindcss(), contentPolicy()],
  worker: {
    format: "es",
  },
  build: {
    target: ["es2022", "chrome120", "safari17.4", "firefox128"],
    rollupOptions: {
      // The workspace, and Fusion's hidden page (docs/v2/fusion.md §8.1).
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        fusion: fileURLToPath(new URL("./fusion.html", import.meta.url)),
      },
      output: {
        manualChunks(id) {
          if (id.includes("/@xterm/")) return "terminal";
          // Shiki stays unbundled here: its grammars load on demand (core/shiki-grammars.ts), and a chunk
          // rule would put all of them in one file the first screen waits for.
          if (
            /node_modules.*(katex|remark-math|rehype-katex|micromark-extension-math|mdast-util-math)/.test(
              id,
            )
          ) {
            return "math";
          }
          if (
            /node_modules.*(remark-|rehype-|micromark|mdast-|hast-|react-markdown|unified)/.test(
              id,
            )
          ) {
            return "markdown";
          }
        },
      },
    },
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      "@linkshell/wire": fileURLToPath(
        new URL("../../packages/wire/src/index.ts", import.meta.url),
      ),
      "@linkshell/client-core": fileURLToPath(
        new URL("../../packages/client-core/src/index.ts", import.meta.url),
      ),
    },
  },
});
