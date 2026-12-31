import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_BYTES = 1024 * 1024;

/** Codex uses the UTC date embedded in the UUIDv7, not the date of the reply.
 * A directive is untrusted assistant text. Never pass it to the general file API.
 */
export async function readCodexVisualization(
  session: { agent: string; nativeId: string },
  file: string,
  home = process.env.CODEX_HOME || join(homedir(), ".codex"),
): Promise<{ html: string }> {
  const id = session.nativeId;
  const unavailable = new Error("无法读取此会话的可视化内容");
  if (session.agent !== "codex" || !/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[\da-f]{4}-[\da-f]{12}$/i.test(id)) throw unavailable;
  const date = new Date(parseInt(id.slice(0, 13).replace("-", ""), 16)).toISOString().slice(0, 10).split("-");
  const base = join(home, "visualizations", ...date, id);
  const part = isAbsolute(file) ? relative(base, file) : file;
  if (!/\.html$/i.test(part) || part.split(/[\\/]/).some(name =>
    !name || name.startsWith(".") || /[:\p{Cc}]/u.test(name)
  )) throw unavailable;
  try {
    const root = join(await realpath(home), "visualizations", ...date, id);
    const path = resolve(root, part);
    // Reject symlinks anywhere below CODEX_HOME, including a replaced thread directory.
    if (!path.startsWith(root + sep) || await realpath(path) !== path) throw unavailable;
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > MAX_BYTES) throw unavailable;
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw unavailable;
        offset += bytesRead;
      }
      return { html: new TextDecoder("utf8", { fatal: true }).decode(bytes) };
    } finally {
      await handle.close();
    }
  } catch {
    throw unavailable;
  }
}
