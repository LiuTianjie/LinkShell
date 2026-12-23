# Drivers

A driver is how the host reaches one agent. The hub (`../hub.ts`) knows only the `AgentDriver` contract in `types.ts`; which agent is behind it is never its concern.

## Three families

| Directory | Agent | How it is reached |
| --- | --- | --- |
| `codex/` | Codex | One shared `codex app-server` on a unix socket; sessions are multi-client. |
| `claude/` | Claude Code | `ClaudeDriver extends AcpDriver`: the Claude ACP adapter for host-driven turns, plus the transcript, the holder processes and the desktop handoff. |
| `acp/` | Everything else | `AcpDriver`: one agent subprocess (or remote endpoint) speaking the Agent Client Protocol. `agy.ts` and `antigravity.ts` subclass it for agents that need more than ACP. |

`registry.ts` lists the ACP agents (`ACP_AGENTS`) and builds the default drivers.

## The `AgentDriver` contract

- **Lifecycle:** `start` / `stop` / `status`, `refreshInstallation` for a binary installed or upgraded later.
- **Sessions:** `listSessions`, `createSession`, `attach` (history, then live updates through `DriverHost.update`), `detach`.
- **Turns:** `prompt` answers `started`, `steered` or `queued`; `cancel`; `respondPermission` / `answerQuestion`.
- **Semantics:** `behavior` (`behavior.ts`) says what attaching recovers, what ends a turn, what input a busy session takes and how it forks. Declare it; the hub never guesses from the agent's name.
- Everything else is optional. A driver without a method simply doesn't offer the feature.

Product rules for all drivers: [docs/v2/agent-behavior.md](../../../../docs/v2/agent-behavior.md).

## Session availability

`nativeSessionAvailability(nativeId, cwd, active?)` is the one question the hub asks about whether the agent still has a session:

| Answer | Meaning | What the hub does |
| --- | --- | --- |
| `available` | The agent's records have it (or the driver holds it). | Shows it again if it was hidden. |
| `missing` | The records were read and it is not there. | Hides it. Nothing of the host's is deleted. |
| `unknown` | Can't say: no readable store, the agent hasn't answered a list yet, its storage is somewhere the driver doesn't know. | Nothing: neither hides nor restores. |

Never answer `available` for "can't tell": it would bring back a session that was hidden for good reason.

`active` is true when the hub shows the session running or waiting. A driver that judges by files alone answers `unknown` then, because files lag a turn (`AcpDriver` does this once for its family; subclasses override `sessionInStorage`). `ClaudeDriver` follows who holds a session, so it answers either way.

`removalMistaken` is a different question: whether a removal recorded by an earlier host version was that host's misreading, not the user's choice.

## An ACP agent that differs from plain ACP

`AcpDriver` and `acp/questions.ts` name no agent. What one agent does differently is an `AcpAgentAdapter` (`acp/adapter.ts`) in `acp/agents/<agent>.ts`, set as `adapter` on the agent's entry in `ACP_AGENTS`:

1. Find the point in `AcpDriver` where the behaviour would have to depend on the agent.
2. If the adapter interface has a member for that point, implement it. If not, add one optional member named for what it decides (not for the agent) and call it from that point. One point, one member; no general-purpose hook.
3. Keep the agent's state in its adapter. An adapter gets an `AcpAdapterContext` (RPC, environment, durable session state, pending permissions, reopening a session, log) and nothing else of the driver.
4. Test what the adapter decides on its own (`test/acp-adapters.test.ts`, `test/acp-questions.test.ts`); behaviour through the driver goes in `test/acp-agents.e2e.test.ts` and `test/acp-driver.e2e.test.ts`, where the fake agent stands in with the registry's adapter.

Where an agent's own way comes in, beyond sessions' files, modes, questions and side questions:

| Member | Decides |
| --- | --- |
| `sessionMeta(nativeId?)` | Extra fields of the request that opens a session; `nativeId` when it is a load or resume of one. |
| `initialConfig(initialize)` | The models and settings offered before any session, for an agent that names them at `initialize`. |
| `translateUpdate(nativeId, update)` | What a `session/update` says when the agent says it in a form of its own: another update, or `null` for nothing. |
| `notification(method, params)` | What a notification of the agent's own says: an ACP update, the turn's token counts, or a name to count it under. |
| `promptUsage(response)` | A prompt's token counts, when they aren't in ACP's `usage`. |
| `signInCommand` | The terminal command to sign in with, when the agent's declared methods name none. |

Current adapters: `grok.ts` (session folders, always-approve, questions, `/btw`, token counts, models before a session), `gemini.ts` (mode changes written as messages), `cursor.ts` (questions without a session id), `copilot.ts` (usage reported as session totals). A subclass of `AcpDriver` overrides the same protected methods instead (`sessionMeta`, `questionMapper`, `exemptNote`, …).

## What plain ACP leaves open (all ACP agents)

- **Nothing is dropped unseen.** A `session/update` kind, a notification or a request with no mapping is logged the first time and counted every time (`AcpUnmapped` in `acp/mapper.ts`; read `AcpDriver.unmapped`). That is where an upstream change shows first. A new mapping in `acp/updates.ts` needs its kind in `mapsAcpUpdateKind`.
- **A declared capability is a claim.** When the agent answers Method not found (-32601) for `session/load`, `resume`, `list`, `fork` or `delete`, the capability counts as undeclared for the rest of that connection (`AcpDriver.declared`), and the driver takes the path it has for an agent without it: `load` → `resume` → "can't open earlier sessions"; no list; fork by context; delete on LinkShell's side only. Logged once.
- **Sessions are listed by what the running agent declares**, not by the registry. `discover` only starts the agent with the host, so its sessions show before first use.
- **Modes are compared by name.** An id may be a URL; `acp/modes.ts` (`modeName`, `isPlanMode`, `isNoAskMode`) reads the name after its `#`.
- **Signing in.** A method is a terminal login when its type is `terminal` or it carries `_meta["terminal-auth"]` (its command is run, `authenticate` is not called); one that wants an API key or a gateway sent along in `_meta` is not offered. The signed-out hint names a command only when a method is one.
