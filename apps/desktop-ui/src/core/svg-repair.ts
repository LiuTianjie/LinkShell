const SVG_DATA_URI = /^data:image\/svg\+xml(?:;charset=[^;,]+)?;base64,/i;
const SVG_NS = "http://www.w3.org/2000/svg";

function decodeBase64Utf8(data: string): string {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * An SVG shown through `<img>` has to be strict XML: one that an agent wrote by hand often is
 * not (no `xmlns` on the root, a bare `&` or `&nbsp;` in a label, blank lines before the XML
 * declaration, an unclosed tag), and the image then fails with nothing to say why. The HTML
 * parser reads inline SVG leniently, so what it understood is written back as well-formed XML.
 * A file that already parses is returned untouched; one with no `<svg>` in it stays as it is.
 */
export function repairSvgDataUri(dataUri: string): string {
  const match = SVG_DATA_URI.exec(dataUri);
  if (!match || typeof DOMParser === "undefined" || typeof XMLSerializer === "undefined") {
    return dataUri;
  }
  let source: string;
  try {
    source = decodeBase64Utf8(dataUri.slice(match[0].length));
  } catch {
    return dataUri;
  }
  try {
    const strict = new DOMParser().parseFromString(source, "image/svg+xml");
    const root = strict.documentElement;
    if (
      root &&
      root.localName === "svg" &&
      root.namespaceURI === SVG_NS &&
      !strict.getElementsByTagName("parsererror").length
    ) {
      return dataUri;
    }
  } catch {
    // Fall through to the lenient reading.
  }
  try {
    const lenient = new DOMParser().parseFromString(source, "text/html");
    const svg = lenient.querySelector("svg");
    if (!svg) return dataUri;
    const xml = new XMLSerializer().serializeToString(svg);
    return `data:image/svg+xml;base64,${encodeBase64Utf8(xml)}`;
  } catch {
    return dataUri;
  }
}
