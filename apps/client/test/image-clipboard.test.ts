import { Buffer } from "buffer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  setImageAsync: vi.fn(),
  permission: vi.fn(),
  assetCreate: vi.fn(),
  shareAsync: vi.fn(),
  shareAvailable: vi.fn(),
  fileBase64: vi.fn(),
  fileWrite: vi.fn(),
  fileCreate: vi.fn(),
  dirCreate: vi.fn(),
  dirDelete: vi.fn(),
}));

vi.mock("expo-clipboard", () => ({ setImageAsync: h.setImageAsync }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "img-test-id" }));
vi.mock("expo-media-library", () => ({
  Asset: { create: h.assetCreate },
  requestPermissionsAsync: h.permission,
}));
vi.mock("expo-sharing", () => ({
  shareAsync: h.shareAsync,
  isAvailableAsync: h.shareAvailable,
}));
vi.mock("expo-file-system", () => {
  class Directory {
    uri: string;
    exists = true;
    constructor(base: string, name?: string) {
      this.uri = name ? `${base}/${name}` : base;
    }
    create = h.dirCreate;
    delete = h.dirDelete;
  }
  class File {
    uri: string;
    constructor(first: string | { uri: string }, name?: string) {
      this.uri = typeof first === "string" ? first : `${first.uri}/${name ?? ""}`;
    }
    create = h.fileCreate;
    write = h.fileWrite;
    base64 = h.fileBase64;
  }
  return { Paths: { cache: "file:///cache" }, Directory, File };
});

const {
  copyImageUriToClipboard,
  imageExtensionForMime,
  parseDataImageUri,
  saveImageUriToPhotos,
  shareImageUri,
} = await import("../src/lib/image-clipboard");

const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const SAMPLE_PNG_DATA_URI = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;

describe("mobile image clipboard & save helpers", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    h.setImageAsync.mockResolvedValue(undefined);
    h.permission.mockResolvedValue({ granted: true });
    h.assetCreate.mockResolvedValue({ id: "asset-1" });
    h.shareAvailable.mockResolvedValue(true);
    h.shareAsync.mockResolvedValue(undefined);
  });

  it("parses base64 and URL-encoded data image URIs and sniffs wildcard MIME types", () => {
    expect(parseDataImageUri(`data:image/*;base64,${SAMPLE_PNG_BASE64}`)).toEqual({
      base64: SAMPLE_PNG_BASE64,
      mimeType: "image/png",
    });
    const svg = parseDataImageUri("data:image/svg+xml,%3Csvg%3E%3C/svg%3E");
    expect(svg?.mimeType).toBe("image/svg+xml");
    expect(Buffer.from(svg!.base64, "base64").toString("utf8")).toBe("<svg></svg>");
    expect(imageExtensionForMime("image/jpeg")).toBe("jpg");
    expect(imageExtensionForMime("image/webp")).toBe("webp");
  });

  it("copies data URI images via Clipboard.setImageAsync without the data: prefix", async () => {
    await copyImageUriToClipboard(SAMPLE_PNG_DATA_URI);
    expect(h.setImageAsync).toHaveBeenCalledWith(SAMPLE_PNG_BASE64);
  });

  it("copies remote https image URIs by fetching bytes first", async () => {
    const raw = Buffer.from(SAMPLE_PNG_BASE64, "base64");
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "image/png", "content-length": String(raw.length) }),
      arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
    })) as unknown as typeof fetch;

    try {
      await copyImageUriToClipboard("https://example.com/chart.png");
      expect(h.setImageAsync).toHaveBeenCalledWith(SAMPLE_PNG_BASE64);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("copies local file:// image URIs via expo-file-system base64", async () => {
    h.fileBase64.mockResolvedValue(SAMPLE_PNG_BASE64);
    await copyImageUriToClipboard("file:///cache/photo.png");
    expect(h.setImageAsync).toHaveBeenCalledWith(SAMPLE_PNG_BASE64);
  });

  it("rejects SVG clipboard copy with a helpful Chinese message", async () => {
    await expect(
      copyImageUriToClipboard("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="),
    ).rejects.toThrow("SVG");
    expect(h.setImageAsync).not.toHaveBeenCalled();
  });

  it("saves images to Photos with write-only permission and cleans temporary cache", async () => {
    await saveImageUriToPhotos(SAMPLE_PNG_DATA_URI);
    expect(h.permission).toHaveBeenCalledWith(true, []);
    expect(h.fileWrite).toHaveBeenCalledWith(new Uint8Array(Buffer.from(SAMPLE_PNG_BASE64, "base64")));
    expect(h.assetCreate).toHaveBeenCalledWith("file:///cache/linkshell-image-img-test-id/image.png");
    expect(h.dirDelete).toHaveBeenCalledTimes(1);
  });

  it("stops before writing temp files when Photos permission is denied", async () => {
    h.permission.mockResolvedValue({ granted: false });
    await expect(saveImageUriToPhotos(SAMPLE_PNG_DATA_URI)).rejects.toThrow("权限");
    expect(h.assetCreate).not.toHaveBeenCalled();
    expect(h.dirCreate).not.toHaveBeenCalled();
  });

  it("shares images via native share sheet and cleans up cache", async () => {
    await shareImageUri(SAMPLE_PNG_DATA_URI);
    expect(h.shareAsync).toHaveBeenCalledWith(
      "file:///cache/linkshell-image-img-test-id/image.png",
      { mimeType: "image/png", dialogTitle: "分享图片" },
    );
    expect(h.dirDelete).toHaveBeenCalledTimes(1);
  });
});
