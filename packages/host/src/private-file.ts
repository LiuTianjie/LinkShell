import { chmodSync, closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

/**
 * Replaces a file only the user may read, whole or not at all: a crash midway leaves the old
 * content, never a truncated identity or device list.
 */
export function writePrivateFileAtomic(path: string, content: string): void {
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeFileSync(fd, content, "utf8");
    try {
      fsyncSync(fd);
    } catch {
      // Ignore fsync failures on filesystems that don't support syncing individual files.
    }
    closeSync(fd);
    fd = undefined;
    if (process.platform !== "win32") {
      try {
        chmodSync(temp, 0o600);
      } catch {
        // Ignore chmod failures on exotic filesystems.
      }
    }
    renameSync(temp, path);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on cleanup path.
      }
    }
    try {
      rmSync(temp, { force: true });
    } catch {
      // Ignore temp cleanup error.
    }
    throw error;
  }
}
