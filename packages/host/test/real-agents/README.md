# Fixed-version native agent regression

```sh
pnpm install --frozen-lockfile
npm ci --prefix packages/host/test/real-agents --no-audit --no-fund
pnpm --filter @linkshell/host test:real-agents
```

The private npm manifest and lockfile pin Codex and Claude Code, including their
platform binaries. The ACP adapter and both SDKs use the host's exact versions
from the frozen workspace installation. Preflight checks installed packages and
CLI `--version`; missing binaries, global fallback and version drift fail the run.

Only the model HTTP endpoint is a deterministic loopback fixture. The real Codex
app-server and Claude CLI, bundled ACP adapter, SDK, host RPC, transcript files,
permission requests and shell tools run unchanged. No provider account or API
key is needed. Each test uses a fresh HOME, CODEX_HOME and CLAUDE_CONFIG_DIR and
an allowlisted subprocess environment; the user's sessions and credentials are
not read. `live:codex` / `live:claude` remain separate paid-provider checks.

| Required contract | Evidence |
| --- | --- |
| `codex-multi-client` | Native desktop RPC and two devices share streaming events; a second device approves a real command; cursor reconnect receives a new turn; desktop launch uses the shared socket. |
| `codex-restart` | Host restart restores native history once, then sends the previous context on the next model request. |
| `claude-handoff` | Native desktop CLI → ACP phone → native desktop CLI keeps the native ID and both directions of context; immediate reclaim does not duplicate late transcript writes. |
| `claude-active-handoff` | A real desktop inference stays in flight until the desktop process exits and acknowledges yield; ACP then resumes; allowed Bash writes a file and denied Bash does not. |

The runner checks every named contract exactly once and rejects missing, skipped,
failed, empty or truncated reports. A process failure or five-minute timeout is
also a failure. It kills its process group and removes its own temporary state on
completion, failure or SIGINT/SIGTERM. Vitest hooks clean individual sessions.
Ordinary `pnpm test` runs fast protocol fixtures and the report-verifier's negative
tests; the `.contract.ts` files run only through this separate configuration.

`.github/workflows/real-agents.yml` runs on every PR, main push, weekly schedule
and manual dispatch, on hosted Linux and macOS. It uses no secrets and uploads
`versions.json`, `vitest.json` and `summary.json` for seven days, including failure
evidence. Dependabot proposes weekly CLI/adapter updates; each PR runs the same
contracts with its proposed versions. There is no automatic merge or release.
Repository branch rules must separately require `real agents (ubuntu-latest)`
and `real agents (macos-15)` if merges should be blocked by these checks.

Local reports default to ignored `packages/host/build/real-agents`; override with
`LINKSHELL_REAL_AGENT_REPORT_DIR`. After reviewing them, remove that report
directory and this directory's `node_modules`. Tests do not install a host daemon.
This suite proves native protocol/process compatibility against its pinned
versions. It does not prove provider availability, GUI/TUI rendering, mobile
device behavior or compatibility with arbitrary user-installed versions.

## Upstream shape probe

`pnpm --filter @linkshell/host agents:probe` asks every installed agent what it is and compares the answers with
a committed baseline (keys and types only: no title, path, id or name). It is how a change upstream is found
before a user finds it. There are two sets of baselines, each compared only with its own kind:

| Set | Taken from | Holds | Compared |
| --- | --- | --- | --- |
| `snapshots/<agent>.json` | The versions installed and signed in on a developer's computer | `initialize`; the fields of `session/list` (Codex: `thread/list`, `model/list`); the share of listed sessions found where the driver looks (Grok's two layouts, `agy`'s folders, Codex's rollouts and whether they are `.jsonl.zst`); the record types of the 40 newest Claude transcripts against the ones `transcript.ts` reads | Here only: weekly, after upgrading an agent, before a release |
| `snapshots/latest/<agent>.json` | @latest from npm in a new home directory (Codex, Gemini, Copilot, Grok; AGY and Cursor are not on npm) | `initialize` only | CI, daily (`agent-canary.yml`, `--baseline latest`) |

```sh
pnpm --filter @linkshell/host agents:probe             # this computer; exit 1 on a difference
pnpm --filter @linkshell/host agents:probe --cleanup   # and remove what the probe itself left behind
pnpm --filter @linkshell/host agents:probe --update    # rewrite snapshots/<agent>.json
# The upstream set: never from the agents installed here, always from @latest in a directory of its own.
d=$(mktemp -d) && mkdir $d/home && a="codex,gemini,copilot,grok"
HOME=$d/home npm --prefix $d install --no-save @openai/codex@latest @google/gemini-cli@latest @github/copilot@latest @xai-official/grok@latest
HOME=$d/home PATH=$d/node_modules/.bin:$PATH pnpm --filter @linkshell/host agents:probe --baseline latest --agents $a --require $a   # add --update to rewrite
rm -rf $d
```

It sends an agent `initialize` and `session/list` and nothing else (Codex: `initialize`, `initialized`,
`thread/list`, `model/list`): `ALLOWED_METHODS` in `scripts/agent-probe-core.ts`, checked before every write.
Never add a method to see what it returns: one such try signed a user out of Grok. Every process the probe
started is ended; what a run left in an agent's data directory is listed, and `--cleanup` removes only what is
provably the probe's. A fallback command (`agent`) is started only when its path names its own agent.

A version that changed and declares the same is a note, not a difference. A difference (`+` new, `-` gone,
`~` changed, `!` sessions not where the driver looks) means the agent changed:

1. Red canary: read the lines in the run's summary and the agent's release notes, and decide whether a driver
   depends on what changed. Adapt the driver and its test if so. Then regenerate the upstream baseline with the
   four lines above plus `--update` and commit it with that change. Nobody's installed agent is upgraded for it.
2. `!`, or `items: some → none`, here: the agent's storage moved or its list is empty. Fix how the driver reads
   it (`src/drivers/README.md`, Session availability) first; never update a baseline to make a run pass.
3. Any other difference here, or a new Claude record type: the same judgement, then `--update`.
