import { parse, type DefaultTreeAdapterTypes } from "parse5";

// Build a static document instead of passing a host file to an executable browser surface.
// No navigation, forms, scripts, external stylesheets or network requests survive.
const elements = new Set("article section main header footer aside nav div span p h1 h2 h3 h4 h5 h6 ul ol li table thead tbody tr th td blockquote strong b em i u s pre code sub sup figure figcaption details summary".split(" "));
const omitted = new Set("head script style template noscript svg math iframe object embed audio video canvas".split(" "));
const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// A Claude option can be a styled mockup. Keep only non-interactive box and
// typography properties with literal values. File previews use the separate sandboxed document builder.
const optionStyle = /^(?:color|background(?:-color)?|border(?:-(?:radius|color|style|width|top|right|bottom|left))?|margin(?:-(?:top|right|bottom|left))?|padding(?:-(?:top|right|bottom|left))?|gap|font-(?:size|weight|style|family)|text-align|line-height|display|flex(?:-direction|-wrap)?|justify-content|align-items|width|height|max-width|min-height)$/i;
function mockupStyle(raw: string) {
  const style: string[] = [];
  for (const declaration of raw.split(";")) {
    const [key, value, ...rest] = declaration.split(":").map(part => part.trim());
    if (!key || !value || rest.length || !optionStyle.test(key)) continue;
    if (/^[\w\s#%.,-]{1,96}$/.test(value) || /^rgba?\([\d\s,%.]{1,52}\)$/i.test(value)) style.push(`${key}:${value}`);
  }
  return style.length ? ` style="${escape(style.join(";"))}"` : "";
}

export function staticHtmlPreview(source: string, theme?: "light" | "dark"): string {
  return renderStaticHtml(source, theme, false);
}

function renderStaticHtml(source: string, theme: "light" | "dark" | undefined, option: boolean): string {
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
    if (!elements.has(tag)) return inner;
    const style = option && "attrs" in node ? node.attrs.find(a => a.name === "style")?.value : undefined;
    return `<${tag}${style ? mockupStyle(style) : ""}>${inner}</${tag}>`;
  }
  const body = visit(parse(source.slice(0, max)), 0);
  const themeCss = theme === "dark"
    ? ":root{color-scheme:dark}html,body{background:#000;color:#f3f3f6}"
    : theme === "light"
      ? ":root{color-scheme:light}html,body{background:#fff;color:#101014}"
      : ":root{color-scheme:light dark}html,body{background:#fff;color:#101014}@media(prefers-color-scheme:dark){html,body{background:#000;color:#f3f3f6}}";
  const optionCss = option
    ? "html,body{background:transparent}body{margin:0;font:14px/1.45 system-ui;display:flow-root}body>div:only-child{box-sizing:border-box;max-width:100%}p{margin-block:6px}body>div>:last-child{margin-block-end:0}"
    : "";
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${themeCss}body{font:16px/1.55 system-ui;margin:16px;overflow-wrap:anywhere}img{max-width:100%;height:auto}pre{white-space:pre-wrap}table{border-collapse:collapse}th,td{border:1px solid #8888;padding:.3em}${optionCss}</style>${body}`;
}
/** ASCII layouts must preserve indentation. Only complete mockup fragments
 * are treated as HTML, and only after the user expands an option. */
export function questionPreview(source: string, theme: "light" | "dark") {
  if (/^\s*<div(?:\s|>)/i.test(source) && /<\/div>\s*$/i.test(source)) {
    return { html: renderStaticHtml(source, theme, true) };
  }
  return { text: source.replace(/^\s*\x60{3}[^\n]*\n([\s\S]*)\n\x60{3}\s*$/, "$1") };
}

export const isHtmlPath = (path: string) => /\.html?$/i.test(path);
