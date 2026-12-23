import { randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeTranscriptIndex, encodeProjectDir, findTranscript, TranscriptTail, transcriptCwd } from "../src/drivers/claude/transcript.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A Claude config directory with one session, as Claude files it: projects/<encoded cwd>/<id>.jsonl. */
function fixture() {
  const configDir = mkdtempSync(join(tmpdir(), "lsh-claude-moved-"));
  dirs.push(configDir);
  const sessionId = randomUUID();
  const before = join(configDir, "repo");
  const after = join(configDir, "repo", ".claude", "worktrees", "feature");
  const pathIn = (cwd: string) => join(configDir, "projects", encodeProjectDir(cwd), `${sessionId}.jsonl`);
  const line = (entry: Record<string, unknown>) => `${JSON.stringify({ sessionId, ...entry })}\n`;
  const said = (cwd: string, text: string) => line({ type: "user", uuid: randomUUID(), cwd, entrypoint: "cli", message: { role: "user", content: text } });
  const relocated = (cwd: string) => line({ type: "relocated", relocatedCwd: cwd });
  const write = (cwd: string, content: string) => {
    const path = pathIn(cwd);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  };
  const texts = (lines: string[]) => lines.map((raw) => (JSON.parse(raw) as { type: string; message?: { content: string } }).message?.content ?? `(${(JSON.parse(raw) as { type: string }).type})`);
  return { configDir, sessionId, before, after, pathIn, said, relocated, write, texts };
}

/** Sets a file's modification time `seconds` from now. */
function touch(path: string, seconds: number): void {
  const at = Date.now() / 1000 + seconds;
  utimesSync(path, at, at);
}

describe("a Claude session whose transcript moved to another project folder", () => {
  it("is found in the folder its relocated record names, though the copy left behind was written later", () => {
    const f = fixture();
    const start = f.said(f.before, "one") + f.relocated(f.after);
    const current = f.write(f.after, start + f.said(f.after, "two"));
    const left = f.write(f.before, start);
    // As found on a real computer: the copy in the old folder has the newer time and is the shorter one.
    touch(current, -3600);
    touch(left, 0);
    expect(findTranscript(f.configDir, f.sessionId, f.before)).toBe(current);
    expect(findTranscript(f.configDir, f.sessionId)).toBe(current);
    expect(new ClaudeTranscriptIndex(f.configDir).locate(f.sessionId, f.before)).toEqual({ status: "available", path: current });
    // The directory it works in now is the one the record names: the folder's own name can't be read back into a path.
    expect(transcriptCwd(current)).toBe(f.after);
  });

  it("is the copy written last when no record tells the copies apart, and the only copy whatever it says", () => {
    const f = fixture();
    const older = f.write(f.before, f.said(f.before, "one"));
    const newer = f.write(f.after, f.said(f.before, "one") + f.said(f.after, "two"));
    touch(older, -60);
    expect(findTranscript(f.configDir, f.sessionId, f.before)).toBe(newer);
    // (An older Claude writes no record: the directory is the one its messages name that files under that folder.)
    expect(transcriptCwd(newer)).toBe(f.after);

    const g = fixture();
    // Names a folder that has no copy: nothing to follow, the transcript is the one there is.
    const only = g.write(g.before, g.said(g.before, "one") + g.relocated(g.after));
    expect(findTranscript(g.configDir, g.sessionId, g.before)).toBe(only);
    expect(transcriptCwd(only)).toBe(g.before);
  });

  it("names no directory when nothing in the transcript files under its folder", () => {
    const f = fixture();
    const path = f.write(join(f.configDir, "somewhere-else"), f.said(f.before, "one") + JSON.stringify({ type: "relocated", sessionId: f.sessionId }) + "\n");
    expect(transcriptCwd(path)).toBeUndefined();
  });
});

describe("following a transcript that Claude moves", () => {
  function follow(locate: () => string | undefined, offset: number) {
    const lines: string[] = [];
    const moves: string[] = [];
    const tail = new TranscriptTail({ locate, offset, onLine: (raw) => lines.push(raw), onMoved: (path) => moves.push(path) });
    // (Polled by hand: as many looks as the tail needs to notice a file that stopped growing.)
    const polls = (count: number) => { for (let i = 0; i < count; i++) tail.poll(); };
    return { tail, lines, moves, polls };
  }

  it("goes on in the new file after a move, with every later line once", () => {
    const f = fixture();
    const old = f.write(f.before, f.said(f.before, "one"));
    const t = follow(() => findTranscript(f.configDir, f.sessionId, f.before), statSync(old).size);
    appendFileSync(old, f.said(f.before, "two"));
    t.polls(1);
    // /cd: the file itself goes to the new directory's folder, and Claude writes on there.
    const moved = f.pathIn(f.after);
    mkdirSync(dirname(moved), { recursive: true });
    renameSync(old, moved);
    appendFileSync(moved, f.relocated(f.after) + f.said(f.after, "three"));
    t.polls(3);
    expect(f.texts(t.lines)).toEqual(["two", "(relocated)", "three"]);
    expect(t.moves).toEqual([moved]);
    appendFileSync(moved, f.said(f.after, "four"));
    t.polls(1);
    expect(f.texts(t.lines)).toEqual(["two", "(relocated)", "three", "four"]);
  });

  it("leaves a copy that stopped growing for the one Claude writes now", () => {
    const f = fixture();
    const old = f.write(f.before, f.said(f.before, "one") + f.said(f.before, "two"));
    let current = old;
    const t = follow(() => current, 0);
    t.polls(1);
    expect(f.texts(t.lines)).toEqual(["one", "two"]);
    // Into a worktree: the old folder keeps its copy, and the session goes on in the new one.
    const copy = f.pathIn(f.after);
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(old, copy);
    appendFileSync(copy, f.relocated(f.after) + f.said(f.after, "three"));
    current = copy;
    t.polls(6);
    expect(f.texts(t.lines)).toEqual(["one", "two", "(relocated)", "three"]);
    expect(t.moves).toEqual([copy]);
  });

  it("switches at once when the file it reads says the session moved", () => {
    const f = fixture();
    const old = f.write(f.before, f.said(f.before, "one"));
    let current = old;
    const t = follow(() => current, statSync(old).size);
    t.polls(1);
    const copy = f.pathIn(f.after);
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(old, copy);
    appendFileSync(old, f.relocated(f.after));
    appendFileSync(copy, f.relocated(f.after) + f.said(f.after, "two"));
    current = copy;
    t.polls(2);
    expect(f.texts(t.lines)).toEqual(["(relocated)", "two"]);
    expect(t.moves).toEqual([copy]);
  });

  it("notices what another Claude wrote after a move while it is paused", () => {
    const f = fixture();
    const old = f.write(f.before, f.said(f.before, "one"));
    const t = follow(() => findTranscript(f.configDir, f.sessionId, f.before), statSync(old).size);
    t.tail.pause();
    const moved = f.pathIn(f.after);
    mkdirSync(dirname(moved), { recursive: true });
    renameSync(old, moved);
    appendFileSync(moved, f.said(f.after, "typed at the computer"));
    const written = () => t.tail.writtenMeanwhile((raw) => raw.includes("typed at the computer"));
    // (The first look finds the old file gone; the next one looks where the session is now.)
    expect([written(), written()]).toContain(true);
  });
});
