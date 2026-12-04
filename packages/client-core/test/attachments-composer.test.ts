import { describe, expect, it, vi } from "vitest";
import type { AgentCapabilities, ContentBlock, MethodParams } from "@linkshell/wire";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_INLINE_BYTES,
  UPLOAD_CHUNK_RAW_BYTES,
  attachmentsNeedUpload,
  buildPromptContentBlocks,
  computeSubmissionFingerprint,
  createSubmissionRequestId,
  isUtf8TextBytes,
  resolveSubmissionId,
  restoreDraftFromBlocks,
  routeAttachment,
  uploadAttachmentBase64,
  validateAttachmentSize,
  type ComposerAttachmentInput,
} from "../src/index.js";

const claudeCaps: AgentCapabilities = {
  interrupt: true,
  steer: false,
  permissions: true,
  images: true,
  fork: true,
  models: true,
  modes: true,
  audio: false,
  embeddedContext: true,
};

const fullCaps: AgentCapabilities = {
  interrupt: true,
  steer: true,
  permissions: true,
  images: true,
  fork: true,
  models: true,
  modes: true,
  audio: true,
  embeddedContext: true,
};

describe("attachments router & uploader", () => {
  it("classifies UTF-8 text bytes accurately and rejects NUL / invalid UTF-8 / oversized", () => {
    expect(isUtf8TextBytes(new TextEncoder().encode("hello 世界\n"))).toBe(true);
    expect(isUtf8TextBytes(new TextEncoder().encode("emoji 🚀 café"))).toBe(true);
    expect(isUtf8TextBytes(new Uint8Array([0x41, 0x00, 0x42]))).toBe(false);
    expect(isUtf8TextBytes(new Uint8Array([0xff, 0xfe]))).toBe(false);
    // Overlong 2-byte NUL / slash, UTF-16 surrogate U+D800, >U+10FFFF, truncated sequence
    expect(isUtf8TextBytes(new Uint8Array([0xc0, 0xaf]))).toBe(false);
    expect(isUtf8TextBytes(new Uint8Array([0xe0, 0x80, 0xaf]))).toBe(false);
    expect(isUtf8TextBytes(new Uint8Array([0xed, 0xa0, 0x80]))).toBe(false);
    expect(isUtf8TextBytes(new Uint8Array([0xf4, 0x90, 0x80, 0x80]))).toBe(false);
    expect(isUtf8TextBytes(new Uint8Array([0xe2, 0x82]))).toBe(false);
    expect(isUtf8TextBytes(new Uint8Array(10), 5)).toBe(false);
  });

  it("validates UTF-8 text bytes without relying on TextDecoder (Hermes compatibility)", () => {
    const original = globalThis.TextDecoder;
    try {
      // Simulate React Native Hermes where TextDecoder is absent
      (globalThis as { TextDecoder?: unknown }).TextDecoder = undefined;
      expect(isUtf8TextBytes(new TextEncoder().encode("# README\n你好世界 🎉\n"))).toBe(true);
      expect(isUtf8TextBytes(new Uint8Array([0xed, 0xa0, 0x80]))).toBe(false);
      // Simulate Hermes TextDecoder throwing RangeError on { fatal: true }
      (globalThis as { TextDecoder?: unknown }).TextDecoder = class {
        constructor() {
          throw new RangeError("fatal option not supported");
        }
      };
      expect(isUtf8TextBytes(new TextEncoder().encode("export const ok = true;\n"))).toBe(true);
    } finally {
      (globalThis as { TextDecoder?: unknown }).TextDecoder = original;
    }
  });

  it("enforces attachment size limits with localized messages", () => {
    expect(() => validateAttachmentSize({ name: "ok.pdf", size: MAX_ATTACHMENT_BYTES })).not.toThrow();
    expect(() => validateAttachmentSize({ name: "big.pdf", size: MAX_ATTACHMENT_BYTES + 1 }, "zh")).toThrow(
      /超过 20 MB/,
    );
    expect(() => validateAttachmentSize({ name: "big.pdf", size: MAX_ATTACHMENT_BYTES + 1 }, "en")).toThrow(
      /exceeds the 20 MB/,
    );
    expect(() => validateAttachmentSize({ name: "big.pdf", size: MAX_ATTACHMENT_BYTES + 1 }, "ja")).toThrow(
      /20 MB の上限/,
    );
  });

  it("routes images, audio, text, already-uploaded links, and binary files consistently", () => {
    expect(routeAttachment({ mimeType: "image/png", size: 1024 }, claudeCaps)).toBe("image");
    // Oversized image > 5 MiB falls back to upload instead of blowing up inline prompt limits
    expect(routeAttachment({ mimeType: "image/png", size: MAX_INLINE_BYTES + 1 }, claudeCaps)).toBe("upload");
    // Audio routes to inline only if agent supports audio
    expect(routeAttachment({ mimeType: "audio/mpeg", size: 2048 }, fullCaps)).toBe("audio");
    expect(routeAttachment({ mimeType: "audio/mpeg", size: 2048 }, claudeCaps)).toBe("upload");
    // Text routes to inline resource when embeddedContext supported
    expect(routeAttachment({ mimeType: "text/plain", size: 100, isText: true }, claudeCaps)).toBe("resource");
    // Binary (PDF/zip/etc.) ALWAYS uploads to resource_link so Claude never silently drops blobs
    expect(routeAttachment({ mimeType: "application/pdf", size: 4096, isText: false }, claudeCaps)).toBe("upload");
    expect(
      routeAttachment({ mimeType: "application/pdf", size: 4096, uploadedPath: "/tmp/doc.pdf" }, claudeCaps),
    ).toBe("resource_link");

    expect(
      attachmentsNeedUpload(
        [
          { mimeType: "image/png", size: 100 },
          { mimeType: "application/pdf", size: 100 },
        ],
        claudeCaps,
      ),
    ).toBe(true);
    expect(attachmentsNeedUpload([{ mimeType: "image/png", size: 100 }], claudeCaps)).toBe(false);
    // Non-native image formats (e.g. HEIC/TIFF) require upload even when capabilities.images is true
    expect(attachmentsNeedUpload([{ mimeType: "image/heic", size: 1024 }], claudeCaps)).toBe(true);
  });

  it("chunks large base64 uploads on exact 3 MiB raw / 4 MiB base64 boundaries with running byte offsets", async () => {
    const chunkChars = (UPLOAD_CHUNK_RAW_BYTES / 3) * 4;
    // 1.5 chunks = 4 MiB + 2 MiB base64 chars -> 2 chunks
    const halfChunk = "QUFB".repeat(chunkChars / 8);
    const fullChunk = "QUFB".repeat(chunkChars / 4);
    const bigBase64 = fullChunk + halfChunk;
    const calls: MethodParams<"fs.upload">[] = [];
    let written = 0;

    const result = await uploadAttachmentBase64({
      dir: "/work",
      name: "archive.bin",
      base64: bigBase64,
      callUpload: async (params) => {
        calls.push(params);
        written += (params.data.length / 4) * 3;
        return { path: "/work/.linkshell/uploads/archive.bin", size: written };
      },
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ dir: "/work", name: "archive.bin" });
    expect(calls[0]!.appendPath).toBeUndefined();
    expect(calls[0]!.data.length).toBe(chunkChars);
    expect(calls[1]).toMatchObject({
      dir: "/work",
      name: "archive.bin",
      appendPath: "/work/.linkshell/uploads/archive.bin",
      offset: UPLOAD_CHUNK_RAW_BYTES,
    });
    expect(calls[1]!.data.length).toBe(halfChunk.length);
    expect(result).toEqual({
      path: "/work/.linkshell/uploads/archive.bin",
      size: UPLOAD_CHUNK_RAW_BYTES + UPLOAD_CHUNK_RAW_BYTES / 2,
    });
  });

  it("builds prompt content blocks and reuses uploadCache across retries without re-uploading", async () => {
    const callUpload = vi.fn(async (params: MethodParams<"fs.upload">) => ({
      path: `/work/uploads/${params.name}`,
      size: 12,
    }));
    const uploadCache = new Map<string, string>();
    const attachments: ComposerAttachmentInput[] = [
      {
        id: "img-1",
        name: "shot.png",
        mimeType: "image/png",
        size: 100,
        readBase64: async () => "aW1n",
      },
      {
        id: "txt-1",
        name: "notes.md",
        mimeType: "text/markdown",
        size: 20,
        isText: true,
        readBase64: async () => "IyBIaQ==",
        readText: async () => "# Hi",
      },
      {
        id: "pdf-1",
        name: "spec.pdf",
        mimeType: "application/pdf",
        size: 500,
        isText: false,
        readBase64: async () => "JVBERi0x",
      },
    ];

    const first = await buildPromptContentBlocks({
      text: "Please check",
      pastedBlocks: [{ id: "p1", text: "pasted log" }],
      attachments,
      capabilities: claudeCaps,
      uploadDir: "/work",
      uploadCache,
      callUpload,
    });

    expect(callUpload).toHaveBeenCalledTimes(1);
    expect(first).toEqual([
      { type: "text", text: "Please check" },
      { type: "text", text: "pasted log" },
      { type: "image", mimeType: "image/png", data: "aW1n" },
      {
        type: "resource",
        resource: { uri: "attachment:notes.md", mimeType: "text/markdown", text: "# Hi" },
      },
      {
        type: "resource_link",
        uri: "/work/uploads/spec.pdf",
        name: "spec.pdf",
        mimeType: "application/pdf",
      },
    ]);

    // Retrying with the same uploadCache skips fs.upload
    await buildPromptContentBlocks({
      text: "Please check",
      attachments,
      capabilities: claudeCaps,
      uploadDir: "/work",
      uploadCache,
      callUpload,
    });
    expect(callUpload).toHaveBeenCalledTimes(1);
  });

  it("restores draft text and ALL non-text attachment block types (image, audio, resource, resource_link)", () => {
    const blocks: ContentBlock[] = [
      { type: "text", text: "Review these" },
      { type: "image", mimeType: "image/jpeg", data: "anBn" },
      { type: "audio", mimeType: "audio/mpeg", data: "bXAz" },
      {
        type: "resource",
        resource: { uri: "attachment:my%20file.ts", mimeType: "text/plain", text: "const x = 1;" },
      },
      {
        type: "resource_link",
        uri: "/work/uploads/report.pdf",
        name: "report.pdf",
        mimeType: "application/pdf",
      },
    ];

    const restored = restoreDraftFromBlocks(blocks);
    expect(restored.text).toBe("Review these");
    expect(restored.attachments).toEqual([
      { kind: "image", name: "image-1.jpg", mimeType: "image/jpeg", data: "anBn" },
      { kind: "audio", name: "audio-1.mpeg", mimeType: "audio/mpeg", data: "bXAz" },
      {
        kind: "resource",
        uri: "attachment:my%20file.ts",
        name: "my file.ts",
        mimeType: "text/plain",
        text: "const x = 1;",
      },
      {
        kind: "resource_link",
        uri: "/work/uploads/report.pdf",
        name: "report.pdf",
        mimeType: "application/pdf",
      },
    ]);
  });
});

describe("composer submission idempotency (U1)", () => {
  it("reuses clientMessageId on unedited retry and mints a new id on edit", () => {
    let seq = 0;
    const mint = () => `msg-${++seq}`;
    const blocksA: ContentBlock[] = [{ type: "text", text: "Run migration" }];
    const blocksASpaces: ContentBlock[] = [{ type: "text", text: "  Run migration  " }];
    const blocksB: ContentBlock[] = [{ type: "text", text: "Run migration --dry-run" }];

    const first = resolveSubmissionId(undefined, blocksA, mint, 100);
    expect(first.reused).toBe(false);
    expect(first.submission.clientMessageId).toBe("msg-1");
    expect(first.supersededClientMessageId).toBeUndefined();
    expect(createSubmissionRequestId(first.submission.clientMessageId)).toBe("create-msg-1");

    // Retry same content -> exact same clientMessageId
    const retry = resolveSubmissionId(first.submission, blocksASpaces, mint, 200);
    expect(retry.reused).toBe(true);
    expect(retry.submission.clientMessageId).toBe("msg-1");
    expect(retry.supersededClientMessageId).toBeUndefined();

    // Edited content -> fresh ID + reports supersededClientMessageId
    const edited = resolveSubmissionId(first.submission, blocksB, mint, 300);
    expect(edited.reused).toBe(false);
    expect(edited.submission.clientMessageId).toBe("msg-2");
    expect(edited.supersededClientMessageId).toBe("msg-1");
  });

  it("changes fingerprint when attachments differ", () => {
    const a: ContentBlock[] = [
      { type: "text", text: "Hi" },
      { type: "resource_link", uri: "/tmp/a.pdf", name: "a.pdf" },
    ];
    const b: ContentBlock[] = [
      { type: "text", text: "Hi" },
      { type: "resource_link", uri: "/tmp/b.pdf", name: "b.pdf" },
    ];
    expect(computeSubmissionFingerprint(a)).not.toBe(computeSubmissionFingerprint(b));
  });
});
