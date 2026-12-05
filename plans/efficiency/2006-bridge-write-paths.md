---
id: 2006
title: "Bridge write paths and per-read file scans"
phase: 2
plan: "B-1, B-2, B-6, B-7, B-11"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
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

- [ ] Re-open each cited site on the current tree, and re-read the pinned `@cursor/sdk` bundle for B-1 (the pin may have moved). Record drift in Notes.
- [ ] **B-1, measure.** With a fake Cursor run (no provider call), count bytes read and written and fsyncs per stream update at a `run_events.ndjson` of 1 MB and 10 MB. Record the figures.
- [ ] **B-1, fix.** In the existing store proxy, replace `runEvents.append` with an append-only writer: per-run sequence and idempotency keys held in memory (seeded from one read of the file at start), one appended line per event, the same record shape the SDK reads back. See Decisions.
- [ ] **B-1, upstream.** Draft a report for Cursor under `docs/upstream-issues/` (one file, with the "Before filing" checklist). Only the user files it.
- [ ] **B-2.** Keep shell command details in memory and persist only when a background task correlates with the command, or coalesce queued updates per session. Do not await the durable write in PreToolUse. Reclaim staging files once at start-up, or only on `EEXIST`. See Decisions.
- [ ] **B-6.** Memoise the small derived `PersistedSessionMeta` per rollout path, keyed on size and mtime, with a count bound; read heads with bounded concurrency.
- [ ] **B-7.** Keep per-(row, parent) byte totals for sub-agent children, invalidated when the row's revision moves.
- [ ] **B-11.** Skip the shell spawn when the managed environment script's stat is unchanged since the last read.

## Tests

- [ ] Cursor: N stream updates append N lines and never rewrite the file; an idempotency key seen before is not appended twice, including after a restart seeded from the file.
- [ ] Cursor: `recoverActiveRun` and the `run.stream()` drain replay the same events from a file written by the new writer as from one written by the SDK (`agent-session.ts:1252-1346`).
- [ ] Cursor: a rewind still removes the events it removed before.
- [ ] Claude: a Bash call with no background task writes no preference file; one that starts a background task still records its shell details durably before they are needed.
- [ ] Claude: dispatch-journal writes are unchanged (same lock, same durability).
- [ ] Codex: two catalogue reads with unchanged files read no rollout head the second time; a rollout whose size or mtime moved is re-read; the memo never exceeds its count bound.
- [ ] Codex: a dispatch with an unchanged environment script spawns no shell; a changed script is picked up by the next dispatch.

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
   - In memory, persisted when a background task correlates (recommended): no write for the common case. Con: a crash between the command and the correlation loses the details for that one command.
   - Coalesce and write behind, never awaited in PreToolUse: keeps a durable record of every command. Con: still one write per burst.
   - Leave as is.
3. **B-6, cache lifetime.**
   - Per-path memo on size and mtime, no time-based expiry (recommended): a file that did not change is never re-read.
   - Lengthen the 2 s lifetime: one-line change. Con: still re-reads everything when it expires.

## Done when

- [ ] B-1's before and after byte and fsync counts per stream update are in Notes.
- [ ] The upstream report draft exists.
- [ ] Each remaining box is ticked or struck with a dated reason.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and each
bridge's owning tests. Review preparation runs `mise run test`. Bridge changes
need a `dev:test` profile restart before any browser check, because the
profile runs bridges from `dist`. No paid provider call: fake or recorded
streams only.

## Needs live evidence or user approval

- The upstream report is filed by the user only.
- A real Cursor run to confirm recovery end to end is a paid provider call; ask before running one.
- The durability changes in Decisions 2 need the maintainer's sign-off before they merge.

## Notes

## Work log
