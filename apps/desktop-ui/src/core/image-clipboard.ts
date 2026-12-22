import { desktopErrorCode, desktopInvoke, isElectronRuntime } from "@/bridge/desktop-bridge";

const DIRECT_ELECTRON_DATA_URL = /^data:image\/(?:png|jpe?g);base64,/i;
const PNG_DATA_URL = /^data:image\/png;base64,/i;
const HTTP_URL = /^https?:\/\//i;

function decodeDataUrlToBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(",");
  if (comma === -1) throw new Error("无效的图片数据");
  const header = dataUrl.slice(5, comma);
  const mime = header.split(";")[0]?.trim() || "image/png";
  const payload = dataUrl.slice(comma + 1);
  if (/;base64/i.test(header)) {
    const binary = atob(payload.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(payload)], { type: mime });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("无法读取图片数据"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("无法读取图片数据"));
    reader.readAsDataURL(blob);
  });
}

function loadHtmlImage(src: string, crossOrigin?: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (crossOrigin) img.crossOrigin = crossOrigin;
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("无法加载图片"));
    img.src = src;
  });
}

function drawImageToCanvas(img: HTMLImageElement): HTMLCanvasElement {
  if (typeof document === "undefined") throw new Error("当前环境不支持渲染图片");
  const width = img.naturalWidth || img.clientWidth || 512;
  const height = img.naturalHeight || img.clientHeight || 512;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建图片画布");
  ctx.drawImage(img, 0, 0, width, height);
  return canvas;
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob === "function") {
      try {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error("无法转换图片为 PNG"));
        }, "image/png");
      } catch (error) {
        reject(error);
      }
      return;
    }
    try {
      resolve(decodeDataUrlToBlob(canvas.toDataURL("image/png")));
    } catch (error) {
      reject(error);
    }
  });
}

async function imageToPngBlob(src: string, imgElement?: HTMLImageElement | null): Promise<Blob> {
  if (PNG_DATA_URL.test(src)) {
    return decodeDataUrlToBlob(src);
  }
  if (imgElement && imgElement.complete && imgElement.naturalWidth > 0) {
    try {
      return await canvasToPngBlob(drawImageToCanvas(imgElement));
    } catch {
      // Cross-origin <img> without CORS taints the canvas; try a CORS fetch/load next.
    }
  }
  if (HTTP_URL.test(src) && typeof fetch === "function") {
    try {
      const response = await fetch(src, { mode: "cors" });
      if (response.ok) {
        const blob = await response.blob();
        if (blob.type === "image/png") return blob;
        if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
          const objectUrl = URL.createObjectURL(blob);
          try {
            const loaded = await loadHtmlImage(objectUrl);
            return await canvasToPngBlob(drawImageToCanvas(loaded));
          } finally {
            URL.revokeObjectURL(objectUrl);
          }
        }
      }
    } catch {
      // Fall back to loading with anonymous CORS below.
    }
    const loaded = await loadHtmlImage(src, "anonymous");
    return await canvasToPngBlob(drawImageToCanvas(loaded));
  }
  const loaded = await loadHtmlImage(src);
  return await canvasToPngBlob(drawImageToCanvas(loaded));
}

function hasElectronInvoke(): boolean {
  return (
    isElectronRuntime() &&
    typeof window !== "undefined" &&
    typeof window.linkshellDesktop?.invoke === "function"
  );
}

function isUnsupportedDesktopMethod(error: unknown): boolean {
  if (desktopErrorCode(error) === "unsupported") return true;
  // A main process from before error codes words it only in Chinese.
  return error instanceof Error && /不支持的操作/.test(error.message);
}

async function writeViaWebClipboard(src: string, imgElement?: HTMLImageElement | null): Promise<void> {
  if (
    typeof navigator === "undefined" ||
    typeof navigator.clipboard?.write !== "function" ||
    typeof ClipboardItem === "undefined"
  ) {
    throw new Error("当前浏览器不支持直接复制图片");
  }
  // Pass the PNG blob promise directly to ClipboardItem so Safari preserves user activation.
  const pngPromise = imageToPngBlob(src, imgElement);
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
  } catch (error) {
    // Fallback for environments where ClipboardItem rejects a Promise value and requires a resolved Blob.
    if (error instanceof TypeError) {
      const blob = await pngPromise;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      return;
    }
    void pngPromise.catch(() => undefined);
    throw error;
  }
}

export interface CopyImageOptions {
  imgElement?: HTMLImageElement | null;
}

/**
 * Copies an image (`data:`, `blob:`, or `http(s):`) to the OS clipboard as image pixels.
 * Uses Electron's native clipboard IPC when available (including `copyImageAt` for cross-origin
 * images without CORS headers) and falls back to the standard ClipboardItem PNG API in browsers.
 */
export async function copyImageToClipboard(
  src: string,
  options?: CopyImageOptions,
): Promise<void> {
  const cleanSrc = src.trim();
  if (!cleanSrc) throw new Error("没有可复制的图片");

  if (hasElectronInvoke()) {
    try {
      if (DIRECT_ELECTRON_DATA_URL.test(cleanSrc)) {
        await desktopInvoke("copyImage", { dataUrl: cleanSrc });
        return;
      }
      let pngDataUrl: string | undefined;
      try {
        const pngBlob = await imageToPngBlob(cleanSrc, options?.imgElement);
        pngDataUrl = await blobToDataUrl(pngBlob);
      } catch {
        pngDataUrl = undefined;
      }
      if (pngDataUrl) {
        await desktopInvoke("copyImage", { dataUrl: pngDataUrl });
        return;
      }
      const el = options?.imgElement;
      if (el?.isConnected) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          await desktopInvoke("copyImage", {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
          });
          return;
        }
      }
    } catch (error) {
      if (!isUnsupportedDesktopMethod(error)) {
        // Fall through to Web Clipboard API if native copy failed unexpectedly.
        try {
          await writeViaWebClipboard(cleanSrc, options?.imgElement);
          return;
        } catch {
          throw error;
        }
      }
    }
  }

  await writeViaWebClipboard(cleanSrc, options?.imgElement);
}
