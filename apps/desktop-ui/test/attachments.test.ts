import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPromptContentBlocks,
  formatQueuedEntrySummary,
  matchesFinderPastedText,
  prepareComposerAttachment,
  prepareLocalPathAttachment,
} from "../src/features/session/session-helpers";

const claude = { images: true, embeddedContext: true };

const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

describe("composer attachments", () => {
  it("sends text inline by its bytes when the system gives it no text type", async () => {
    // How Windows can type a Markdown file and a TypeScript one.
    const markdown = await prepareComposerAttachment(new File(["# 说明\nhello"], "notes.md", { type: "" }));
    const typescript = await prepareComposerAttachment(new File(["export const a = 1;\n"], "a.ts", { type: "video/vnd.dlna.mpeg-tts" }));
    const blocks = await buildPromptContentBlocks({ text: "", pastedBlocks: [], attachments: [markdown, typescript], capabilities: claude });
    expect(blocks).toEqual([
      { type: "resource", resource: { uri: "attachment:notes.md", mimeType: "text/plain", text: "# 说明\nhello" } },
      { type: "resource", resource: { uri: "attachment:a.ts", mimeType: "text/plain", text: "export const a = 1;\n" } },
    ]);
  });

  it("uploads binary files instead of embedding a blob an agent may drop", async () => {
    const pdf = await prepareComposerAttachment(new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 0xff, 0xfe])], "spec.pdf", { type: "application/pdf" }));
    expect(pdf.isText).toBe(false);
    const uploads: string[] = [];
    const blocks = await buildPromptContentBlocks({
      text: "看看", pastedBlocks: [], attachments: [pdf], capabilities: claude, uploadDir: "C:\\work",
      callUpload: async (params) => { uploads.push(params.name); return { path: `${params.dir}\\${params.name}`, size: 7 }; },
    });
    expect(uploads).toEqual(["spec.pdf"]);
    expect(blocks).toEqual([
      { type: "text", text: "看看" },
      { type: "resource_link", uri: "C:\\work\\spec.pdf", name: "spec.pdf", mimeType: "application/pdf" },
    ]);
  });

  it("preserves localHostPath directly as resource_link without calling fs.upload on local host", async () => {
    const pdf = await prepareComposerAttachment(
      new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], "spec.pdf", { type: "application/pdf" }),
      "zh",
      { localHostPath: "/Users/me/Desktop/spec.pdf" },
    );
    expect(pdf.uploadedPath).toBe("/Users/me/Desktop/spec.pdf");
    const callUpload = vi.fn();
    const blocks = await buildPromptContentBlocks({
      text: "看看",
      pastedBlocks: [],
      attachments: [pdf],
      capabilities: claude,
      uploadDir: "/repo",
      callUpload,
    });
    expect(callUpload).not.toHaveBeenCalled();
    expect(blocks).toEqual([
      { type: "text", text: "看看" },
      { type: "resource_link", uri: "/Users/me/Desktop/spec.pdf", name: "spec.pdf", mimeType: "application/pdf" },
    ]);
  });

  it("prepares OS clipboard files directly on local host and via IPC bytes on remote host", async () => {
    const localFile = await prepareLocalPathAttachment(
      { path: "/Users/me/Desktop/report.pdf", name: "report.pdf", size: 42_000_000, mimeType: "application/pdf", isDir: false },
      { isLocalHost: true, locale: "zh" },
    );
    expect(localFile.uploadedPath).toBe("/Users/me/Desktop/report.pdf");
    expect(localFile.isDir).toBeUndefined();

    const localFolder = await prepareLocalPathAttachment(
      { path: "/Users/me/Projects/demo", name: "demo", size: 0, mimeType: "inode/directory", isDir: true },
      { isLocalHost: true, locale: "zh" },
    );
    expect(localFolder.uploadedPath).toBe("/Users/me/Projects/demo");
    expect(localFolder.isDir).toBe(true);

    await expect(
      prepareLocalPathAttachment(
        { path: "/Users/me/Projects/demo", name: "demo", size: 0, mimeType: "inode/directory", isDir: true },
        { isLocalHost: false, locale: "zh" },
      ),
    ).rejects.toThrow(/文件夹/);

    const invoke = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "readLocalFileBytes" && params?.path === "/Users/me/Desktop/report.pdf") {
        return {
          name: "report.pdf",
          mimeType: "application/pdf",
          size: 4,
          base64: btoa("%PDF"),
        };
      }
      throw new Error(`unexpected ${method}`);
    });
    (globalThis as { window?: Record<string, unknown> }).window = {
      linkshellDesktop: {
        shell: "electron",
        platform: "darwin",
        invoke: invoke as never,
        postMessage: vi.fn(),
      },
    };
    const remoteFile = await prepareLocalPathAttachment(
      { path: "/Users/me/Desktop/report.pdf", name: "report.pdf", size: 4, mimeType: "application/pdf", isDir: false },
      { isLocalHost: false, locale: "zh" },
    );
    expect(remoteFile.uploadedPath).toBeUndefined();
    expect(remoteFile.name).toBe("report.pdf");
    expect(remoteFile.size).toBe(4);
    expect(invoke).toHaveBeenCalledWith("readLocalFileBytes", { path: "/Users/me/Desktop/report.pdf" });
  });

  it("matches Finder / Explorer plain-text payloads without false positives on unrelated text", () => {
    const files = [
      { path: "/Users/me/Desktop/report.pdf", name: "report.pdf", size: 10, mimeType: "application/pdf", isDir: false },
      { path: "/Users/me/Desktop/demo", name: "demo", size: 0, mimeType: "inode/directory", isDir: true },
    ];
    expect(matchesFinderPastedText("", files)).toBe(true);
    expect(matchesFinderPastedText("report.pdf\ndemo", files)).toBe(true);
    expect(matchesFinderPastedText("report\ndemo", files)).toBe(true);
    expect(matchesFinderPastedText("/Users/me/Desktop/report.pdf", files)).toBe(true);
    expect(matchesFinderPastedText("file:///Users/me/Desktop/report.pdf", files)).toBe(true);
    expect(matchesFinderPastedText("please review this paragraph", files)).toBe(false);
    expect(matchesFinderPastedText("report.pdf", [])).toBe(false);
  });

  it("handles dropped folders cleanly and formats attachment-only queued entries without blank labels", async () => {
    const localFolder = await prepareComposerAttachment(
      new File([], "cuotixia-fe", { type: "" }),
      "zh",
      { localHostPath: "/Volumes/m4-external/Projects/cuotixia-fe", isDir: true },
    );
    expect(localFolder.isDir).toBe(true);
    expect(localFolder.mimeType).toBe("inode/directory");
    expect(localFolder.uploadedPath).toBe("/Volumes/m4-external/Projects/cuotixia-fe");

    await expect(
      prepareComposerAttachment(new File([], "cuotixia-fe", { type: "" }), "zh", { isDir: true }),
    ).rejects.toThrow(/文件夹/);

    expect(formatQueuedEntrySummary({ text: "", images: 0, attachments: 2 }, "zh")).toBe("2 个附件");
    expect(formatQueuedEntrySummary({ text: "", images: 1, attachments: 1 }, "zh")).toBe("1 张图片");
    expect(formatQueuedEntrySummary({ text: "看看", images: 0, attachments: 1 }, "en")).toBe("看看 · 1 attachment");
  });
});
