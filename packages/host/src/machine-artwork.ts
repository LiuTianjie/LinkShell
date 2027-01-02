import { execFile } from "node:child_process";
import { encodeImage } from "./image-worker.js";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

// NSImageNameComputer is AppKit's icon for *this* Mac. No permission prompt, screen
// capture, asset catalog scraping, user files or vendor images shipped in the app.
const render = `ObjC.import('AppKit'); function run() {
  const image = $.NSImage.imageNamed($.NSImageNameComputer), size = 768;
  const bitmap = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, size, size, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  const context = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap);
  $.NSGraphicsContext.saveGraphicsState; $.NSGraphicsContext.setCurrentContext(context);
  image.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, size, size), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1);
  $.NSGraphicsContext.restoreGraphicsState;
  return ObjC.unwrap(bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary).base64EncodedStringWithOptions(0));
}`;

interface Artwork { id: string; webp: string }

// The icon is a fact of the machine: rendered once (osascript + an image encode, about half a second) and kept in
// the home, keyed by the product it was rendered for, instead of redone at every start.
let cacheFile: string | undefined;
export function useArtworkCache(home: string): void { cacheFile = join(home, "machine-artwork.json"); }

async function render_(): Promise<Artwork | undefined> {
  const { stdout } = await promisify(execFile)("/usr/bin/osascript", ["-l", "JavaScript", "-e", render], { timeout: 2500, maxBuffer: 2 * 1024 * 1024 });
  const bytes = (await encodeImage({ op: "artwork", input: Buffer.from(stdout.trim(), "base64") }, 20_000)).data;
  if (!bytes.length || bytes.length > 180_000) return undefined;
  return { id: createHash("sha256").update(bytes).digest("hex"), webp: bytes.toString("base64") };
}

async function load(machineKey: string): Promise<Artwork | undefined> {
  if (process.platform !== "darwin") return undefined;
  if (cacheFile) {
    try {
      const cached = JSON.parse(await readFile(cacheFile, "utf8")) as Partial<Artwork & { key: string }>;
      if (cached.key === machineKey && typeof cached.id === "string" && typeof cached.webp === "string") return { id: cached.id, webp: cached.webp };
    } catch {
      // No cache yet.
    }
  }
  try {
    const artwork = await render_();
    if (artwork && cacheFile) {
      await writeFile(cacheFile, JSON.stringify({ key: machineKey, ...artwork }), { mode: 0o600 }).catch(() => {});
    }
    return artwork;
  } catch { return undefined; } // Headless or restricted hosts still report the verified family.
}
let artwork: Promise<Artwork | undefined> | undefined;
/** `machineKey` names the hardware (its product name); a different key renders the icon again. */
export const readSystemArtwork = (machineKey = "") => (artwork ??= load(machineKey));
