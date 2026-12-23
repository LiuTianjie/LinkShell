# Claude Code driver

`ClaudeDriver extends AcpDriver`. Contract and product rules: [../README.md](../README.md), [session recovery](../../../../../docs/v2/session-recovery.md).

## Handoff: one writer at a time

Claude has no write lock on a session, and two processes writing one session lose messages. So a session has one writer, and the host keeps it so (`modes`):

- **desktop**: a `linkshell claude` terminal runs Claude's own TUI. The host follows the transcript file (`TranscriptTail`, `ClaudeActivity`).
- **remote**: a device sent a message. The terminal steps aside (`desktop.yield`), and the session continues under the same id through the bundled `claude-agent-acp` (`session/resume`), started with the user's own `claude`. Turns stream over ACP; the tail is paused.
- **idle**: nobody the host started. A plain `claude` or the Claude desktop app may still have it open.

`reclaim` hands a remote session back to the terminal; `launch-policy.ts` carries the launch flags both ways (representable ones in `_meta.claudeCode.options`, the rest refuse the takeover or return to the terminal as written).

## Is another Claude using the session?

Asked before every write (`elsewhere`, `holdersWorking`, `discoveredState`). Evidence, strongest first:

1. **A `linkshell claude` terminal** (`host.desktop`): it is asked to step aside, never written past.
2. **Holder records** (`holders.ts`): `<config>/sessions/<pid>.json` of a live process. Its `status` decides: `busy` or `waiting` is a turn however long the transcript has been quiet, and so is a word the driver doesn't know; `waiting` shows the session as waiting. `idle` frees the session, unless the transcript got a turn's start after the record was written.
3. **The transcript's last message**, for a holder whose record has no `status` (older Claude): a prompt or tool call with no final reply, written within `busyWindowMs` (10 min).
4. **No holder records at all** (older Claude): a process with the session id on its command line, or a transcript another Claude wrote in the last minute.

In a turn: a device's message is queued and sent when the turn ends ("send now" and Stop interrupt that Claude with SIGINT). Idle or gone: the device takes over. A holder counts only while its pid is still the process that wrote the record (`procStart` against `ps -o lstart=`); the record, its session and that start are read again right before a signal.

## A session that moves

`/cd` and entering or leaving a worktree move a session's transcript to the project folder of the new directory; the old folder can keep a copy, even one with a later modification time. `findTranscript` returns the copy Claude writes now: a copy whose last `relocated` record names another folder that has the session is passed over, then the latest modification time decides. The tail asks again when its file disappears, stops growing or reads a `relocated` record, and continues at the same byte in the new file. The session's cwd becomes the directory the transcript itself names for its folder (`adoptLocation`, `placed`): a takeover resumes there, or Claude would open the copy left behind.

## Undocumented formats this depends on

Read from Claude Code 2.1.353–355; none of it is a published interface.

| What | Where | Fields read |
| --- | --- | --- |
| Transcript | `<config>/projects/<cwd, every non-alphanumeric as "-">/<session id>.jsonl` | `type`: `user`, `assistant`, `system`, `attachment`, `ai-title`, `custom-title`, `relocated` (`relocatedCwd`); `uuid`, `message`, `cwd`, `entrypoint`, `isSidechain`, `timestamp`. Other types are Claude's bookkeeping (`BOOKKEEPING_RECORDS`). |
| Sub-agents, workflows | `<transcript without .jsonl>/subagents/agent-*.jsonl` (+ `.meta.json`), workflow runs beside them | as the transcript |
| Holder record | `<config>/sessions/<pid>.json` | `pid`, `sessionId`, `entrypoint`, `status` (`busy`, `waiting`, `idle`), `statusUpdatedAt`, `updatedAt`, `procStart` (`ps -o lstart=` in UTC), `pidDomain` |
| Desktop app sessions | the app's own folders (`app-sessions.ts`) | lineage, archive |
| Launch flags | the holder's command line (`ps`), `linkshell claude` arguments | see `launch-policy.ts` |

## When something can't be read

The cautious answer is taken, and `unknowns.ts` counts what was met; the host's log gets a line for each new kind.

- Unknown `status`: busy. `procStart` in another form, or a holder in another `pidDomain`: still a holder (as before these fields existed), never signalled in the second case.
- Unknown transcript record type: skipped. `relocated` without `relocatedCwd`: ignored, the modification time decides.
- A transcript in a folder that none of its own directories files under: followed, the session's cwd stays what it was.
- Transcript unreadable (permissions, IO): `nativeSessionAvailability` answers `unknown`, so the session is neither hidden nor restored.
- Unknown launch flag: returned to the terminal as written on reclaim, not given to the adapter's Claude, named in the log.
- No `ps` (Windows): start times are not compared, and another Claude's turn can't be interrupted from a device.
