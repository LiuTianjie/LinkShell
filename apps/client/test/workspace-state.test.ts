import { describe, expect, it, vi } from "vitest";
import { buildPromptContentBlocks, isUtf8TextBytes, routeAttachment } from "@linkshell/client-core";
import type { AgentCapabilities, ContentBlock, MethodParams } from "@linkshell/wire";
import { createSessionSubscriptions } from "../src/lib/session-subscriptions";
import {
  base64ByteLength,
  composerDraftKey,
  createComposerDrafts,
  draftAttachmentToInput,
  restoreComposerDraft,
  type DraftAttachment,
} from "../src/lib/composer-drafts";
import { workspaceLayout } from "../src/lib/workspace-layout";

describe("workspace continuity", () => {
  it("keeps a session subscribed when its detail route closes over the home pane", () => {
    const open = vi.fn();
    const close = vi.fn();
    const subscribe = createSessionSubscriptions(open, close);
    const home = subscribe("one");
    const detail = subscribe("one");
    const other = subscribe("two");
    detail();
    detail();
    expect(open.mock.calls).toEqual([["one"], ["two"]]);
    expect(close).not.toHaveBeenCalled();
    home();
    expect(close.mock.calls).toEqual([["one"]]);
    other();
    expect(close.mock.calls).toEqual([["one"], ["two"]]);
  });

  it("shares an unsent draft across panes without mixing computers", () => {
    const drafts = createComposerDrafts();
    const a = composerDraftKey("computer-a", "session");
    const b = composerDraftKey("computer-b", "session");
    const photo = { uri: "file:///photo.jpg", mimeType: "image/jpeg", data: "test-image" };
    drafts.getState().update(a, () => ({ text: "继续检查", attachments: [photo] }));
    drafts.getState().update(b, () => ({ text: "另一个项目", attachments: [] }));
    drafts.getState().update(a, (draft) => ({ ...draft, text: draft.text + "预览" }));
    expect(drafts.getState().entries[a]).toEqual({ text: "继续检查预览", attachments: [photo] });
    expect(drafts.getState().entries[b]?.text).toBe("另一个项目");
    drafts.getState().update(a, () => ({ text: "", attachments: [] }));
    expect(drafts.getState().entries[a]).toBeUndefined();
    expect(drafts.getState().entries[b]?.text).toBe("另一个项目");
  });

  it("keeps the words of a draft for the next launch, and forgets them once sent", () => {
    let disk: Record<string, string> = {};
    const storage = { load: () => disk, save: (texts: Record<string, string>) => void (disk = texts) };
    const key = composerDraftKey("computer-a", "session");
    const drafts = createComposerDrafts(storage, 0);
    vi.useFakeTimers();
    try {
      const photo = { uri: "file:///photo.jpg", mimeType: "image/jpeg", data: "test-image" };
      drafts.getState().update(key, () => ({ text: "写到一半", attachments: [photo] }));
      vi.runAllTimers();
      expect(disk).toEqual({ [key]: "写到一半" });
      // The app was closed in the background: the words are back, the photo was memory only.
      expect(createComposerDrafts(storage).getState().entries[key]).toEqual({ text: "写到一半", attachments: [] });
      drafts.getState().update(key, () => ({ text: "", attachments: [] }));
      vi.runAllTimers();
      expect(disk).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts empty when the kept drafts cannot be read", () => {
    const drafts = createComposerDrafts({ load: () => { throw new Error("corrupt"); }, save: () => {} });
    expect(drafts.getState().entries).toEqual({});
  });

  it("uses the available space and text size instead of a phone/tablet label", () => {
    expect(workspaceLayout(420).split).toBe(false);
    expect(workspaceLayout(900).split).toBe(true);
    expect(workspaceLayout(900, 1.8).split).toBe(false);
    const wide = workspaceLayout(900);
    expect(wide.paneWidth * 2 + wide.gap).toBe(900);
  });

  it("routes mobile binary/non-embedded attachments via fs.upload -> resource_link and restores all queued block types", async () => {
    const claudeCaps: AgentCapabilities = {
      interrupt: true,
      steer: false,
      permissions: true,
      images: true,
      audio: false,
      embeddedContext: true,
      fork: true,
      models: true,
      modes: true,
    };
    const codexCaps: AgentCapabilities = {
      ...claudeCaps,
      embeddedContext: false,
    };

    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0x02]);
    expect(isUtf8TextBytes(pdfBytes)).toBe(false);
    const pdfBase64 = Buffer.from(pdfBytes).toString("base64");
    expect(base64ByteLength(pdfBase64)).toBe(pdfBytes.byteLength);

    const pdfDraft: DraftAttachment = {
      id: "att-pdf",
      kind: "resource",
      name: "spec.pdf",
      size: pdfBytes.byteLength,
      isText: false,
      uri: "attachment:spec.pdf",
      mimeType: "application/pdf",
      data: pdfBase64,
    };
    const textDraft: DraftAttachment = {
      id: "att-md",
      kind: "resource",
      name: "notes.md",
      size: Buffer.byteLength("# Hello\n", "utf8"),
      isText: true,
      uri: "attachment:notes.md",
      mimeType: "text/markdown",
      data: Buffer.from("# Hello\n", "utf8").toString("base64"),
      text: "# Hello\n",
    };

    // Binary PDF MUST route to fs.upload -> resource_link even for Claude (never inline resource.blob that Claude drops!).
    expect(routeAttachment(draftAttachmentToInput(pdfDraft), claudeCaps)).toBe("upload");
    // UTF-8 text routes to inline resource on Claude, and to fs.upload on Codex (embeddedContext: false).
    expect(routeAttachment(draftAttachmentToInput(textDraft), claudeCaps)).toBe("resource");
    expect(routeAttachment(draftAttachmentToInput(textDraft), codexCaps)).toBe("upload");

    const uploadCalls: MethodParams<"fs.upload">[] = [];
    const uploadCache = new Map<string, string>();
    const callUpload = vi.fn(async (params: MethodParams<"fs.upload">) => {
      uploadCalls.push(params);
      return { path: `/repo/.linkshell/${params.name}`, size: pdfBytes.byteLength };
    });

    const claudeBlocks = await buildPromptContentBlocks({
      text: "review both",
      attachments: [draftAttachmentToInput(pdfDraft), draftAttachmentToInput(textDraft)],
      capabilities: claudeCaps,
      uploadDir: "/repo",
      uploadCache,
      callUpload,
      locale: "zh",
    });

    expect(callUpload).toHaveBeenCalledTimes(1);
    expect(uploadCalls[0]?.name).toBe("spec.pdf");
    expect(claudeBlocks).toEqual([
      { type: "text", text: "review both" },
      { type: "resource_link", uri: "/repo/.linkshell/spec.pdf", name: "spec.pdf", mimeType: "application/pdf" },
      { type: "resource", resource: { uri: "attachment:notes.md", mimeType: "text/markdown", text: "# Hello\n" } },
    ]);

    // Retrying with the same uploadCache reuses the uploaded path without duplicate fs.upload calls.
    await buildPromptContentBlocks({
      text: "review both",
      attachments: [draftAttachmentToInput(pdfDraft)],
      capabilities: claudeCaps,
      uploadDir: "/repo",
      uploadCache,
      callUpload,
      locale: "zh",
    });
    expect(callUpload).toHaveBeenCalledTimes(1);

    // Restoring a queued message preserves image, audio, resource, AND resource_link blocks.
    const queuedBlocks: ContentBlock[] = [
      { type: "text", text: "queued prompt" },
      { type: "image", mimeType: "image/png", data: "iVBORw==" },
      { type: "audio", mimeType: "audio/mpeg", data: "SUQz" },
      { type: "resource", resource: { uri: "attachment:notes.md", mimeType: "text/markdown", text: "# Hello\n" } },
      { type: "resource_link", uri: "/repo/.linkshell/spec.pdf", name: "spec.pdf", mimeType: "application/pdf" },
    ];
    let seq = 0;
    const restored = restoreComposerDraft(queuedBlocks, () => `restored-${++seq}`);
    expect(restored.text).toBe("queued prompt");
    expect(restored.attachments.map((entry) => entry.kind)).toEqual(["image", "audio", "resource", "resource_link"]);
    expect(restored.attachments[3]).toMatchObject({
      kind: "resource_link",
      name: "spec.pdf",
      uri: "/repo/.linkshell/spec.pdf",
      uploadedPath: "/repo/.linkshell/spec.pdf",
    });

    // Re-sending a restored resource_link skips fs.upload completely.
    const resentCallUpload = vi.fn();
    const resent = await buildPromptContentBlocks({
      text: restored.text,
      attachments: restored.attachments.map((entry, idx) => draftAttachmentToInput(entry, idx)),
      capabilities: { ...claudeCaps, audio: true },
      uploadDir: "/repo",
      callUpload: resentCallUpload,
    });
    expect(resentCallUpload).not.toHaveBeenCalled();
    expect(resent.some((block) => block.type === "resource_link" && block.uri === "/repo/.linkshell/spec.pdf")).toBe(true);
  });
});
