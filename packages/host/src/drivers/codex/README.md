# Codex driver

The contract every driver follows is in [`../README.md`](../README.md); this file is what is particular to Codex.

## Through the app-server

`CodexDriver` (`driver.ts`) is a client of `codex app-server` (JSON-RPC, `app-server.ts`): the host's own on `run/codex.sock`, and Codex's background server when a thread is loaded there (`inShared`). Everything a session shows comes from it:

- **Listing:** `thread/list`, newest first, following `nextCursor` up to the limit the hub asks for (100 threads a page at most). The hub asks every driver for its 100 newest, so the rest of Codex's threads are reported once per start in the background (`reportOlderThreads`, `sessionSeen`); a page that fails leaves what was listed and is asked for again.
- **History and turns:** `thread/resume` + `thread/turns/list` (`thread/read` on older servers and for archived threads), then notifications. `mapper.ts` turns items and requests into session updates.
- **Changes made in another client:** `thread/started`, `thread/deleted` (the session is removed), `thread/archived` / `thread/unarchived` (the thread is read and reported with its archive state), `thread/closed` (a thread this host was still joined to is detached and joined again on next use), `thread/reverted` (logged, and a passing notice on the open session: see "Not done").
- **Requests:** approvals, `request_user_input` and MCP forms become permission cards. An MCP form the host can't show: on a thread another Codex client has open too (`inShared`, `kept`) it is not answered, and a card says to finish it on the computer, offering only refusal (`unshownElicitation`); on a thread only this host has, it is declined with a notice, since nobody else could answer and the turn would wait for ever.

A thread another process holds (`already has an active writer`) is read through the app-server too, again whenever its rollout file changes (`observe`, `refresh`). Ordinary prompts for it are submitted via Codex's official durable queue (`thread/queue/add`, backed by shared `queue_1.sqlite`), which the holding Codex Desktop `app-server` polls via `QueuedItemService::watch_external_messages` (draining immediately at normal turn end, or within ~10 s when idle). Because Codex intentionally pauses automatic queue dispatch after a manually interrupted turn (`AgentStatus::Interrupted`), LinkShell checks the last turn's status first and refuses cleanly with a recheck/fork fallback rather than stranding a message in a paused queue; once the external process releases its writer lock, `takeUp` promotes the thread and calls `thread/queue/start` to drain any pending items immediately.

## Read from disk

Only where the app-server can't answer without loading the thread, which would take it from the process that has it:

| What | Where | Why not the app-server |
| --- | --- | --- |
| Is a turn running, which async questions wait | `attention.ts` (listing, `pollQuestionReplies`) | `thread/list` gives no turn state for threads loaded elsewhere |
| Model, effort, permissions of the last turn | `lastTurnContext` (`subscribe`, `readHeldSettings`) | a thread that is only read has no `thread/resume` response |
| Has the thread changed | `rolloutStampAt` (`refresh`, sub-agents) | to avoid reading the whole thread every 2 s |
| Which threads are archived | `archives.ts` (names only) | archived threads are not in the regular listing |
| Token usage | `../../usage.ts` | there is no usage history method |

All of them go through `rollout-file.ts`; nothing else opens a rollout.

## Rollout files

- `$CODEX_HOME/sessions/<yyyy>/<mm>/<dd>/rollout-<time>-<thread id>.jsonl`, one JSON line per event; `archived_sessions/rollout-….jsonl` once archived.
- About a week after its last write Codex compresses a rollout in place to `….jsonl.zst` (zstd). The app-server goes on reporting the `.jsonl` path, and the old directory after archiving.
- `resolveRollout(reported)` finds the file in either form and either place (the uncompressed one first: it is the one being written). `rolloutLines` streams lines, `readRolloutTail` gives the end; both decompress as they read and never hold a file whole.
- zstd is in `node:zlib` from Node 22.15; the host runs on 22.13, so it is looked up at run time (`zstdAvailable`).

## When a rollout can't be read

No file found, no zstd, a compressed file over 64 MB (tail reads) or content over 256 MB (usage): the answer is "nothing known", never "not there" or "nothing pending".

- **Listing:** the state is the app-server's own; questions are not mentioned, so the hub keeps what it had. A compressed rollout is only decompressed when this host saw a turn or a question under way in it before.
- **Settings:** the app-server's model, and whatever an earlier read found.
- **Change detection:** no stamp counts as changed, so the thread is read again through the app-server.
- **Usage:** the file is left out and the report's `warnings` say how many were; what was counted before a file was compressed stays counted while the host runs. Both forms of one file are counted once.

## Copies of other agents' sessions

Codex (the desktop app) imports Claude Code sessions as Codex threads: same title, same first message, the session's creation time. LinkShell lists the original under Claude, so the copy would be a second entry for one conversation. `imports.ts` reads Codex's ledger of copies, `<CODEX_HOME>/external_agent_session_imports.json` (`records[].imported_thread_id`), and `nativeSessionAvailability` answers `missing` for a copied thread, which hides it (already stored ones too) without deleting anything. A copy opened in LinkShell before (its history was imported here or a turn was run, `DriverHost.sessionLogged`; not just a status line the host wrote) is `available` and stays listed: the user chose it there. Once a turn of Codex's own is run in a copy (its rollout's latest `turn_id` is not `external-import-turn-<n>`), it is `available` too, a Codex conversation, and listed again. A thread joined here is `unknown`. No ledger, or one that can't be parsed: no copies known.

## Undocumented details this relies on

- The rollout layout, file naming and line types above (`session_meta`, `turn_context`, `event_msg` with `task_started` / `task_complete` / `turn_aborted` / `token_count`, `response_item`).
- `external_agent_session_imports.json` and the `external-import-turn-<n>` turn ids of imported threads (`imports.ts`).
- `thread-writer-locks/<id>.lock` held open by the process that has a thread loaded (`holders.ts`).
- Error texts: `already has an active writer`, `no rollout found for thread id`, `session … is archived`.
- `thread/closed` also following this host's own `thread/unsubscribe` (it is ignored unless the thread is still joined).

## Not done

- `nativeSessionAvailability` for deleted threads: the app-server answers `no rollout found` both for a deleted thread and for one that has had no turn yet, so it is no proof of deletion; `thread/list` with `includedThreadIds` could be, once checked against a real server. It answers only for copies (below), `unknown` for every other thread.
- A reverted thread's removed turns stay in the host's log (the log only grows).
- `item/autoApprovalReview/*`, `account/rateLimits/read`, calling `thread/revert` / `thread/shellCommand` / `thread/settings/update`.
