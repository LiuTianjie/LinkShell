import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  ClipboardFileRegistry,
  extractClipboardFilePaths,
  inferMimeTypeFromPath,
  parseClipboardFileUrls,
} from "../dist/main/clipboard-files.js";
import { desktopErrorCode } from "../dist/main/errors.js";
import {
  buildMacNsFilenamesPlist,
  buildWindowsDropFiles,
} from "../dist/main/fusion/clipboard.js";

test("extractClipboardFilePaths reads macOS NSFilenamesPboardType and falls back to public.file-url", async () => {
  const plist = buildMacNsFilenamesPlist(["/tmp/a.pdf", "/tmp/my dir"]);
  const fromPlist = await extractClipboardFilePaths({
    platform: "darwin",
    readFormat: async (fmt) => (fmt === "NSFilenamesPboardType" ? plist : undefined),
    readUriList: async () => undefined,
  });
  assert.deepEqual(fromPlist, ["/tmp/a.pdf", "/tmp/my dir"]);

  const sampleUrlPath = resolve("/tmp/single file.pdf");
  const fileUrl = `${pathToFileURL(sampleUrlPath).href}\0`;
  const fromUrl = await extractClipboardFilePaths({
    platform: "darwin",
    readFormat: async (fmt) => (fmt === "public.file-url" ? Buffer.from(fileUrl, "utf8") : undefined),
    readUriList: async () => undefined,
  });
  assert.deepEqual(fromUrl, [sampleUrlPath]);
});

test("extractClipboardFilePaths reads Windows CF_HDROP, FileNameW, and Linux text/uri-list", async () => {
  const hdrop = buildWindowsDropFiles(["C:\\Users\\me\\spec.pdf", "C:\\Users\\me\\notes.md"]);
  const fromDrop = await extractClipboardFilePaths({
    platform: "win32",
    readFormat: async (fmt) => (fmt === "CF_HDROP" ? hdrop : undefined),
    readUriList: async () => undefined,
  });
  assert.deepEqual(fromDrop, ["C:\\Users\\me\\spec.pdf", "C:\\Users\\me\\notes.md"]);

  const wide = Buffer.from("C:\\Users\\me\\single.txt\0", "utf16le");
  const fromWide = await extractClipboardFilePaths({
    platform: "win32",
    readFormat: async (fmt) => (fmt === "FileNameW" ? wide : undefined),
    readUriList: async () => undefined,
  });
  assert.deepEqual(fromWide, ["C:\\Users\\me\\single.txt"]);

  const linuxPdfPath = resolve("/tmp/linux.pdf");
  const uriList = `# comment\n${pathToFileURL(linuxPdfPath).href}\n`;
  const fromUri = await extractClipboardFilePaths({
    platform: "linux",
    readFormat: async () => undefined,
    readUriList: async () => uriList,
  });
  assert.deepEqual(fromUri, [linuxPdfPath]);
  const xTxtPath = resolve("/tmp/x.txt");
  assert.deepEqual(parseClipboardFileUrls(`${pathToFileURL(xTxtPath).href}\0\nnot-a-url`), [xTxtPath]);
});

test("ClipboardFileRegistry inspects existing files/folders and gates readAuthorizedBytes strictly", () => {
  const dir = mkdtempSync(join(tmpdir(), "ls-clip-files-"));
  try {
    const pdfPath = join(dir, "report.pdf");
    const folderPath = join(dir, "sub");
    const unauthPath = join(dir, "secret.txt");
    writeFileSync(pdfPath, "%PDF-test");
    mkdirSync(folderPath);
    writeFileSync(unauthPath, "secret");

    const registry = new ClipboardFileRegistry();
    const entries = registry.inspectPaths([pdfPath, folderPath, pdfPath, join(dir, "missing.txt"), "relative.txt"]);
    assert.deepEqual(entries, [
      { path: pdfPath, name: "report.pdf", size: 9, mimeType: "application/pdf", isDir: false },
      { path: folderPath, name: "sub", size: 0, mimeType: "inode/directory", isDir: true },
    ]);

    const bytes = registry.readAuthorizedBytes(pdfPath);
    assert.equal(bytes.name, "report.pdf");
    assert.equal(bytes.mimeType, "application/pdf");
    assert.equal(bytes.size, 9);
    assert.equal(Buffer.from(bytes.base64, "base64").toString("utf8"), "%PDF-test");

    assert.throws(
      () => registry.readAuthorizedBytes(unauthPath),
      (err) => desktopErrorCode(err) === "untrusted",
    );
    assert.throws(
      () => registry.readAuthorizedBytes(folderPath),
      (err) => desktopErrorCode(err) === "untrusted",
    );
    assert.throws(
      () => registry.readAuthorizedBytes(pdfPath, 4),
      (err) => desktopErrorCode(err) === "requestTooLarge",
    );

    rmSync(pdfPath);
    assert.throws(
      () => registry.readAuthorizedBytes(pdfPath),
      (err) => desktopErrorCode(err) === "pathGone",
    );
    assert.equal(inferMimeTypeFromPath("/a/b/foo.TSX"), "text/typescript");
    assert.equal(inferMimeTypeFromPath("/a/b/archive.unknownext"), "application/octet-stream");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
