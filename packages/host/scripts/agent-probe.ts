// `pnpm --filter @linkshell/host agents:probe`: asks every agent installed here what it is (protocol, capabilities,
// sign-in methods, the fields of a session) and checks that its sessions are where the drivers look, then compares
// that with the baselines in test/real-agents/snapshots. An upstream release that changes any of it shows here, not
// as a user's sessions disappearing. How to run it and what to do with a difference: test/real-agents/README.md.
//
//   --baseline latest   compare with (or rewrite) snapshots/latest: upstream's newest release in a new home directory,
//                       `initialize` only. What CI runs. Without it: snapshots/, the versions installed here.
//   --initialize-only   what needs no sign-in and none of the user's data
//   --update            rewrite the baselines of the chosen set from this run
//   --cleanup           remove what the probe itself added to an agent's data directory (reported either way)
//   --agents a,b        only these agents
//   --require a,b       fail if one of these is not installed (CI: a failed install must not pass as "skipped")
//   --report <file>     also write the snapshots and the comparison as JSON
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addedTraces, agentsNamedIn, agentVersion, agyLayout, assertNoUserData, BASELINE_SETS, baselineSet, compareSnapshots, describeTrace, geminiProjectFolder, grokLayout, linkChain, mergedBaseline, ownTraces,
  probeAcp, probeClaude, probeCodex, removeOwnTraces, traceState, withoutClaudeEnv, type BaselineSet, type Private, type Probed, type ProbeLaunch, type ProbeOptions, type Snapshot, type TraceWatch,
} from "./agent-probe-core.js";

const hostDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hostVersion = (JSON.parse(readFileSync(join(hostDirectory, "package.json"), "utf8")) as { version: string }).version;

const flags = process.argv.slice(2);
const flag = (name: string) => flags.includes(name);
const option = (name: string) => { const at = flags.indexOf(name); return at >= 0 ? flags[at + 1] : undefined; };
const list = (name: string) => option(name)?.split(",").map((item) => item.trim()).filter(Boolean);
let baselines: BaselineSet;
try {
  baselines = baselineSet(flag("--baseline") ? option("--baseline") ?? "" : undefined);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
// The upstream set holds nothing of a signed-in computer, whatever this one is.
const initializeOnly = flag("--initialize-only") || baselines === "latest";
const baselineDirectory = join(hostDirectory, "test/real-agents/snapshots", BASELINE_SETS[baselines]);
const only = list("--agents");

const home = homedir();
const secret: Private = { home, user: userInfo().username };
const env = process.env;
// The user's home, not the checkout: an agent may register the folder it is started in, and this one it already knows.
// By its canonical path, which is what the agent sees and writes down.
const cwd = realpathSync(home);
const started: number[] = [];
let failed = false;
// Ctrl-C: leave through `exit`, where the core ends every agent process still running.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(130));

// The registry is the one place that says how each ACP agent is launched. It brings every driver with it, so a
// checkout whose drivers do not load still gets Codex and Claude probed, and says why the rest was not.
type Registry = typeof import("../src/drivers/registry.js");
const acpAgents: Registry["ACP_AGENTS"] = await import("../src/drivers/registry.js").then((registry: Registry) => registry.ACP_AGENTS, (error: unknown) => {
  failed = true;
  console.log(`! ACP agents not probed: the driver registry does not load (${error instanceof Error ? error.message : String(error)})`);
  return [];
});

// ── Finding what is installed ──────────────────────────────────────

function onPath(command: string): string | undefined {
  const candidates = isAbsolute(command) ? [command] : (env.PATH ?? "").split(delimiter).filter(Boolean).map((directory) => join(directory, command));
  return candidates.find((path) => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

/** As the registry gives it. `version: false`: no flag of it is known to print a version and exit, so none is tried. */
interface Candidate { command: string; args: string[]; version?: { command: string; args: string[] } | false }

const agentIds = ["codex", "claude", ...acpAgents.map((spec) => spec.id)];

/**
 * The first of an agent's launch commands that is installed. The registry's own command is taken as it is. A fallback
 * name is a generic word, so it is started only when the path it leads to names this agent and no other: `agent` is
 * Cursor's fallback, and also a link Grok installs to one of its own binaries.
 */
function installed(id: string, candidates: Candidate[]): { candidate: Candidate; path: string } | { skipped: string } {
  let refused: string | undefined;
  for (const [index, candidate] of candidates.entries()) {
    const path = onPath(candidate.command);
    if (!path) continue;
    if (index > 0) {
      const { own, others } = agentsNamedIn(linkChain(path), id, agentIds, home);
      if (others.length) { refused = `"${candidate.command}" on PATH is ${others.join(" / ")}'s, not started`; continue; }
      if (!own) { refused = `"${candidate.command}" on PATH cannot be told to be ${id}'s, not started`; continue; }
    }
    return { candidate, path };
  }
  return { skipped: refused ?? "not installed" };
}

// ── What each agent may leave in its data directory ────────────────

const codexHome = env.CODEX_HOME || join(home, ".codex");
const grokHome = env.GROK_HOME || join(home, ".grok");
const claudeHome = join(home, ".claude");
const entries = (...paths: string[]): TraceWatch[] => paths.map((path) => ({ kind: "entries", path }));
const perProcess = (path: string): TraceWatch => ({ kind: "entries", path, owned: "pid" });
/** Taken before an agent is started: where Gemini keeps the probe's directory is read from its registry as it is then. */
function geminiWatches(): TraceWatch[] {
  const folder = geminiProjectFolder(join(home, ".gemini/projects.json"), cwd);
  return [
    // Gemini registers the folder it starts in, and names two folders after it.
    { kind: "keys", path: join(home, ".gemini/projects.json"), member: "projects", owned: "cwd" },
    { kind: "entries", path: join(home, ".gemini/tmp"), owned: "slug" },
    { kind: "entries", path: join(home, ".gemini/history"), owned: "slug" },
    // In a folder it already has, it opens a chat file as soon as it starts.
    ...(folder ? [
      { kind: "entries", path: join(home, ".gemini/tmp", folder, "chats"), owned: "idle-chat" },
      { kind: "entries", path: join(home, ".gemini/tmp", folder), owned: "empty-folder" },
    ] satisfies TraceWatch[] : []),
    ...entries(join(home, ".gemini")),
  ];
}
function watchesOf(id: string): TraceWatch[] {
  switch (id) {
    case "gemini": return geminiWatches();
    // `agy` shares Gemini's home, and writes one log per process.
    case "agy": return [...geminiWatches(), perProcess(join(home, ".gemini/antigravity-cli/log")), ...entries(join(home, ".gemini/antigravity-cli"), join(home, ".gemini/antigravity-cli/conversations"), join(home, ".gemini/antigravity-cli/brain"))];
    case "antigravity": return [...geminiWatches(), ...entries(join(home, ".gemini/antigravity"))];
    case "grok": return [perProcess(join(grokHome, "memtrace")), ...entries(grokHome, join(grokHome, "logs"), join(grokHome, "sessions"), join(grokHome, "agent-host"), join(grokHome, "agent-host/sessions"))];
    case "copilot": return [perProcess(join(home, ".copilot/logs")), ...entries(join(home, ".copilot"), join(home, ".copilot/session-state"))];
    case "codex": return entries(codexHome, join(codexHome, "sessions"), join(codexHome, "archived_sessions"));
    case "claude": return entries(claudeHome, join(claudeHome, "projects"), join(claudeHome, "sessions"));
    default: return entries(join(home, `.${id}`));
  }
}

// ── One agent, start to finish ─────────────────────────────────────

interface Target {
  id: string;
  candidates: Candidate[];
  env?: Record<string, string>;
  probe: (options: ProbeOptions) => Promise<Probed>;
}

const targets: Target[] = [
  { id: "codex", candidates: [{ command: "codex", args: ["app-server", "--listen", "stdio://"] }], probe: (options) => probeCodex({ ...options, codexHome }) },
  { id: "claude", candidates: [{ command: "claude", args: [] }], probe: (options) => probeClaude({ ...options, claudeHome }) },
  // Only what launches an agent is taken from the registry: its commands and the environment it sets.
  ...acpAgents.map((spec): Target => ({
    id: spec.id,
    candidates: [{ command: spec.command, args: spec.args, version: spec.version }, ...(spec.alternatives ?? [])],
    env: spec.env,
    probe: (options) => probeAcp(spec.id, {
      ...options,
      // The drivers that judge a session by its files: Grok's two layouts, and where `agy` keeps its own.
      layout: spec.id === "grok" ? (listed) => grokLayout(grokHome, listed) : spec.id === "agy" ? (listed) => (listed ? agyLayout(home, listed) : undefined) : undefined,
    }),
  })),
];

const baselinePath = (id: string) => join(baselineDirectory, `${id}.json`);
const readBaseline = (id: string) => (existsSync(baselinePath(id)) ? (JSON.parse(readFileSync(baselinePath(id), "utf8")) as Snapshot) : undefined);

const report: Record<string, unknown> = {};
const missing: string[] = [];
const refused: string[] = [];

for (const target of targets) {
  if (only && !only.includes(target.id)) continue;
  const found = installed(target.id, target.candidates);
  if ("skipped" in found) {
    missing.push(target.id);
    if (found.skipped !== "not installed") refused.push(target.id);
    // An agent with a baseline was installed when it was taken: say so, even though nothing can be compared.
    if (readBaseline(target.id) || found.skipped !== "not installed") console.log(`${target.id}: ${found.skipped}, skipped`);
    report[target.id] = { skipped: found.skipped };
    continue;
  }
  const childEnv = { ...(target.id === "claude" ? withoutClaudeEnv(env) : env), ...target.env };
  const detect = found.candidate.version === false ? undefined : found.candidate.version ?? { command: found.candidate.command, args: ["--version"] };
  // "unknown" is replaced by what the agent says of itself at `initialize`, if it says.
  let version = detect ? (await agentVersion(onPath(detect.command) ?? detect.command, detect.args, childEnv, cwd)) ?? "unknown" : "unknown";

  const watches = watchesOf(target.id);
  const before = traceState(watches);
  const since = Date.now();
  const pids: number[] = [];
  let probed: Probed | undefined;
  let error: string | undefined;
  try {
    const launch: ProbeLaunch = { command: found.path, args: found.candidate.args, env: childEnv, cwd };
    probed = await target.probe({ launch, version, clientVersion: hostVersion, secret, initializeOnly, onStart: (pid) => { pids.push(pid); started.push(pid); } });
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  version = probed?.snapshot.info.agentVersion ?? version;
  const added = addedTraces(watches, before, traceState(watches));
  const run = { cwd, pids, since };
  const own = ownTraces(added, run);
  const { removed, kept } = flag("--cleanup") ? removeOwnTraces(added, run) : { removed: [], kept: added };

  const baseline = readBaseline(target.id);
  console.log(`\n${target.id} ${version}${baseline && baseline.info.agentVersion !== version ? ` (baseline ${baseline.info.agentVersion})` : ""}`);
  if (!probed) {
    failed = true;
    console.log(`  ! probe failed: ${error}`);
    report[target.id] = { error };
  } else {
    for (const warning of probed.warnings) console.log(`  · ${warning}`);
    if (flag("--update")) {
      const merged = mergedBaseline(baseline, probed.snapshot, { initializeOnly });
      assertNoUserData(merged, secret);
      mkdirSync(baselineDirectory, { recursive: true });
      writeFileSync(baselinePath(target.id), `${JSON.stringify(merged, null, 2)}\n`);
      console.log(`  baseline written: ${baselinePath(target.id)}`);
      report[target.id] = { snapshot: merged, updated: true };
    } else if (!baseline) {
      failed = true;
      console.log(baselines === "latest"
        ? "  ! no upstream baseline: generate one from @latest in a new home directory (test/real-agents/README.md), and commit the file"
        : "  ! no baseline: run with --update on a computer where this agent is signed in, and commit the file");
      report[target.id] = { snapshot: probed.snapshot, differences: ["no baseline"] };
    } else {
      const { differences, notes } = compareSnapshots(baseline, probed.snapshot, { initializeOnly });
      for (const note of notes) console.log(`  · ${note}`);
      for (const difference of differences) console.log(`  ${difference}`);
      if (differences.length) failed = true;
      else console.log(`  = no differences${baselines === "latest" ? " (upstream baseline, initialize only)" : initializeOnly ? " (initialize only)" : ""}`);
      report[target.id] = { snapshot: probed.snapshot, differences, notes };
    }
  }
  for (const trace of removed) console.log(`  removed, added by this probe: ${describeTrace(trace)}`);
  // An agent's first run on a computer (CI) makes its whole data directory: the first few say as much.
  kept.sort((a, b) => Number(own.includes(b)) - Number(own.includes(a)));
  for (const trace of kept.slice(0, 8)) console.log(`  left behind: ${describeTrace(trace)} (${own.includes(trace) ? "the probe's own: --cleanup removes it" : "new while the probe ran, not provably its own: never removed"})`);
  if (kept.length > 8) console.log(`  left behind: ${kept.length - 8} more`);
}

const required = (list("--require") ?? []).filter((id) => missing.includes(id) || !targets.some((target) => target.id === id));
if (required.length) { failed = true; console.log(`\n! required but not installed: ${required.join(", ")}`); }
const absent = missing.filter((id) => !required.includes(id) && !refused.includes(id));
console.log(`\nnot installed, skipped: ${absent.length ? absent.join(", ") : "none"}`);
console.log(`processes started by the probe (all ended): ${started.length ? started.join(", ") : "none"}`);
const reportPath = option("--report");
if (reportPath) writeFileSync(reportPath, `${JSON.stringify({ baselines, initializeOnly, agents: report }, null, 2)}\n`);
if (failed) {
  console.log("\nDifferences from the baselines, or a probe that failed. What to do: packages/host/test/real-agents/README.md");
  process.exitCode = 1;
}
