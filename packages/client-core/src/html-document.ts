import { toBase64 } from "@linkshell/wire";
import { defaultTreeAdapter as tree, parse, serialize, type DefaultTreeAdapterTypes as Dom } from "parse5";
import { downloadFile } from "./file-download.js";
import { parentDirectory, parseFileLink } from "./file-links.js";
import { appendFileChunk, type FileReadResult } from "./file-preview.js";
import type { HostLink } from "./host-link.js";
import { staticHtmlPreview } from "./html-preview.js";

export interface HtmlDocument {
  html: string;
  incomplete: boolean;
  scripted: boolean;
}

const MIB = 1024 * 1024;
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
const OMIT = new Set("base script iframe frame frameset object embed applet portal template noscript xmp plaintext noembed noframes foreignobject animate set animatemotion animatetransform".split(" "));
const IMAGE = /\.(?:png|jpe?g|gif|svg|webp|heic|avif|bmp|ico)$/i;
const FONT = /\.(woff2?|ttf|otf)$/i;
const CSS_REF = /\/\*[\s\S]*?\*\/|@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s);]+))\s*\)?([^;]*);|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;

function inside(path: string, root: string) {
  const clean = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
  return !!root && clean(path).startsWith(clean(root) + "/");
}

function resolveAsset(ref: string, dir: string, root: string) {
  if (!dir || !root || /^(?:[\\/]{2}|[a-z][\w+.-]*:(?![\\/]))/i.test(ref)) return;
  const path = parseFileLink(ref, dir)?.path;
  if (path && inside(path, root)) return path;
  // A leading slash in a web project often means the root of the served project.
  if (ref.startsWith("/")) {
    const relative = parseFileLink("." + ref, root)?.path;
    if (relative && inside(relative, root)) return relative;
  }
  return undefined;
}

/** Build an inert, self-contained document. Only a user-opened preview can request assets.
 * Never grant the renderer direct filesystem access or the authenticated host connection. */
export async function buildHtmlDocument(options: {
  link?: Pick<HostLink, "call">;
  file?: FileReadResult;
  source?: string;
  cwd?: string;
  signal?: AbortSignal;
}): Promise<HtmlDocument> {
  const { link, file, signal, cwd } = options;
  const directory = file ? parentDirectory(file.path) : cwd ?? "";
  const root = cwd && (!file || inside(file.path, cwd)) ? cwd : directory;
  const cache = new Map<string, string>();
  let remaining = 32 * MIB;
  let incomplete = false;
  let scripted = false;
  const check = () => { if (signal?.aborted) throw new Error("aborted"); };

  async function textOf(first: FileReadResult, limit: number) {
    let part = first;
    if (part.kind !== "text" || part.size > limit) throw new Error("preview size");
    while (part.truncated) {
      check();
      if (!link || part.nextOffset === undefined) throw new Error("incomplete");
      const next = await link.call("fs.read", { path: part.path, offset: part.nextOffset, maxBytes: MIB });
      part = appendFileChunk(part, next, part.nextOffset);
    }
    return part.text ?? "";
  }

  async function readAsset(path: string) {
    check();
    const cached = cache.get(path);
    if (cached !== undefined) return cached;
    if (!link || cache.size >= 128 || remaining <= 0) throw new Error("asset budget");
    cache.set(path, "");
    let value: string;
    const font = FONT.exec(path);
    if (font) {
      const chunks: Uint8Array[] = [];
      await downloadFile(link, path, bytes => { chunks.push(bytes); }, { signal, maxBytes: Math.min(4 * MIB, remaining) });
      const bytes = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0));
      let pos = 0;
      for (const chunk of chunks) { bytes.set(chunk, pos); pos += chunk.length; }
      value = `data:font/${font[1]!.toLowerCase()};base64,${toBase64(bytes)}`;
    } else {
      const result = await link.call("fs.read", { path, maxBytes: MIB });
      if (/\.css$/i.test(path)) value = await textOf(result, Math.min(2 * MIB, remaining));
      else if (result.kind === "image" && result.data && /^image\/[\w.+-]+$/.test(result.mimeType ?? "")) {
        value = `data:${result.mimeType};base64,${result.data}`;
      } else throw new Error("unsupported asset");
    }
    if (value.length > remaining) throw new Error("asset budget");
    remaining -= value.length;
    cache.set(path, value);
    return value;
  }

  let expanded = 0;
  async function asset(raw: string, dir: string, sheet = false) {
    const ref = raw.trim();
    if (!sheet && /^(?:#|data:(?:image|font)\/)/i.test(ref)) return ref;
    const path = resolveAsset(ref, dir, root);
    if (path && (sheet ? /\.css$/i.test(path) : IMAGE.test(path) || FONT.test(path))) {
      try {
        const value = await readAsset(path);
        expanded += value.length;
        if (value && expanded <= 48 * MIB) return value;
      } catch { check(); }
    }
    incomplete = true;
    return "";
  }

  async function stylesheet(raw: string, dir: string, parents: string[] = []): Promise<string> {
    const path = resolveAsset(raw.trim(), dir, root);
    if (!path || parents.includes(path) || parents.length >= 8) {
      incomplete = true;
      return "";
    }
    const source = await asset(raw, dir, true);
    return css(source, parentDirectory(path), [...parents, path]);
  }

  async function css(source: string, dir: string, parents: string[] = []) {
    const parts: string[] = [];
    let cursor = 0;
    for (const match of source.matchAll(CSS_REF)) {
      if (match[0].startsWith("/*")) continue;
      parts.push(source.slice(cursor, match.index));
      const imported = match[1] ?? match[2] ?? match[3];
      if (imported) {
        const rules = await stylesheet(imported, dir, parents);
        const media = match[4]?.trim();
        parts.push(media ? `@media ${media}{${rules}}` : rules);
      } else {
        const data = await asset(match[5] ?? match[6] ?? match[7] ?? "", dir);
        parts.push(`url("${data.replace(/"/g, "%22")}")`);
      }
      cursor = match.index! + match[0].length;
    }
    parts.push(source.slice(cursor));
    return parts.join("");
  }

  let nodes = 0;
  async function visit(parent: Dom.ParentNode, depth: number): Promise<void> {
    check();
    const children: Dom.ChildNode[] = [];
    for (const node of parent.childNodes) {
      if (++nodes > 60_000 || depth > 96) { incomplete = true; break; }
      if (!("tagName" in node)) {
        if ("value" in node) children.push(node);
        continue;
      }
      const tag = node.tagName.toLowerCase();
      const attr = (key: string) => node.attrs.find(a => a.name === key)?.value;
      if (tag === "script" && !/(json|template)/i.test(attr("type") ?? "")) scripted = true;
      if (OMIT.has(tag) || (tag === "meta" && attr("name")?.toLowerCase() !== "viewport")) continue;
      if (tag === "link" || tag === "style") {
        if (tag === "link" && !attr("rel")?.toLowerCase().split(/\s+/).includes("stylesheet")) continue;
        const rules = tag === "link"
          ? await stylesheet(attr("href") ?? "", directory)
          : await css(node.childNodes.map(n => "value" in n ? n.value : "").join(""), directory);
        node.tagName = node.nodeName = "style";
        node.attrs = node.attrs.filter(a => ["media", "id", "class"].includes(a.name));
        node.childNodes = [];
        tree.insertText(node, rules.replace(/<\/style/gi, "<\\/style"));
        children.push(node);
        continue;
      }
      const attrs: Dom.Element["attrs"] = [];
      for (const a of node.attrs) {
        const key = a.name.toLowerCase();
        if (/^(on|action$|formaction$|srcdoc$|ping$|target$|autofocus$|autoplay$|nonce$|integrity$|background$|manifest$|download$)/.test(key)) continue;
        if (key === "style") a.value = await css(a.value, directory);
        if (key === "srcset") {
          const candidates: string[] = [];
          // Data URLs contain a comma of their own. Only split between candidates.
          for (const entry of a.value.matchAll(/(?:^|,)\s*(data:[^,\s]+,[^,\s]+|[^,\s]+)(?:\s+([\d.]+[wx]))?/gi)) {
            const [, url, descriptor] = entry;
            if (!url) continue;
            const data = await asset(url, directory);
            if (data) candidates.push(descriptor ? `${data} ${descriptor}` : data);
          }
          if (!candidates.length) continue;
          a.value = candidates.join(", ");
        }
        if (key === "href" && tag !== "image") {
          if (!a.value.startsWith("#")) continue;
        } else if (key === "src" || key === "poster" || key === "href") {
          if (!["img", "image", "source", "video", "input"].includes(tag)) continue;
          a.value = await asset(a.value, directory);
          if (!a.value) continue;
        }
        attrs.push(a);
      }
      node.attrs = attrs;
      if (node.childNodes.length) await visit(node, depth + 1);
      children.push(node);
    }
    parent.childNodes = children;
  }

  let source = file?.text ?? options.source ?? "";
  try {
    if (file?.truncated) {
      try { source = await textOf(file, 8 * MIB); }
      catch { check(); incomplete = true; }
    }
    const doc = parse(source);
    await visit(doc, 0);
    const html = doc.childNodes.find(n => "tagName" in n && n.tagName === "html") as Dom.Element;
    const head = html.childNodes.find(n => "tagName" in n && n.tagName === "head") as Dom.Element;
    const viewport = head.childNodes.some(n => "tagName" in n && n.tagName === "meta");
    head.childNodes.unshift(tree.createElement("meta", head.namespaceURI, [
      { name: "http-equiv", value: "Content-Security-Policy" }, { name: "content", value: CSP },
    ]));
    if (!viewport) head.childNodes.push(tree.createElement("meta", head.namespaceURI, [
      { name: "name", value: "viewport" }, { name: "content", value: "width=device-width, initial-scale=1" },
    ]));
    return { html: "<!doctype html>" + serialize(doc), incomplete, scripted };
  } catch {
    check();
    return { html: staticHtmlPreview(source), incomplete: true, scripted };
  }
}
