/** Plain messages and native Markdown share detection, but keep their original typography. */
interface ChatLink {
  start: number;
  end: number;
  url: string;
}

const ADDRESS = /^(?:(?:https?|file|vscode(?:-insiders)?|cursor|zed|windsurf|sidecar):\/\/|(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+|www\.|(?:mailto|tel):)/i;
const FILE = /^[^\s<>"'|`]+\.(?:[a-z][a-z0-9]{0,9})(?:#L\d+(?:C\d+)?(?:-L?\d+)?|:\d+(?::\d+)?(?:-\d+)?)?$/i;
const COMMON_FILE = /\.(?:mdx?|tsx?|jsx?|py|rs|swift|kt|java|go|json|ya?ml|toml|html?|css|sh|txt|log|pdf|png|jpe?g|gif|webp|svg|csv|zip|mp4|mov|docx?|xlsx?|pptx?)$/i;
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const TOKEN = /(?:^|[\s（(「『【，。；：、"'<>*])([^\s<>"'`|，。；！？、（：【「）】」』]+)/g;

function isAddress(value: string): boolean {
  if (ADDRESS.test(value) || EMAIL.test(value)) return true;
  return FILE.test(value) && (/[\\/]|#L\d|:\d/i.test(value) || COMMON_FILE.test(value));
}

function proseLinks(text: string, offset: number, links: ChatLink[]) {
  for (const match of text.matchAll(TOKEN)) {
    let url = match[1]!.replace(/[.,;:!?*]+$/, "");
    // Keep balanced parentheses in URLs such as a Wikipedia article.
    if (url.endsWith(")")) {
      const extra = (url.match(/\)/g)?.length ?? 0) - (url.match(/\(/g)?.length ?? 0);
      if (extra > 0) url = url.slice(0, -extra);
    }
    // Chinese prose often runs directly into a URL without a space.
    const scheme = url.search(/(?:https?|file):\/\//i);
    if (scheme > 0 && !ADDRESS.test(url)) url = url.slice(scheme);
    if (!isAddress(url)) continue;
    const start = offset + match.index! + match[0].indexOf(url);
    links.push({ start, end: start + url.length, url });
  }
}

// Keep existing Markdown destinations, link labels and code intact. Only a whole inline
// code span that names one address is actionable. Never rewrite a command or code block.
const SPAN = /!?(?:\[[^\]\n]*\])(?:\((?:[^()\n]|\([^()\n]*\))*\)|\[[^\]\n]*\])|<[^>\n]+>|(`+)(.*?)\1/g;
export function chatLinks(text: string, markdown = false): ChatLink[] {
  const links: ChatLink[] = [];
  let offset = 0;
  let fence = "";
  for (const line of text.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) fence = marker;
    else if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
    } else if (!markdown || !/^(?: {4}|\t| {0,3}\[[^\]]+\]:)/.test(line)) {
      let cursor = 0;
      for (const span of line.matchAll(SPAN)) {
        const start = span.index!;
        proseLinks(line.slice(cursor, start), offset + cursor, links);
        const raw = span[0];
        cursor = start + raw.length;
        if (span[1]) {
          if (isAddress(span[2]!)) links.push({ start: offset + start, end: offset + cursor, url: span[2]! });
        } else if (!markdown) {
          const url = raw.startsWith("<") ? raw.slice(1, -1) : raw.match(/\]\((.+)\)$/)?.[1];
          if (url && (!raw.startsWith("<") || isAddress(url))) {
            links.push({ start: offset + start, end: offset + cursor, url: url.replace(/^<(.+)>$/, "$1") });
          }
        }
      }
      proseLinks(line.slice(cursor), offset + cursor, links);
    }
    offset += line.length + 1;
  }
  for (const link of links) {
    if (EMAIL.test(link.url)) link.url = `mailto:${link.url}`;
  }
  return links;
}

export function linkChatMarkdown(text: string): string {
  const links = chatLinks(text, true);
  if (!links.length) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const { start, end, url } of links) {
    const label = text.slice(start, end);
    const escaped = label.startsWith("`") ? label : label.replace(/([\\[\]*_])/g, "\\$1");
    parts.push(text.slice(cursor, start), `[${escaped}](<${url.replace(/\\/g, "%5C")}>)`);
    cursor = end;
  }
  return parts.join("") + text.slice(cursor);
}
