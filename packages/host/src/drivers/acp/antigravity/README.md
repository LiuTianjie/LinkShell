# AGY and Antigravity: local data the drivers read

`../agy.ts` (the `agy acp` CLI) and `../antigravity.ts` (the desktop app) read files neither app documents. `storage.ts` holds the reading. Values below were seen on agy 1.5.31 and Antigravity 2.43.0; a later version may change any of them, so every read has an answer for "not as expected", and that answer is never `missing`.

## What is read

| Source | Read for | Values seen |
| --- | --- | --- |
| `~/.gemini/antigravity-cli/conversation_summaries.db`, table `conversation_summaries` | AGY: whose a conversation is, whether it is a child | `app_data_dir`: `antigravity-cli` (agy's own) or `antigravity` (the desktop's, mirrored in). `source`: empty on every row. `parent_conversation_id`, `nesting_depth`, `agent_name`, `killed` and the table `conversation_parents`: never filled by agy. |
| `~/.gemini/antigravity-cli/conversations/<id>.db`, `brain/<id>/` | AGY: the session's files | |
| `<data>/conversation_summaries.db`, table `conversation_summaries` (`<data>`: `ANTIGRAVITY_APP_DATA_DIR`, `~/.gemini/antigravity`, `~/.gemini/antigravity-ide`) | Antigravity: the conversation list, state, children | `source`: empty (the desktop's) or `CORTEX_TRAJECTORY_SOURCE_CLI`. `app_data_dir`: `antigravity` or `antigravity-cli`. `killed`: 0 or 1 (only children). `last_modified_time`: text; `0001-01-01 00:00:00+00:00` means none. |
| Same database, table `conversation_parents` | Antigravity: side-question children that have no row | `conversation_id`, `parent_id` |
| Same database, FTS5 table `conversations_fts` | Antigravity: the archive flag | One row per conversation with `chunk_index = -1`, `archived` 1 or 0; text chunks always 0. `search_schema_version` 3. |
| `<data>/brain/<id>/` | Antigravity: the conversation's folder and transcript | Top-level conversations and children alike. |
| `<data>/brain/<id>/.system_generated/swarm/` (`swarm.json`, `plan.json`, `members.json`, `board.jsonl`) | Antigravity: Swarm Board snapshot, posts, plan, and scoped screenshots (`sessions.swarm`, via `swarm.ts`; falls back to `~/.gemini/antigravity-cli` if absent in `<data>`) | `swarm.json`: `swarm_id`, `created_at`. `members.json`: `title`, `members.<name>.{conversation_id, role, phase, desired_state, wake_mode, workspace_mode, workspace, model, applied_model, desired_model, last_read_seq, killed}`. `plan.json`: `goal`, `tasks`, `threads`. `board.jsonl`: `{seq, agent, text, time, kind}` and `Screenshot: <path> \| <caption>` lines. |
| The running app's `GetAllCascadeTrajectories` | Antigravity: hidden, side-question and child conversations; archive flags | Only the conversations the app has loaded (15 of 325). |

`~/.gemini/antigravity-unified-session` is a sign-in marker, not a merged store. Nothing reads it.

## The three answers

`nativeSessionAvailability` answers in this order; the first line that applies wins. A session the host shows in a turn is `unknown` before any of it (`AcpDriver`).

AGY:

| Evidence | Answer |
| --- | --- |
| A side conversation LinkShell made | `missing` |
| Its row marks it a child or killed, or it is in `conversation_parents` | `missing` |
| Held by this driver | `available` |
| Its row's `app_data_dir` names the desktop app, in a database where agy marks some row as its own | `missing` |
| Named by agy's own `session/list` | `available` |
| `conversations/<id>.db` or `brain/<id>/` in agy's folder | `available` |
| Anything else | `unknown` |

A file of the same name in the desktop's folder is not evidence: the two apps may come to share one folder. Only agy's default folder is read; with `--app-data-dir` every session is `unknown` or listed.

Antigravity:

| Evidence | Answer |
| --- | --- |
| A side conversation LinkShell made | `missing` |
| No data folder, or the breaker is open (a schema it doesn't expect) | `available` if held or listed by the ACP server, else `unknown` |
| A row or the running app marks it a child, hidden, killed or agy's | `missing` |
| Held, followed, or listed by the ACP server | `available` |
| Its row names an app in values never seen (logged once per value) | `unknown` |
| No database, or it is locked and was never read | `unknown` |
| `brain/<id>/` exists | `available` |
| It has a row but no folder; the table is empty; there is no `brain/`; the ACP server lists sessions the desktop's data doesn't have | `unknown` |
| A readable database without its row, beside a `brain/` without its folder | `missing` |

A tracked conversation that turns out to be a child is no longer followed, and the host is not told to remove it: `removed` deletes for good, `missing` only hides.

## When a read fails

- **AGY summaries** absent, locked or not a database: the last good read (2 s cache) or nothing; no row then marks anything.
- **A column or table absent or empty** in AGY's database: "not a child", "unmarked".
- **Desktop summaries** missing a required column: the breaker opens, the driver works through ACP alone, every answer is `unknown` or `available`.
- **Unrecognised `source` / `app_data_dir`**, or the two disagreeing: the conversation stays listed, is neither hidden nor restored, and the value is logged once.
- **Archive index** absent, without `archived`, or unreadable: `archivedSessions` returns what the running app says, or nothing. Not being in it never means "not archived". An unarchive made in LinkShell holds until the index agrees (in memory: a host restart follows the index again).
- **Swarm Board** (`.system_generated/swarm/`): absent directory or both `members.json` and `board.jsonl` absent → `{ swarm: null }`; malformed JSON or JSONL lines and unexpected upstream fields are skipped/ignored cleanly. `screenshotPath` only serves files matching a `Screenshot:` entry in that swarm's `board.jsonl` whose realpath stays strictly inside `<data>/brain/<id>/` (coordinator or known swarm member `conversation_id`), with extension `.png`/`.jpg`/`.jpeg`/`.webp` and size `<= 4 MB`.
