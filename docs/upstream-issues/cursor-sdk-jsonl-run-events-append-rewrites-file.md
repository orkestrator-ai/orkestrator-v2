# Cursor SDK: `JsonlLocalAgentStore` rewrites the whole run-event file on every append

**Tracker:** Cursor, <https://github.com/cursor/cursor/issues> (the `repository` field of `@cursor/sdk` 1.5.3's `package.json`; the package names no `bugs` URL, so confirm the tracker first, see Before filing)
**Status:** draft (2026-12-06): the tracker and the duplicate search are not done yet (Before filing).
**Source:** efficiency plan item 2006, finding B-1 of the 2026-12-05 efficiency report (both retired; `git show 57152c1e1:docs/reports/2026-12-05-efficiency.md`, section "B. Bridges"). The bridge works around it with an append-only writer (`bridges/cursor-bridge/src/run-event-log.ts`).
**Filed:** —

## Issue text

**Title:** `JsonlLocalAgentStore.runEvents.append` re-reads and rewrites all of `run_events.ndjson` (with fsync) on every stream update

**Summary.** With `JsonlLocalAgentStore` and `persistRunEvents` left at its default, every stream update of a local run (text, thinking and partial tool-call deltas, tool start and end, turn end) awaits `runEvents.append`. In 1.5.3 that append reads the whole `run_events.ndjson`, parses every line, scans it for the idempotency key, computes the next sequence over every event of the run, pushes one record and rewrites the whole file through a temporary file with an fsync. The file holds the events of every run of every agent under the store root, and nothing trims it except deleting runs, so each update costs the whole history, and since the send loop awaits the append, a large file slows the stream itself. All store writes also share one process-wide queue, so other store operations wait behind it.

**Reproduction.** No model call is needed. Create a `JsonlLocalAgentStore` on an empty directory, write about 1 MB (then 10 MB) of earlier events to `run_events.ndjson` in the store's own record shape, then call `store.runEvents.append({ runId, eventType: "run_stream_event", payload: createSdkMessageRunStreamEvent(<a small assistant text message>) })` 50 times, counting the process's bytes read and written (`/proc/self/io`, `rchar`/`wchar`) and calls to `fs.fsync`.

Measured on 2026-12-06 with `@cursor/sdk` 1.5.3, Bun 1.4.4, Linux x86-64:

| File | Per append: bytes read | Per append: bytes written | fsyncs |
| --- | --- | --- | --- |
| 1.0 MB | 1,011,375 | 1,011,711 | 1 |
| 10.0 MB | 10,011,814 | 10,011,625 | 1 |

The same workload through an append-only writer (one appended line per event, per-run sequence and idempotency keys kept in memory after one read of the run's events) reads no event data on tracked updates and writes about 480 bytes per append, with one `fdatasync`. On a cursor miss it still uses the SDK's list, which reads the shared log.

**Expected.** An append whose cost does not grow with the file: open in append mode, write one line, sync it; keep each run's last sequence and idempotency keys in memory (seeded from one read), and serialise appends with the store's whole-file rewrites (`runEvents.delete`, and `runs.delete`, which deletes its runs' events).

**Actual.** `In.append` in the bundle (`dist/esm/index.js`, the `JsonlLocalAgentStore` run-event class) calls the whole-file reader, `find` for the key, `filter`/`reduce` for the sequence, `push`, then the whole-file atomic writer, for every event.

**Versions.** `@cursor/sdk` 1.5.3 (read from its shipped bundle). Still the same in 1.5.7 (re-read from its bundled build on 2026-12-11: `append` reads the whole file, scans it for the key and sequence, pushes one record and rewrites the file). Later versions were not checked.

**Impact.** Cost per stream update grows with all run history under the store root; long-lived local agents make every token delta read and rewrite megabytes with an fsync, and back-pressure the stream.

## Existing-report search

Not done yet.

## Before filing

- [ ] Confirm where Cursor takes SDK reports: `@cursor/sdk` names `github.com/cursor/cursor` as its repository and no `bugs` URL; Cursor's forum is the other likely place.
- [ ] Search that tracker (and the forum) for `JsonlLocalAgentStore`, `run_events.ndjson`, `runEvents.append`, `persistRunEvents` and "local store slow".
- [ ] Re-read `runEvents.append` on the then-current `@cursor/sdk` (the bridge's pin is in `bridges/cursor-bridge/package.json`) and re-run `bun bridges/cursor-bridge/scripts/measure-run-events.ts` if the pin moved; update the table and the Versions line.
- [ ] **For the user:** file it, or decide not to.

## After filing

Record the URL and date under **Filed**, set **Status** to `filed`, and update this report's row in the [index](0000-index.md). When Cursor ships an append-only store, the bridge can drop `run-event-log.ts` on the SDK bump that brings it (`docs/development/upgrade-agents.md`).
