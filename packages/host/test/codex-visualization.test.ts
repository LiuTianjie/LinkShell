import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readCodexVisualization } from "../src/drivers/codex/visualization.js";

it("only resolves HTML owned by this Codex thread, including nested fragments", async () => {
  const home = await mkdtemp(join(tmpdir(), "linkshell-vis-"));
  try {
    const session = { agent: "codex", nativeId: "00000000-0000-7000-8000-000000000000" };
    const root = join(home, "visualizations", "1970", "01", "01", session.nativeId);
    await mkdir(join(root, "plots"), { recursive: true });
    await writeFile(join(root, "plots", "a.html"), "<p>plot</p>");
    await writeFile(join(home, "outside.html"), "private");
    expect(await readCodexVisualization(session, "plots/a.html", home)).toEqual({ html: "<p>plot</p>" });
    await expect(readCodexVisualization(session, join(home, "outside.html"), home)).rejects.toThrow();
    if (process.platform !== "win32") {
      await symlink(join(home, "outside.html"), join(root, "linked.html"));
      await expect(readCodexVisualization(session, "linked.html", home)).rejects.toThrow();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
