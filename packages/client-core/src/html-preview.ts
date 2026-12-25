import { parse, type DefaultTreeAdapterTypes } from "parse5";

// Build a static document instead of passing a host file to an executable browser surface.
// No original attributes, navigation, forms, scripts, stylesheets or network requests survive.
const elements = new Set("article section main header footer aside nav div span p h1 h2 h3 h4 h5 h6 ul ol li table thead tbody tr th td blockquote strong b em i u s pre code sub sup figure figcaption details summary".split(" "));
const omitted = new Set("head script style template noscript svg math iframe object embed audio video canvas".split(" "));
const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export function staticHtmlPreview(source: string, theme?: "light" | "dark"): string {
  // Bound both parser cost and recursion for generated/minified HTML. More is available in Source or the original download.
  const max = 512 * 1024;
  let remaining = 20_000;
  function visit(node: DefaultTreeAdapterTypes.Node, depth: number): string {
    if (remaining-- <= 0 || depth > 64) return "";
    if (node.nodeName === "#text" && "value" in node) return escape(node.value);
    if (!("childNodes" in node)) return "";
    const tag = "tagName" in node ? node.tagName : "";
    if (omitted.has(tag)) return "";
    if (tag === "br" || tag === "hr") return `<${tag}>`;
    if (tag === "img" && "attrs" in node) {
      const alt = escape(node.attrs.find(a => a.name === "alt")?.value ?? "");
      const src = node.attrs.find(a => a.name === "src")?.value;
      return src && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(src) ? `<img src="${src}" alt="${alt}">` : alt;
    }
    const inner = node.childNodes.map(child => visit(child, depth + 1)).join("");
    return elements.has(tag) ? `<${tag}>${inner}</${tag}>` : inner;
  }
  const body = visit(parse(source.slice(0, max)), 0);
  const themeCss = theme === "dark"
    ? ":root{color-scheme:dark}html,body{background:#000;color:#f3f3f6}"
    : theme === "light"
      ? ":root{color-scheme:light}html,body{background:#fff;color:#101014}"
      : ":root{color-scheme:light dark}html,body{background:#fff;color:#101014}@media(prefers-color-scheme:dark){html,body{background:#000;color:#f3f3f6}}";
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${themeCss}body{font:16px/1.55 system-ui;margin:16px;overflow-wrap:anywhere}img{max-width:100%;height:auto}pre{white-space:pre-wrap}table{border-collapse:collapse}th,td{border:1px solid #8888;padding:.3em}</style>${body}`;
}
export const isHtmlPath = (path: string) => /\.html?$/i.test(path);
