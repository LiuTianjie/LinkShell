import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deletePath, downloadFile, listDirectory, listVolumes, makeDirectory, normalizeHostPath, readFile, renamePath, searchDirectories, uploadFile, writeTextFile } from "../src/fs.js";
import { startHost } from "../src/host.js";
import { connectHost } from "../src/rpc/client.js";

describe("fs.list", () => {
  it("downloads original binary bytes in chunks beyond the preview limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-download-"));
    const path = join(root, "movie.mp4");
    const content = Buffer.from([0, 255, 0x80, 1, 2, 3, 4]);
    writeFileSync(path, content);
    const first = await downloadFile({ path, offset: 0, maxBytes: 3 });
    const second = await downloadFile({ path, offset: first.nextOffset, maxBytes: 10, revision: first.revision });
    expect(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(second.data, "base64")])).toEqual(content);
    expect(first.done).toBe(false);
    expect(second).toMatchObject({ done: true, size: content.length, nextOffset: content.length, revision: first.revision });
    truncateSync(path, 32 * 1024 * 1024);
    await expect(readFile({ path, maxBytes: 100 })).rejects.toMatchObject({ appCode: "too_large" });
    const tail = await downloadFile({ path, offset: 32 * 1024 * 1024 - 8, maxBytes: 100 });
    expect(Buffer.from(tail.data, "base64")).toEqual(Buffer.alloc(8));
    expect(tail.done).toBe(true);
  });

  it("handles empty downloads and rejects directories, missing files, and changed revisions", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-download-"));
    const path = join(root, "empty.bin");
    writeFileSync(path, "");
    const empty = await downloadFile({ path, offset: 0, maxBytes: 10 });
    expect(empty).toMatchObject({ size: 0, data: "", nextOffset: 0, done: true });
    writeFileSync(path, "changed");
    await expect(downloadFile({ path, offset: 0, maxBytes: 10, revision: empty.revision })).rejects.toThrow("文件已变化");
    await expect(downloadFile({ path, offset: 100, maxBytes: 10 })).rejects.toThrow("下载位置");
    await expect(downloadFile({ path: root, offset: 0, maxBytes: 10 })).rejects.toThrow();
    await expect(downloadFile({ path: join(root, "missing"), offset: 0, maxBytes: 10 })).rejects.toThrow();
  });

  it("lists subdirectories, projects first, hidden ones only on request", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-fs-"));
    for (const name of ["zeta", "alpha", ".secret", "app"]) mkdirSync(join(root, name));
    writeFileSync(join(root, "app", "package.json"), "{}");
    writeFileSync(join(root, "file.txt"), "");
    const listed = await listDirectory({ path: root, hidden: false });
    expect(listed.entries.map((e) => [e.name, Boolean(e.project)])).toEqual([
      ["app", true],
      ["alpha", false],
      ["zeta", false],
    ]);
    expect(listed.parent).toBeTruthy();
    expect((await listDirectory({ path: root, hidden: true })).entries.some((e) => e.name === ".secret")).toBe(true);
    await expect(listDirectory({ path: join(root, "missing"), hidden: false })).rejects.toThrow();
  });

  it("discovers mounted macOS external volumes while skipping system/root entries, and searches them", async () => {
    const fakeVolumes = mkdtempSync(join(tmpdir(), "lsh-volumes-"));
    const fakeHome = mkdtempSync(join(tmpdir(), "lsh-home-"));
    try {
      const extDisk = join(fakeVolumes, "m4-external");
      mkdirSync(join(extDisk, "Projects", "tifenxia-ai"), { recursive: true });
      writeFileSync(join(extDisk, "Projects", "tifenxia-ai", "package.json"), "{}");
      mkdirSync(join(fakeVolumes, "Recovery"));
      mkdirSync(join(fakeVolumes, ".timemachine"));
      symlinkSync("/", join(fakeVolumes, "Macintosh HD"));

      const volumes = await listVolumes({ platform: "darwin", volumesDir: fakeVolumes, home: fakeHome });
      expect(volumes).toEqual([{ name: "m4-external", path: extDisk }]);

      const searched = await searchDirectories(
        { query: "tifenxia", limit: 20 },
        2000,
        { home: fakeHome, volumes },
      );
      expect(searched.entries).toEqual([
        { name: "tifenxia-ai", path: join(extDisk, "Projects", "tifenxia-ai"), project: true },
      ]);
    } finally {
      rmSync(fakeVolumes, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("reads text, images and refuses binaries", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-read-"));
    writeFileSync(join(root, "CHANGELOG.md"), "# 0.2.79\n- 修复");
    writeFileSync(join(root, "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(root, "anim.gif"), Buffer.from("GIF89a\x01\x00\x01\x00", "latin1"));
    writeFileSync(join(root, "blob.bin"), Buffer.from([1, 0, 2, 0]));
    writeFileSync(join(root, "big.txt"), "x".repeat(100));
    expect(await readFile({ path: join(root, "CHANGELOG.md"), maxBytes: 1000 })).toMatchObject({ kind: "text", text: "# 0.2.79\n- 修复", truncated: false });
    expect(await readFile({ path: join(root, "a.png"), maxBytes: 1000 })).toMatchObject({ kind: "image", mimeType: "image/png" });
    expect(await readFile({ path: join(root, "anim.gif"), maxBytes: 1000 })).toMatchObject({ kind: "image", mimeType: "image/gif" });
    expect(await readFile({ path: join(root, "blob.bin"), maxBytes: 1000 })).toMatchObject({ kind: "binary" });
    expect(await readFile({ path: join(root, "big.txt"), maxBytes: 10 })).toMatchObject({ truncated: true, text: "x".repeat(10) });
    await expect(readFile({ path: root, maxBytes: 10 })).rejects.toThrow();

    // Conditional knownRevision returns unchanged:true without payload until file changes on disk.
    const initial = await readFile({ path: join(root, "CHANGELOG.md"), maxBytes: 1000 });
    const revalidated = await readFile({
      path: join(root, "CHANGELOG.md"),
      maxBytes: 1000,
      knownRevision: { size: initial.size, modifiedAt: initial.modifiedAt },
    });
    expect(revalidated).toMatchObject({
      unchanged: true,
      size: initial.size,
      modifiedAt: initial.modifiedAt,
      kind: "text",
    });
    expect(revalidated.text).toBeUndefined();

    writeFileSync(join(root, "CHANGELOG.md"), "# 0.2.80\n- 更新内容");
    const afterEdit = await readFile({
      path: join(root, "CHANGELOG.md"),
      maxBytes: 1000,
      knownRevision: { size: initial.size, modifiedAt: initial.modifiedAt },
    });
    expect(afterEdit.unchanged).toBeUndefined();
    expect(afterEdit.text).toBe("# 0.2.80\n- 更新内容");
  });

  it("normalizes leading-slash Windows drive paths on win32 without altering POSIX or UNC paths", () => {
    expect(normalizeHostPath("/D:/DEV/xian/_artifacts/attack-effects-v82.html", "win32")).toBe(
      "D:/DEV/xian/_artifacts/attack-effects-v82.html",
    );
    expect(normalizeHostPath("///C:\\Users\\dev\\demo.gif", "win32")).toBe("C:\\Users\\dev\\demo.gif");
    expect(normalizeHostPath("\\\\server\\share\\demo.gif", "win32")).toBe("\\\\server\\share\\demo.gif");
    expect(normalizeHostPath("/D:/DEV/xian/a.html", "darwin")).toBe("/D:/DEV/xian/a.html");
    expect(normalizeHostPath("/Users/dev/a.html", "linux")).toBe("/Users/dev/a.html");
  });

  it("lists a project's files after its directories, when asked", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-files-"));
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "README.md"), "hello");
    writeFileSync(join(root, "a.ts"), "x");
    writeFileSync(join(root, ".env"), "SECRET=1");
    expect((await listDirectory({ path: root, hidden: false })).entries.map((e) => e.name)).toEqual(["docs", "src"]);
    const listing = await listDirectory({ path: root, hidden: false, files: true });
    expect(listing.entries.map((e) => e.name)).toEqual(["docs", "src", "a.ts", "README.md"]);
    expect(listing.entries[3]).toMatchObject({ file: true, size: 5, path: join(root, "README.md") });
    expect(listing.truncated).toBeUndefined();
    expect((await listDirectory({ path: root, hidden: true, files: true })).entries.map((e) => e.name)).toContain(".env");
  });

  it("reads text a part at a time, never splitting a character", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-parts-"));
    const content = "日志".repeat(500) + "end";
    writeFileSync(join(root, "log.txt"), content);
    let text = "";
    let offset = 0;
    let parts = 0;
    for (;;) {
      const part = await readFile({ path: join(root, "log.txt"), offset, maxBytes: 100 });
      expect(part.text).not.toContain("\uFFFD");
      text += part.text;
      parts += 1;
      if (!part.truncated) {
        expect(part.nextOffset).toBeUndefined();
        break;
      }
      offset = part.nextOffset!;
    }
    expect(text).toBe(content);
    expect(parts).toBeGreaterThan(20);
    // A binary file stays binary wherever the part starts.
    writeFileSync(join(root, "blob.bin"), Buffer.concat([Buffer.from([1, 0, 2, 0]), Buffer.from("text after".repeat(100))]));
    expect(await readFile({ path: join(root, "blob.bin"), offset: 500, maxBytes: 100 })).toMatchObject({ kind: "binary" });
  });

  it("refuses files too big to look at on a phone", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-big-"));
    writeFileSync(join(root, "huge.log"), "");
    truncateSync(join(root, "huge.log"), 21 * 1024 * 1024);
    writeFileSync(join(root, "huge.png"), "");
    truncateSync(join(root, "huge.png"), 11 * 1024 * 1024);
    writeFileSync(join(root, "ok.log"), "");
    truncateSync(join(root, "ok.log"), 3 * 1024 * 1024);
    await expect(readFile({ path: join(root, "huge.log"), maxBytes: 1000 })).rejects.toMatchObject({ appCode: "too_large", message: expect.stringContaining("21 MB") });
    await expect(readFile({ path: join(root, "huge.png"), maxBytes: 1000 })).rejects.toMatchObject({ appCode: "too_large" });
    // Within the limit: the listing shows its size, reading it returns one part.
    expect(await readFile({ path: join(root, "ok.log"), maxBytes: 1000 })).toMatchObject({ kind: "binary", size: 3 * 1024 * 1024 });
  });

  it("saves uploads without overwriting, and makes folders", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-up-"));
    const data = Buffer.from("hello").toString("base64");
    const first = await uploadFile({ dir: root, name: "photo.jpg", data });
    const second = await uploadFile({ dir: root, name: "photo.jpg", data: Buffer.from("again").toString("base64") });
    expect(first).toEqual({ path: join(root, "photo.jpg"), size: 5 });
    expect(second.path).toBe(join(root, "photo 2.jpg"));
    expect(readFileSync(first.path, "utf8")).toBe("hello");
    // A name can't climb out of the directory.
    expect((await uploadFile({ dir: root, name: "../escape.txt", data })).path).toBe(join(root, ".._escape.txt"));
    await expect(uploadFile({ dir: join(root, "missing"), name: "a", data })).rejects.toThrow(/找不到文件夹/);

    expect(await makeDirectory({ parent: root, name: "assets" })).toEqual({ path: join(root, "assets") });
    await expect(makeDirectory({ parent: root, name: "assets" })).rejects.toThrow(/已经有同名/);
    await expect(makeDirectory({ parent: root, name: ".." })).rejects.toThrow(/名称无效/);
  });

  it("caps fs.list directory listings at 1000 entries even when files:false", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-many-dirs-"));
    for (let i = 0; i < 1005; i++) {
      mkdirSync(join(root, `dir-${String(i).padStart(4, "0")}`));
    }
    const listed = await listDirectory({ path: root, hidden: false, files: false });
    expect(listed.entries).toHaveLength(1000);
    expect(listed.truncated).toBe(true);
  });

  it("supports chunked uploads via offset + appendPath while blocking offset mismatches and symlink escapes", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-chunk-up-"));
    const outside = mkdtempSync(join(tmpdir(), "lsh-outside-up-"));
    const secret = join(outside, "secret.bin");
    writeFileSync(secret, "keep");
    symlinkSync(secret, join(root, "sym.bin"));

    const part1 = Buffer.from("Hello, ");
    const part2 = Buffer.from("chunked ");
    const part3 = Buffer.from("world!");

    await expect(
      uploadFile({ dir: root, name: "video.bin", data: part1.toString("base64"), offset: 5 }),
    ).rejects.toMatchObject({ appCode: "invalid_params" });

    const c1 = await uploadFile({ dir: root, name: "video.bin", data: part1.toString("base64"), offset: 0 });
    expect(c1).toEqual({ path: join(root, "video.bin"), size: part1.length });

    // Wrong offset is rejected without corrupting file.
    await expect(
      uploadFile({ dir: root, name: "video.bin", data: part2.toString("base64"), offset: 99, appendPath: c1.path }),
    ).rejects.toMatchObject({ appCode: "invalid_params" });

    const c2 = await uploadFile({
      dir: root,
      name: "video.bin",
      data: part2.toString("base64"),
      offset: c1.size,
      appendPath: c1.path,
    });
    const c3 = await uploadFile({
      dir: root,
      name: "video.bin",
      data: part3.toString("base64"),
      offset: c2.size,
      appendPath: c1.path,
    });
    expect(c3.size).toBe(part1.length + part2.length + part3.length);
    expect(readFileSync(c1.path, "utf8")).toBe("Hello, chunked world!");

    // Path traversal and symlink append targets are rejected.
    await expect(
      uploadFile({ dir: root, name: "secret.bin", data: part1.toString("base64"), offset: 4, appendPath: secret }),
    ).rejects.toMatchObject({ appCode: "invalid_params" });
    await expect(
      uploadFile({ dir: root, name: "sym.bin", data: part1.toString("base64"), offset: 4, appendPath: join(root, "sym.bin") }),
    ).rejects.toMatchObject({ appCode: "invalid_params" });
    expect(readFileSync(secret, "utf8")).toBe("keep");
  });

  it("fs.write saves text atomically, keeps the mode and reports the new revision", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-write-"));
    const path = join(root, "script.sh");
    writeFileSync(path, "echo old\n");
    if (process.platform !== "win32") chmodSync(path, 0o755);
    const before = await readFile({ path, maxBytes: 1000 });
    const saved = await writeTextFile({ path, text: "echo 新\n", expectedModifiedAt: before.modifiedAt });
    expect(readFileSync(path, "utf8")).toBe("echo 新\n");
    expect(saved).toMatchObject({ path, size: Buffer.byteLength("echo 新\n") });
    expect(saved.modifiedAt).toBe(statSync(path).mtimeMs);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o755);
    expect(readdirSync(root)).toEqual(["script.sh"]);
    // A new file in an existing folder is fine without a revision.
    await writeTextFile({ path: join(root, "new.txt"), text: "hi" });
    expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("hi");
  });

  it("fs.write refuses a file changed on disk since it was read", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-write-"));
    const path = join(root, "a.txt");
    writeFileSync(path, "one");
    const read = await readFile({ path, maxBytes: 100 });
    writeFileSync(path, "agent edit");
    const { utimesSync } = await import("node:fs");
    utimesSync(path, new Date(), new Date(read.modifiedAt + 5000));
    await expect(writeTextFile({ path, text: "mine", expectedModifiedAt: read.modifiedAt })).rejects.toMatchObject({ appCode: "conflict" });
    expect(readFileSync(path, "utf8")).toBe("agent edit");
    await expect(writeTextFile({ path: join(root, "gone.txt"), text: "x", expectedModifiedAt: read.modifiedAt })).rejects.toMatchObject({ appCode: "conflict" });
  });

  it("fs.write stays out of missing folders, directories, symlinks and relative paths", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-write-"));
    await expect(writeTextFile({ path: join(root, "missing", "a.txt"), text: "x" })).rejects.toMatchObject({ appCode: "not_found" });
    expect(() => statSync(join(root, "missing"))).toThrow();
    mkdirSync(join(root, "dir"));
    await expect(writeTextFile({ path: join(root, "dir"), text: "x" })).rejects.toMatchObject({ appCode: "invalid_params" });
    await expect(writeTextFile({ path: "relative.txt", text: "x" })).rejects.toMatchObject({ appCode: "invalid_params" });
    if (process.platform !== "win32") {
      const outside = mkdtempSync(join(tmpdir(), "lsh-outside-"));
      writeFileSync(join(outside, "target.txt"), "keep");
      symlinkSync(join(outside, "target.txt"), join(root, "link.txt"));
      await expect(writeTextFile({ path: join(root, "link.txt"), text: "x" })).rejects.toMatchObject({ appCode: "invalid_params" });
      expect(readFileSync(join(outside, "target.txt"), "utf8")).toBe("keep");
    }
  });

  it("fs.rename moves files/directories, enforces overwrite, and guards protected paths", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-rename-"));
    try {
      const src = join(root, "alpha.txt");
      const sub = join(root, "nested");
      mkdirSync(sub);
      writeFileSync(src, "hello world");

      const moved = await renamePath({ from: src, to: join(sub, "beta.txt") }, { allowedRoots: [root] });
      expect(moved.path).toBe(join(sub, "beta.txt"));
      expect(existsSync(src)).toBe(false);
      expect(readFileSync(join(sub, "beta.txt"), "utf8")).toBe("hello world");

      // Refuse overwrite by default, allow when overwrite: true.
      const extra = join(root, "extra.txt");
      writeFileSync(extra, "new content");
      await expect(renamePath({ from: extra, to: join(sub, "beta.txt") }, { allowedRoots: [root] })).rejects.toMatchObject({ appCode: "conflict" });
      await renamePath({ from: extra, to: join(sub, "beta.txt"), overwrite: true }, { allowedRoots: [root] });
      expect(readFileSync(join(sub, "beta.txt"), "utf8")).toBe("new content");

      // Prevent moving a directory into itself, relative paths, and allowedRoots escapes.
      await expect(renamePath({ from: sub, to: join(sub, "inside") })).rejects.toMatchObject({ appCode: "invalid_params" });
      await expect(renamePath({ from: "rel.txt", to: join(root, "b.txt") })).rejects.toMatchObject({ appCode: "invalid_params" });
      await expect(renamePath({ from: join(sub, "beta.txt"), to: join(tmpdir(), "outside.txt") }, { allowedRoots: [root] })).rejects.toMatchObject({ appCode: "invalid_params" });
      await expect(renamePath({ from: "/", to: join(root, "slash") })).rejects.toMatchObject({ appCode: "invalid_params" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fs.delete removes files and directories with recursive and root safety guards", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsh-delete-"));
    try {
      const file = join(root, "temp.txt");
      writeFileSync(file, "bye");
      await expect(deletePath({ path: file }, { allowedRoots: [root] })).resolves.toEqual({ deleted: true });
      expect(existsSync(file)).toBe(false);

      const dir = join(root, "folder");
      mkdirSync(join(dir, "child"), { recursive: true });
      writeFileSync(join(dir, "child", "a.txt"), "1");
      await expect(deletePath({ path: dir }, { allowedRoots: [root] })).rejects.toMatchObject({ appCode: "invalid_params" });
      expect(existsSync(dir)).toBe(true);

      await expect(deletePath({ path: dir, recursive: true }, { allowedRoots: [root] })).resolves.toEqual({ deleted: true });
      expect(existsSync(dir)).toBe(false);

      await expect(deletePath({ path: "/" })).rejects.toMatchObject({ appCode: "invalid_params" });
      await expect(deletePath({ path: homedir(), recursive: true })).rejects.toMatchObject({ appCode: "invalid_params" });
      await expect(deletePath({ path: tmpdir(), recursive: true })).rejects.toMatchObject({ appCode: "invalid_params" });
      await expect(deletePath({ path: join(tmpdir(), "other") }, { allowedRoots: [root] })).rejects.toMatchObject({ appCode: "invalid_params" });
      await expect(deletePath({ path: join(root, "nonexistent") }, { allowedRoots: [root] })).rejects.toMatchObject({ appCode: "not_found" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exposes fs.rename and fs.delete over Host RPC", async () => {
    const home = mkdtempSync(join(tmpdir(), "lsh-rpc-home-"));
    const work = mkdtempSync(join(tmpdir(), "lsh-rpc-work-"));
    const host = await startHost({ home, version: "test", drivers: () => [], log: () => {} });
    const client = await connectHost(host.paths.hostSocket);
    try {
      const a = join(work, "a.txt");
      const b = join(work, "b.txt");
      writeFileSync(a, "rpc-body");

      const renamed = await client.call("fs.rename", { from: a, to: b });
      expect(renamed.path).toBe(b);
      expect(existsSync(a)).toBe(false);
      expect(readFileSync(b, "utf8")).toBe("rpc-body");

      const deleted = await client.call("fs.delete", { path: b });
      expect(deleted.deleted).toBe(true);
      expect(existsSync(b)).toBe(false);
    } finally {
      client.close();
      await host.stop();
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });
});

it("previews a large image without modifying its original and pages through oversized HTML", async () => {
  const { default: sharp } = await import("sharp");
  const { rmSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "lsh-preview-"));
  try {
    const path = join(root, "render.png");
    await sharp({ create: { width: 2400, height: 1900, channels: 3, background: "red" } }).png({ compressionLevel: 0 }).toFile(path);
    const image = await readFile({ path, maxBytes: 512_000 });
    expect(image.size).toBeGreaterThan(13 * 1024 * 1024 - 1024);
    expect(image).toMatchObject({ kind: "image", mimeType: "image/webp" });
    expect(await sharp(Buffer.from(image.data!, "base64")).metadata()).toMatchObject({ width: 1600 });
    const html = join(root, "large.html");
    writeFileSync(html, "<h1>Preview</h1>".padEnd(8192)); truncateSync(html, 22 * 1024 * 1024);
    expect(await readFile({ path: html, maxBytes: 32 })).toMatchObject({ kind: "text", truncated: true, nextOffset: 32 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
