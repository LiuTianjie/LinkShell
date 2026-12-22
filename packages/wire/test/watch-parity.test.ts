import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { terminalState } from "../src/live-activity.js";
import type { SessionSummary, TerminalInfo } from "../src/model.js";
import type { TextLocale } from "../src/text.js";
import { buildWatchSnapshot } from "../src/watch.js";

const LOCALES: TextLocale[] = ["zh", "en", "ja"];

interface ParityFixtureCase {
  name: string;
  online: boolean;
  sessions: SessionSummary[];
  terminals: TerminalInfo[];
  expected: {
    waitingCount: number;
    runningCount: number;
    failedCount: number;
    completedCount: number;
    terminalPhases: Record<string, string>;
  };
}

const makeSession = (overrides: Partial<SessionSummary> & { id: string }): SessionSummary => ({
  nativeId: overrides.id,
  agent: "codex",
  cwd: "/Users/dev/LinkShell",
  state: "running",
  title: overrides.id,
  archived: false,
  createdAt: 1000,
  updatedAt: 2000,
  lastSeq: 1,
  pendingPermissions: 0,
  ...overrides,
});

const makeTerminal = (overrides: Partial<TerminalInfo> & { id: string; title: string }): TerminalInfo => ({
  cwd: "/Users/dev/LinkShell",
  cols: 80,
  rows: 24,
  createdAt: 1000,
  activeAt: 2000,
  ...overrides,
});

const PARITY_FIXTURES: ParityFixtureCase[] = [
  {
    name: "idle Unix and Windows shells are NOT counted as running",
    online: true,
    sessions: [],
    terminals: [
      makeTerminal({ id: "t-zsh", title: "-zsh" }),
      makeTerminal({ id: "t-bash", title: "bash" }),
      makeTerminal({ id: "t-sh", title: "sh" }),
      makeTerminal({ id: "t-fish", title: "fish" }),
      makeTerminal({ id: "t-dash", title: "dash" }),
      makeTerminal({ id: "t-ksh", title: "ksh" }),
      makeTerminal({ id: "t-csh", title: "csh" }),
      makeTerminal({ id: "t-tcsh", title: "tcsh" }),
      makeTerminal({ id: "t-nu", title: "nu" }),
      makeTerminal({ id: "t-pwsh", title: "pwsh.exe" }),
      makeTerminal({ id: "t-ps", title: "PowerShell.exe" }),
      makeTerminal({ id: "t-cmd", title: "cmd.exe" }),
      makeTerminal({ id: "t-zsh-arg", title: "zsh -l" }),
      makeTerminal({ id: "t-empty", title: "" }),
    ],
    expected: {
      waitingCount: 0,
      runningCount: 0,
      failedCount: 0,
      completedCount: 0,
      terminalPhases: {
        "t-zsh": "completed",
        "t-bash": "completed",
        "t-sh": "completed",
        "t-fish": "completed",
        "t-dash": "completed",
        "t-ksh": "completed",
        "t-csh": "completed",
        "t-tcsh": "completed",
        "t-nu": "completed",
        "t-pwsh": "completed",
        "t-ps": "completed",
        "t-cmd": "completed",
        "t-zsh-arg": "completed",
        "t-empty": "completed",
      },
    },
  },
  {
    name: "busy commands (including shell-prefixed tool names) count in runningCount, and non-zero exits count in failedCount",
    online: true,
    sessions: [
      makeSession({ id: "s-run", state: "running" }),
      makeSession({ id: "s-err", state: "error" }),
      makeSession({ id: "s-wait", state: "waiting", pendingPermissions: 1 }),
      makeSession({ id: "s-idle", state: "idle" }),
      makeSession({ id: "s-arch", state: "running", archived: true }),
    ],
    terminals: [
      makeTerminal({ id: "t-vitest", title: "vitest", command: "pnpm test", activeAt: 5000 }),
      makeTerminal({ id: "t-shfmt", title: "shfmt", command: "shfmt -w .", activeAt: 4900 }),
      makeTerminal({ id: "t-lsp", title: "bash-language-server", activeAt: 4800 }),
      makeTerminal({ id: "t-idle-shell", title: "-zsh", activeAt: 4700 }),
      makeTerminal({ id: "t-ok", title: "pnpm", exitCode: 0, activeAt: 4600 }),
      makeTerminal({ id: "t-fail", title: "cargo", exitCode: 101, activeAt: 4500 }),
      makeTerminal({ id: "t-int", title: "node", interrupted: true, exitCode: 1, activeAt: 4400 }),
    ],
    expected: {
      waitingCount: 1,
      runningCount: 4, // 1 running session + 3 busy terminals (vitest, shfmt, bash-language-server)
      failedCount: 2, // 1 error session + 1 failed terminal (t-fail; t-int is interrupted so NOT failed!)
      completedCount: 1, // 1 idle session
      terminalPhases: {
        "t-vitest": "running",
        "t-shfmt": "running",
        "t-lsp": "running",
        "t-idle-shell": "completed",
        "t-ok": "completed",
        "t-fail": "failed",
        "t-int": "completed",
      },
    },
  },
  {
    name: "running session with asyncQuestions counts as waiting, not running, and offline preserves counts while marking phases stale",
    online: false,
    sessions: [
      makeSession({
        id: "s-async",
        state: "running",
        asyncQuestions: [{ id: "q1", title: "Continue?", options: ["Yes"] }],
      }),
      makeSession({ id: "s-run", state: "running" }),
      makeSession({ id: "s-unknown", state: "unknown" }),
      makeSession({ id: "s-offline", state: "offline" }),
    ],
    terminals: [
      makeTerminal({ id: "t-node", title: "node", activeAt: 3000 }),
      makeTerminal({ id: "t-fail", title: "make", exitCode: 2, activeAt: 2000 }),
      makeTerminal({ id: "t-zsh", title: "zsh", activeAt: 1000 }),
    ],
    expected: {
      waitingCount: 1,
      runningCount: 2, // s-run + t-node
      failedCount: 1, // t-fail
      completedCount: 0,
      terminalPhases: {
        "t-node": "stale",
        "t-fail": "stale",
        "t-zsh": "stale",
      },
    },
  },
  {
    name: "activity, idle and ended terminals say the same words on both sides",
    online: true,
    sessions: [
      makeSession({ id: "s-think", state: "running", activity: { kind: "thinking" } }),
      makeSession({ id: "s-read", state: "running", activity: { kind: "tool", toolKind: "read", title: "Read src/app.ts" } }),
      makeSession({ id: "s-bare", state: "running" }),
      makeSession({ id: "s-done", state: "idle" }),
      makeSession({ id: "s-err", state: "error" }),
      makeSession({ id: "s-ask", state: "waiting", pendingPermissions: 1 }),
    ],
    terminals: [
      makeTerminal({ id: "t-int", title: "node", interrupted: true, activeAt: 3000 }),
      makeTerminal({ id: "t-exit", title: "make", exitCode: 2, activeAt: 2900 }),
      makeTerminal({ id: "t-ok", title: "pnpm", exitCode: 0, activeAt: 2800 }),
      makeTerminal({ id: "t-run", title: "vitest", command: "pnpm test", activeAt: 2700 }),
      makeTerminal({ id: "t-idle", title: "-zsh", activeAt: 2600 }),
    ],
    expected: {
      waitingCount: 1,
      runningCount: 4, // three running sessions + t-run
      failedCount: 2, // s-err + t-exit
      completedCount: 1,
      terminalPhases: {
        "t-int": "completed",
        "t-exit": "failed",
        "t-ok": "completed",
        "t-run": "running",
        "t-idle": "completed",
      },
    },
  },
];

describe("Watch snapshot runningCount / failedCount parity (TS wire <-> Swift WatchSnapshotBuilder)", () => {
  it.each(PARITY_FIXTURES)("TypeScript wire matches expected counts & phases: $name", (fixture) => {
    const snapshot = buildWatchSnapshot("Mac", fixture.sessions, fixture.terminals, fixture.online, {
      computerKey: "relay:mac-1",
    });
    expect({
      waitingCount: snapshot.waitingCount,
      runningCount: snapshot.runningCount,
      failedCount: snapshot.failedCount,
      completedCount: snapshot.completedCount,
    }).toEqual({
      waitingCount: fixture.expected.waitingCount,
      runningCount: fixture.expected.runningCount,
      failedCount: fixture.expected.failedCount,
      completedCount: fixture.expected.completedCount,
    });
    for (const terminal of fixture.terminals) {
      const state = terminalState(terminal);
      const expectedPhase = !fixture.online
        ? "stale"
        : state.failed
          ? "failed"
          : state.busy
            ? "running"
            : "completed";
      expect(expectedPhase).toBe(fixture.expected.terminalPhases[terminal.id]);
    }
    for (const card of snapshot.terminals) {
      expect(card.phase).toBe(fixture.expected.terminalPhases[card.id]);
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "Swift WatchSnapshotBuilder matches TypeScript wire 100% across all shared JSON parity fixtures",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "linkshell-watch-parity-"));
      const swiftDir = resolve(import.meta.dirname, "../../../apps/client/plugins/watch");
      try {
        const fixturesPath = join(dir, "fixtures.json");
        writeFileSync(
          fixturesPath,
          JSON.stringify(
            PARITY_FIXTURES.map((fixture) => ({
              name: fixture.name,
              online: fixture.online,
              sessions: fixture.sessions,
              terminals: fixture.terminals,
            })),
          ),
        );

        const models = readFileSync(join(swiftDir, "WatchModels.swift"), "utf8")
          .split("public struct WatchQuickPrompt")[0]!
          .replace("import SwiftUI\n", "")
          .replace("import UIKit\n", "");
        writeFileSync(join(dir, "Models.swift"), models);
        writeFileSync(
          join(dir, "main.swift"),
          String.raw`import Foundation
let fixturePath = CommandLine.arguments[1]
let data = try Data(contentsOf: URL(fileURLWithPath: fixturePath))
let fixtures = try JSONSerialization.jsonObject(with: data) as! [[String: Any]]
let identity = try WatchIdentity().peer
let machine = WatchMachine(id: identity.id, signKey: identity.signKey, boxKey: identity.boxKey, name: "Mac", platform: "darwin", online: true, via: "paired")
var results: [[String: Any]] = []
for fixture in fixtures {
  var words: [String: Any] = [:]
  let online = fixture["online"] as! Bool
  let sessionsList = fixture["sessions"] as! [[String: Any]]
  let terminalsList = fixture["terminals"] as! [[String: Any]]
  var sessions: [String: [String: Any]] = [:]
  for s in sessionsList { sessions[s["id"] as! String] = s }
  var terminals: [String: [String: Any]] = [:]
  for t in terminalsList { terminals[t["id"] as! String] = t }
  for language in WatchLanguage.allCases {
    let json = try WatchSnapshotBuilder.snapshot(
      gateway: URL(string: "https://example.com")!, machine: machine, machines: [machine], online: online,
      sessions: sessions, terminals: terminals, histories: [:], outputs: [:], info: [:], projects: [], language: language
    )
    let decoded = try JSONDecoder().decode(WatchSnapshot.self, from: Data(json.utf8))
    var cards: [String: String] = [:]
    for card in decoded.terminals { cards[card.id] = card.title + "|" + card.subtitle }
    var subtitles: [String: String] = [:]
    for card in decoded.sessions where card.phase != "stale" { subtitles[card.id] = card.subtitle }
    words[language.rawValue] = ["terminals": cards, "sessions": subtitles]
  }
  let json = try WatchSnapshotBuilder.snapshot(
    gateway: URL(string: "https://example.com")!,
    machine: machine,
    machines: [machine],
    online: online,
    sessions: sessions,
    terminals: terminals,
    histories: [:],
    outputs: [:],
    info: [:],
    projects: []
  )
  let snapshot = try JSONDecoder().decode(WatchSnapshot.self, from: Data(json.utf8))
  var phases: [String: String] = [:]
  for card in snapshot.terminals { phases[card.id] = card.phase }
  results.append([
    "name": fixture["name"] as! String,
    "waitingCount": snapshot.waitingCount,
    "runningCount": snapshot.runningCount,
    "failedCount": snapshot.failedCount,
    "completedCount": snapshot.completedCount,
    "terminalPhases": phases,
    "words": words,
  ])
}
let out = try JSONSerialization.data(withJSONObject: results)
print(String(decoding: out, as: UTF8.self))
`,
        );

        const binary = join(dir, "parity");
        execFileSync(
          "xcrun",
          [
            "swiftc",
            join(swiftDir, "WatchLanguage.swift"),
            join(swiftDir, "WatchCrypto.swift"),
            join(swiftDir, "WatchRelay.swift"),
            join(swiftDir, "WatchSnapshotBuilder.swift"),
            join(dir, "Models.swift"),
            join(dir, "main.swift"),
            "-o",
            binary,
          ],
          { stdio: "pipe" },
        );

        const stdout = execFileSync(binary, [fixturesPath], { encoding: "utf8" });
        const swiftResults = JSON.parse(stdout) as Array<{
          name: string;
          waitingCount: number;
          runningCount: number;
          failedCount: number;
          completedCount: number;
          terminalPhases: Record<string, string>;
          words: Record<TextLocale, { terminals: Record<string, string>; sessions: Record<string, string> }>;
        }>;

        expect(swiftResults).toHaveLength(PARITY_FIXTURES.length);
        for (const [index, fixture] of PARITY_FIXTURES.entries()) {
          const tsSnapshot = buildWatchSnapshot("Mac", fixture.sessions, fixture.terminals, fixture.online, {
            computerKey: "relay:mac-1",
          });
          const swift = swiftResults[index]!;
          expect(swift.name).toBe(fixture.name);
          expect({
            waitingCount: swift.waitingCount,
            runningCount: swift.runningCount,
            failedCount: swift.failedCount,
            completedCount: swift.completedCount,
          }).toEqual({
            waitingCount: tsSnapshot.waitingCount,
            runningCount: tsSnapshot.runningCount,
            failedCount: tsSnapshot.failedCount,
            completedCount: tsSnapshot.completedCount,
          });
          for (const card of tsSnapshot.terminals) {
            expect(swift.terminalPhases[card.id]).toBe(card.phase);
          }
          expect(swift.terminalPhases).toEqual(fixture.expected.terminalPhases);
          // The watch's own snapshot says what the phone's would, in each of the three languages.
          for (const locale of LOCALES) {
            const phone = buildWatchSnapshot("Mac", fixture.sessions, fixture.terminals, fixture.online, {
              computerKey: "relay:mac-1",
              locale,
            });
            const terminals = Object.fromEntries(phone.terminals.map((card) => [card.id, `${card.title}|${card.subtitle}`]));
            const sessions = Object.fromEntries(
              phone.sessions.filter((card) => card.phase !== "stale").map((card) => [card.id, card.subtitle]),
            );
            // The phone keeps fewer cards than the watch: compare the ones it keeps.
            const pick = (all: Record<string, string>, keys: Record<string, string>) =>
              Object.fromEntries(Object.keys(keys).map((id) => [id, all[id]]));
            expect(
              { terminals: pick(swift.words[locale].terminals, terminals), sessions: pick(swift.words[locale].sessions, sessions) },
              `${fixture.name} (${locale})`,
            ).toEqual({ terminals, sessions });
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
