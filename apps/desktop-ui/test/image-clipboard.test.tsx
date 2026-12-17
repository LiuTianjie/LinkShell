import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyImageToClipboard } from "../src/core/image-clipboard";
import { ImageLightboxDialog } from "../src/features/session/ImageLightboxDialog";
import { MarkdownView } from "../src/features/session/MarkdownView";
import { setPrimitiveLocale } from "../src/primitives";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const SAMPLE_JPEG_DATA_URL = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==";

class FakeClipboardItem {
  readonly items: Record<string, Blob | Promise<Blob>>;
  constructor(items: Record<string, Blob | Promise<Blob>>) {
    this.items = items;
  }
}

describe("image clipboard & session image copy UI", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const originalDesktop = window.linkshellDesktop;
  const originalClipboard = navigator.clipboard;
  const originalClipboardItem = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;

  beforeEach(() => {
    setPrimitiveLocale("zh");
    delete window.linkshellDesktop;
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    if (originalDesktop === undefined) delete window.linkshellDesktop;
    else window.linkshellDesktop = originalDesktop;
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
      writable: true,
    });
    if (originalClipboardItem === undefined) {
      delete (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
    } else {
      (globalThis as { ClipboardItem?: unknown }).ClipboardItem = originalClipboardItem;
    }
    vi.restoreAllMocks();
  });

  it("writes PNG data URLs to the browser ClipboardItem API without touching canvas", async () => {
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { write },
      configurable: true,
      writable: true,
    });
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = FakeClipboardItem;

    await copyImageToClipboard(SAMPLE_PNG_DATA_URL);

    expect(write).toHaveBeenCalledTimes(1);
    const written = (write.mock.calls[0]?.[0] as unknown as FakeClipboardItem[])[0];
    expect(written).toBeInstanceOf(FakeClipboardItem);
    const pngBlob = await written!.items["image/png"];
    expect(pngBlob).toBeInstanceOf(Blob);
    expect(pngBlob.type).toBe("image/png");
    expect(pngBlob.size).toBeGreaterThan(0);
  });

  it("falls back to resolved Blob when ClipboardItem rejects Promise inputs", async () => {
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { write },
      configurable: true,
      writable: true,
    });
    class StrictClipboardItem {
      readonly blob: Blob;
      constructor(items: Record<string, Blob | Promise<Blob>>) {
        const entry = items["image/png"];
        if (!(entry instanceof Blob)) {
          throw new TypeError("Blob required");
        }
        this.blob = entry;
      }
    }
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = StrictClipboardItem;

    await copyImageToClipboard(SAMPLE_PNG_DATA_URL);

    expect(write).toHaveBeenCalledTimes(1);
    const written = (write.mock.calls[0]?.[0] as unknown as StrictClipboardItem[])[0];
    expect(written?.blob).toBeInstanceOf(Blob);
    expect(written?.blob.type).toBe("image/png");
  });

  it("uses Electron native copyImage IPC for PNG and JPEG data URLs", async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    window.linkshellDesktop = {
      shell: "electron",
      platform: "darwin",
      invoke,
      postMessage: vi.fn(),
    };

    await copyImageToClipboard(SAMPLE_PNG_DATA_URL);
    await copyImageToClipboard(SAMPLE_JPEG_DATA_URL);

    expect(invoke).toHaveBeenNthCalledWith(1, "copyImage", { dataUrl: SAMPLE_PNG_DATA_URL });
    expect(invoke).toHaveBeenNthCalledWith(2, "copyImage", { dataUrl: SAMPLE_JPEG_DATA_URL });
  });

  it("falls back to Electron copyImageAt coordinates for uncopyable cross-origin images", async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    window.linkshellDesktop = {
      shell: "electron",
      platform: "darwin",
      invoke,
      postMessage: vi.fn(),
    };
    const img = document.createElement("img");
    document.body.appendChild(img);
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 200,
      width: 80,
      height: 60,
      right: 180,
      bottom: 260,
      x: 100,
      y: 200,
      toJSON: () => ({}),
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("CORS blocked");
    }) as typeof fetch;
    const origImage = globalThis.Image;
    class FailingImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onerror?.());
      }
    }
    (globalThis as { Image?: unknown }).Image = FailingImage;

    try {
      await copyImageToClipboard("https://example.invalid/no-cors.png", { imgElement: img });
      expect(invoke).toHaveBeenCalledWith("copyImage", { x: 140, y: 230 });
    } finally {
      img.remove();
      globalThis.fetch = origFetch;
      (globalThis as { Image?: unknown }).Image = origImage;
    }
  });

  it("falls back to Web Clipboard API when an older Electron shell rejects copyImage", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("不支持的操作");
    });
    window.linkshellDesktop = {
      shell: "electron",
      platform: "darwin",
      invoke,
      postMessage: vi.fn(),
    };
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { write },
      configurable: true,
      writable: true,
    });
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = FakeClipboardItem;

    await copyImageToClipboard(SAMPLE_PNG_DATA_URL);

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("renders a hover copy button on Markdown images without triggering lightbox on click", async () => {
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { write },
      configurable: true,
      writable: true,
    });
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = FakeClipboardItem;
    const onOpenImage = vi.fn();

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <MarkdownView
          text={`Here is an image:\n\n![示例图](${SAMPLE_PNG_DATA_URL})`}
          onOpenImage={onOpenImage}
        />,
      );
    });

    const copyBtn = container.querySelector<HTMLButtonElement>('button[aria-label="复制图片"]');
    expect(copyBtn).not.toBeNull();

    await act(async () => {
      copyBtn!.click();
    });

    expect(write).toHaveBeenCalledTimes(1);
    expect(onOpenImage).not.toHaveBeenCalled();
    expect(copyBtn!.getAttribute("data-copied")).toBe("true");
  });

  it("supports button copy and Cmd/Ctrl+C copy event in ImageLightboxDialog", async () => {
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { write },
      configurable: true,
      writable: true,
    });
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = FakeClipboardItem;
    const onClose = vi.fn();

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <ImageLightboxDialog
          image={{ src: SAMPLE_PNG_DATA_URL, alt: "结果截图" }}
          onClose={onClose}
        />,
      );
    });

    const headerBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("复制图片"),
    );
    expect(headerBtn).toBeDefined();

    await act(async () => {
      headerBtn!.click();
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(headerBtn!.getAttribute("data-copied")).toBe("true");

    const copyEvent = new Event("copy", { cancelable: true });
    await act(async () => {
      window.dispatchEvent(copyEvent);
    });
    expect(copyEvent.defaultPrevented).toBe(true);
    expect(write).toHaveBeenCalledTimes(2);
  });
});
