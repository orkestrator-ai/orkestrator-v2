---
id: 2006
title: "Bridge write paths and per-read file scans"
phase: 2
plan: "B-1, B-2, B-6, B-7, B-11"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline (bridge-write-paths)"
branch: "bridge-write-paths-cfeda51153be-r1"
pr: ""
updated: 2026-12-06
---

# 2006 · Bridge write paths and per-read file scans

- **Report:** [B. Bridges](../../docs/reports/2026-12-05-efficiency.md#b-bridges) (B-1, B-2, B-6, B-7, B-11)
- **Depends on:** none
- **Blocks:** nothing
- **Parallel with:** everything, including [1003](1003-bridges-small-fixes.md) (different files)
- **Size:** M
- **Area:** `bridges/cursor-bridge`, `bridges/claude-bridge`, `bridges/codex-bridge`. Read [`bridges/AGENTS.md`](../../bridges/AGENTS.md) and each bridge's own `AGENTS.md` first.

## Goal

A stream update or a tool call no longer rewrites a whole file, and a
transcript read no longer re-scans every rollout or re-serialises every child
part.

## Findings covered

| ID | Bridge | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- | --- |
| B-1 | Cursor | The SDK's `JsonlLocalAgentStore.runEvents.append` re-reads and re-parses the whole `run_events.ndjson`, pushes one record and rewrites the whole file with fsync, on every stream update (text, thinking and partial-tool-call deltas, tool start and end, turn end). The file holds every run of every agent, and the SDK awaits the append, so it back-pressures the stream. `persistRunEvents` is not set and defaults on. | `bridges/cursor-bridge/src/sdk-runtime.ts:38-42`, `:115-123`; `orphaned-runs.ts:52-74` (the store proxy intercepts only `runs.update`); `prompt.ts:201-218`, `:433`; `@cursor/sdk` 1.5.3 `dist/esm/index.js` | re-checked in the shipped bundle; file sizes unmeasured | High |
| B-2 | Claude | Every Bash tool call does two awaited, file-locked rewrites of the session preference file (PreToolUse and PostToolUse), each with a `readdir` of the shared preferences directory. The PreToolUse write is awaited before the tool runs. | `bridges/claude-bridge/src/services/session-manager-prompt-hooks.ts:243-272`; `session-manager-prompt-query.ts:461`; `session-manager-background-tasks.ts:416-438`, `:462-475`, `:496-524`; `session-preferences.ts:487-548`, `:754-846`; `claude-home.ts:90` | traced | Medium–High |
| B-6 | Codex | The transcript catalogue re-reads a 64 KiB head of every rollout on disk, one file at a time, with a 2 s lifetime and several eager invalidations. | `bridges/codex-bridge/src/history/rollout.ts:370`, `:432-537`, `:766-773`, `:1166-1176`; `transcript-cache.ts:104`, `:1073-1104`; `app-server-runtime-tail.ts:296` | traced | Medium on large Codex homes |
| B-7 | Cursor | Each transcript read after a change re-serialises every sub-agent child part of the live rows. | `bridges/cursor-bridge/src/transcript.ts:102-123`, `:155-180`, `:491-493`, `:556-584`; `packages/protocol/src/node/transcript-budget.ts:21-24`; `bridge-transcript-bounds.ts:80-118` | traced | Medium |
| B-11 | Codex | Every prompt dispatch spawns `/bin/sh` to re-read the managed environment. | `bridges/codex-bridge/src/runtime-env.ts:104-130`; `app-server/process-supervisor.ts:855-869`; `app-server-runtime-prompt.ts:334-346` | traced | Low–Medium |

## Work

- [x] Re-open each cited site on the current tree, and re-read the pinned `@cursor/sdk` bundle for B-1 (the pin may have moved). Record drift in Notes.
- [x] **B-1, measure.** With a fake Cursor run (no provider call), count bytes read and written and fsyncs per stream update at a `run_events.ndjson` of 1 MB and 10 MB. Record the figures.
- [x] **B-1, fix.** In the existing store proxy, replace `runEvents.append` with an append-only writer: per-run sequence and idempotency keys held in memory (seeded through the SDK on each cursor miss; see the open tradeoff below), one appended line per event, the same record shape the SDK reads back. See Decisions.
- [x] **B-1, upstream.** Draft a report for Cursor under `docs/upstream-issues/` (one file, with the "Before filing" checklist). Only the user files it.
- [x] **B-2.** Keep shell command details in memory and persist only when a background task correlates with the command, or coalesce queued updates per session. Do not await the durable write in PreToolUse. Reclaim staging files once at start-up, or only on `EEXIST`. See Decisions. *Option A (in memory, persisted when a task correlates) approved by the maintainer on 2026-12-06 (Decision 2); see Notes.*
- [x] **B-6.** Memoise the small derived `PersistedSessionMeta` per rollout path, keyed on size and mtime, with a count bound; read heads with bounded concurrency.
- [x] **B-7.** Keep per-(row, parent) byte totals for sub-agent children, invalidated when the row's revision moves.
- [x] **B-11.** Skip the shell spawn when the managed environment script's stat is unchanged since the last read.

## Tests

- [x] Cursor: N stream updates append N lines and never rewrite the file; an idempotency key seen before is not appended twice, including after a restart seeded from the file.
- [x] Cursor: `recoverActiveRun` and the `run.stream()` drain replay the same events from a file written by the new writer as from one written by the SDK (`agent-session.ts:1252-1346`).
- [x] Cursor: a rewind still removes the events it removed before.
- [x] Claude: a Bash call with no background task writes no preference file; one that starts a background task still records its shell details durably before they are needed.
- [x] Claude: dispatch-journal writes are unchanged (same lock, same durability).
- [x] Codex: two catalogue reads with unchanged files read no rollout head the second time; a rollout whose size or mtime moved is re-read; the memo never exceeds its count bound.
- [x] Codex: a dispatch with an unchanged environment script spawns no shell; a changed script is picked up by the next dispatch.

## Invariants to keep

- Cursor's `applyInteractionUpdate` never awaits; charge appended bytes as encoded upper bounds.
- At-most-once prompt dispatch on every bridge: journal writes keep their lock and durability.
- Replay on recovery: an event the SDK would have found in the file must still be found.
- Never let a Codex metadata scan read whole rollout files; `getSessionMetaFromTranscriptPath` reads only the head.
- A catalogue read is metadata: no `lastAccessed` touch, no hydration, no re-attach.
- Every memo has a count bound, and a byte bound where its entries vary in size.
- Never write Cursor's state file directly; `persistBarrier()` and `schedulePersist()` share one queue.

## Decisions

1. **B-1, how to stop the rewrite.**
   - Append-only writer inside the store proxy (recommended): keeps run events and recovery, removes the read-modify-write. Con: the bridge now owns a piece of the SDK store's behaviour and must be re-checked on every SDK bump (add it to the upgrade checklist in `docs/development/upgrade-agents.md`).
   - `persistRunEvents: false`: no bridge code. Con: only valid if `recoverActiveRun` and the stream drain work without persisted events; validate first, and expect recovery after a bridge restart to lose the run's events.
   - Wait for an upstream fix: no risk. Con: unknown timescale; the cost grows with every run.
2. **B-2, the awaited write before a Bash call.** This weakens when shell details reach disk and needs maintainer sign-off.
   - In memory, persisted when a background task correlates (recommended; **chosen, maintainer, 2026-12-06**): no write for the common case. Con: a crash between the command and the correlation loses the details for that one command.
   - Coalesce and write behind, never awaited in PreToolUse: keeps a durable record of every command. Con: still one write per burst.
   - Leave as is.
3. **B-6, cache lifetime.**
   - Per-path memo on size and mtime, no time-based expiry (recommended): a file that did not change is never re-read.
   - Lengthen the 2 s lifetime: one-line change. Con: still re-reads everything when it expires.

## Done when

- [x] B-1's before and after byte and fsync counts per stream update are in Notes.
- [x] The upstream report draft exists.
- [x] Each remaining box is ticked or struck with a dated reason.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and each
bridge's owning tests. Review preparation runs `mise run test`. Bridge changes
need a `dev:test` profile restart before any browser check, because the
profile runs bridges from `dist`. No paid provider call: fake or recorded
streams only.

## Needs live evidence or user approval

- The upstream report is filed by the user only.
- Live-provider confirmation of Cursor recovery still needs an authorized paid run. The offline test drives the bridge recovery and the real SDK store and stream with a seeded local run.
- ~~The durability changes in Decisions 2 need the maintainer's sign-off before they merge.~~ Signed off by the maintainer on 2026-12-06 (option A).

## Notes

**Status (2026-12-06).** Done. The **B-2** box and its Claude test waited on
the maintainer's sign-off for Decision 2; the maintainer approved option A on
2026-12-06 and it was built then.

**B-2, Decision 2: option A, approved by the maintainer, 2026-12-06.** Shell
command details stay in memory and are persisted only when a background task
correlates with the call. What was built, in
`bridges/claude-bridge/src/services/session-manager-background-tasks.ts`:

- `recordShellCommand` (PreToolUse) and `recordShellResult` (PostToolUse and
  PostToolUseFailure) cache the details in `session.shellCommands` and write
  nothing when no task names the call, which is the common case. Before,
  each awaited a locked rewrite of the session preference file.
- When a task correlates, the details are queued for the preference file
  once (`correlateShellTaskFields`, marking the cached entry `durable` so
  progress frames for the same task do not write again). A hook that finds
  the task already registered awaits that write, as before; the task edge
  (`takeShellTaskFields` in `system-tasks.ts`) does not await it, as
  `persistSettledWorkflowDetails` already did not. New fields (a later result)
  clear the mark and are written on the next correlation.
- Durability: a crash between a command and its task's correlation loses that
  one command's details (the con the decision names). The preference-file
  lock, its temp-file-and-rename write and the dispatch journal are unchanged.
- Tests (`session-manager-persistence.test.ts`, both fail on the old code):
  "a Bash call with no background task writes no preference file" and "a call
  a background task correlates on its edge still persists its details once".
  The existing "keeps successful/failed shell details through eviction and
  restart" cases cover a call whose task was already registered.

**Re-check of the cited sites (2026-12-06, `main` at `cd59fada5`).**

- B-1: `@cursor/sdk` is still pinned at 1.5.3. Re-read in the shipped bundle
  (`dist/esm/index.js`, the JSONL store's run-event class): `append` reads
  the whole file, `find`s the idempotency key, computes the sequence with
  `filter`/`reduce`, pushes and rewrites the whole file through a temporary
  file with an fsync and rename, all inside one process-wide promise queue.
  `runs.delete` deletes its runs' events through its own reference to the
  run-event store, outside any wrapper of `runEvents`. The SDK's event store
  adapter reads with `runEvents.list` (`listRunEvents`), which is what the
  stream drain and recovery go through. `persistRunEvents` is still unset.
  The cited lines moved by a few after this change (`sdk-runtime.ts` now
  builds the store at `:42-47`). No other drift.
- B-2: as cited. The lock also serves the dispatch journal.
- B-6: as cited; seven `invalidateTranscriptCatalogCache` call sites.
- B-7: as cited.
- B-11: as cited, with one correction to the fix. The script's output does
  not depend on the script alone: it sources the setup-time snapshot
  (`ORKESTRATOR_RUNTIME_ENV_FILE`) and the PATH entries it lists, reads the
  GitHub credential file, creates `bash-env.sh`, and adds each well-known
  tool directory only when it exists. A stat of the script alone would miss a
  rotated credential and a tool installed after start-up. The fix therefore
  fingerprints all of those inputs (below).

**B-1, measurement (2026-12-06).** `bun bridges/cursor-bridge/scripts/measure-run-events.ts`:
`@cursor/sdk` 1.5.3, Bun 1.4.4, Linux x86-64, no provider. Bytes are the
process's `rchar`/`wchar` from `/proc/self/io` around each append (the
counter's own `/proc` read is the ~115 B left in "read"); fsyncs count
`fs.fsync` (the SDK) and the writer's `fdatasync`. 50 stream updates of one
small assistant text delta each, into a file of earlier runs' events:

| Writer | File | First update: read / written / fsyncs | Each later update (mean of 50): read / written / fsyncs |
| --- | --- | --- | --- |
| SDK (before) | 1.0 MB | 1,000,394 B / 1,000,717 B / 1 | 1,011,375 B / 1,011,711 B / 1 |
| append-only (after) | 1.0 MB | 1,000,398 B / 515 B / 1 | 113 B / 480 B / 1 |
| SDK (before) | 10.0 MB | 10,000,830 B / 10,000,631 B / 1 | 10,011,814 B / 10,011,625 B / 1 |
| append-only (after) | 10.0 MB | 10,000,545 B / 515 B / 1 | 116 B / 480 B / 1 |

**B-1, open tradeoff.** A cold or evicted run still seeds through the SDK's
`list`, which reparses the entire file. Retaining this path keeps the SDK's
replay ordering and corruption checks in charge and bounds the bridge's
cursor memory. A shared startup scan would need its own reader and a way to
distinguish a new run from an evicted one. The mixed-workload benchmark
interleaved 10 new runs with 50 updates to a tracked run. For a 1 MB history,
the mean read was 1,014,151 B on the first update of each new run and 110 B
on later tracked updates. For a 10 MB history, those means were 10,014,357 B
and 113 B. The reads include the measurement counter overhead. Later tracked
updates wrote 480 B and synced once at either size.

**B-1, what changed.** `bridges/cursor-bridge/src/run-event-log.ts` wraps the
store (`withAppendOnlyRunEvents`, inside the orphan observer in
`sdk-runtime.ts`). It replaces only `runEvents.append`: per-run last sequence
and idempotency keys in memory (at most 64 runs, at most 1,024 keys and
64 Ki characters of keys per run; past a bound it falls back to the file),
seeded through the SDK's own `list`; one line per event in the SDK's record
shape, `fdatasync`ed. `runEvents.delete` and `runs.delete` run on the same
queue and forget the remembered runs. The first append and the first after
a failed append check the final nonblank record against the SDK's schema.
An invalid final record is dropped, and a valid record missing its newline
is kept and terminated. Short writes finish the UTF-8 buffer before the
event is acknowledged. The SDK-bump re-check is in
`docs/development/upgrade-agents.md` (Cursor, step 2) and
`bridges/cursor-bridge/AGENTS.md`. The store tests compare SDK list and
decode results for both writers. An offline recovery test uses the real
SDK to write events, then drives the bridge's `resumeSession` through
replay, tailing a new event and terminal settlement against a reopened
store. Recovery re-reads the terminal run record when the detached SDK
handle cannot wait.

**B-1, upstream.** Draft at
[`docs/upstream-issues/cursor-sdk-jsonl-run-events-append-rewrites-file.md`](../../docs/upstream-issues/cursor-sdk-jsonl-run-events-append-rewrites-file.md),
status `draft` (tracker and duplicate search not done). Not filed; only the
user files it.

**B-2, done part.** Staging-file reclaim (a `readdir` of the shared
preferences directory) ran on every preference write. It now runs on this
process's first lock of a path and once per contended acquisition
(`reclaimOwnerStagingFilesOnce` in `session-preferences.ts`). Lock
acquisition, stale-lock recovery, the temp-file-and-rename write and the
dispatch journal are unchanged. This removes one of the two directory
listings per Bash call; the two locked rewrites went with Decision 2's option
A (above).

**B-6.** `bridges/codex-bridge/src/history/session-head-memo.ts` keeps the
facts derived from each rollout head (id, first-prompt title, timestamp,
cwd, parent thread, agent path) keyed on size, mtime, ctime and inode, with
no time-based expiry, at most 8,192 entries and 8 MiB estimated. Per-caller
fallbacks (index title, `updatedAt`) are applied on every read, not memoised.
The catalogue reads heads 8 at a time and folds them in walk order. The
catalogue's own 2 s TTL and invalidations are unchanged; a rebuild now costs
a `stat` per unchanged resident rollout. At capacity the memo bypasses new
entries to retain hits on repeated catalogue walks. Failed reads are retried
on the next walk.

**B-7.** `bridges/cursor-bridge/src/transcript.ts` keeps each row's
per-sub-agent child byte totals; `noteRowRevised` (which `rowChanged` and
every in-place row change call) drops them, as does a replaced or
shortened part array, whole-row eviction or a new transcript epoch. At most
256 rows per session.
A child group whose remembered total is inside its budget is not serialised.

**B-11.** `bridges/codex-bridge/src/runtime-env-inputs.ts` fingerprints what
the script reads: the script, the snapshot file (content and the PATH
entries and soft exports it lists), `bash-env.sh`, the credential file, every
tool directory the script probes, and the environment it starts with.
`refreshRuntimeEnvironment` skips the shell when the fingerprint matches the
last successful read and that read is under 5 minutes old (a backstop for an
input this list misses). A read during which an input moved is not
remembered. Snapshot reads require a regular file of at most 256 KiB. A
managed credential read failure, or an older installed helper that cannot
confirm the read, also bypasses the memo. An empty credential file still
revokes the token. A test checks the list against `docker/runtime-env.sh`.

**Not changed: branch name.** The pipeline created the branch
`bridge-write-paths-cfeda51153be-r1`, without the ID. It was left as it is so
the pipeline's own push and pull request steps keep working; the pull request
title carries the ID.

## Work log

- 2026-12-06: B-1 (measure, fix, upstream draft), B-6, B-7, B-11 and the
  durability-neutral part of B-2 built in one change. B-2's awaited write
  waits on Decision 2.
- 2026-12-06: B-2 option A and its Claude test built after the maintainer's
  sign-off (efficiency sign-offs pipeline, branch
  `efficiency-signoffs-4e59ade519b4-r1`). Every box is done; status `done`.
