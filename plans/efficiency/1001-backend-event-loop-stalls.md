---
id: 1001
title: "Backend event-loop stalls and awaited start-up scans"
phase: 1
plan: "S-1, S-11, S-12, S-13, L-3, L-10, D-5"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline (efficiency 1001)"
branch: "backend-event-loop-b3951e6d694f-r1"
pr: ""
updated: 2026-12-06
---

# 1001 · Backend event-loop stalls and awaited start-up scans

- **Report:** [S. Storage, change tracking and git](../../docs/reports/2026-12-05-efficiency.md#s-storage-change-tracking-and-git) (S-1, S-11, S-12, S-13), [L. Background loops](../../docs/reports/2026-12-05-efficiency.md#l-background-loops-and-external-processes) (L-3, L-10), [D. Desktop startup](../../docs/reports/2026-12-05-efficiency.md#d-desktop-startup-toolchain-containers-and-cli) (D-5)
- **Depends on:** none
- **Blocks:** [2001](2001-row-level-store-writes.md), [2008](2008-gateway-and-terminal-per-frame-work.md), [3003](3003-idle-tabs-container-prs-and-scope-scans.md) (shared files)
- **Parallel with:** 1002, 1003, 1004, 1005, 2002, 2006, 2009, 3001
- **Size:** S
- **Area:** backend (`apps/backend/src/core`)

## Goal

The backend's one thread is never held for a whole worktree walk, and the
gateway does not wait for maintenance scans before it listens. Idle maintenance checks revisions and skips the full sweeps while there is
no work to advance.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| S-1 | A warm host capture walks every candidate path as one chain of synchronous system calls, with no yield. Measured 0.9–1.0 s per pass on a 13,822-file checkout, with a 2 ms timer firing 0 times during the walk. | `apps/backend/src/core/change-tracking/capture.ts:904-946` (describe loop), `change-tracking/confined-read.ts:95-135`, `change-tracking/object-store.ts:247-251`, `change-tracking/policy-registry.ts:100` | measured, re-checked | High |
| S-11 | Every evidence pull writes a ledger row even when nothing changed, about every 2 s per environment and provider. | `change-tracking/service.ts:770-773`, `change-tracking/change-ledger.ts:331-336`, `:347-353` | traced | Low–Medium |
| S-12 | `closeWindow` visits every tool window the worktree has in the ledger; there is no index on `(worktree_id, closed_seq)`. | `change-tracking/change-ledger.ts:1187-1193`, `change-tracking/ledger-schema.ts:276-277` | traced | Low–Medium |
| S-13 | `updateStoreRows` drops the whole-store row cache that `updateStoreRow` carries forward. | `storage/database.ts:1305-1307` against `:1183-1197`; caller `agent-mail-store.ts:676` | traced | Low |
| L-3 | `init()` awaits a serial per-environment tmux orphan sweep, then a presence refresh and two drains, before the gateway listens. | `core/index.ts:2854-2864`, `:2941-2956`; `tmux/commands.ts:596-712`; `commands/registry-teardown.ts:473-599` | re-checked | Medium |
| L-10 | Two always-on 5 s sweeps (rich interactions, credentials) run their queries with nothing outstanding. | `rich-interactions/service.ts:1134-1166`; `credentials/service.ts:31`, `:74-119`; `credentials/access.ts:700-728` | traced | Low |
| D-5 | `init()` awaits a full terminal-history retention scan (up to 8,192 directories) before the gateway listens, and the first terminal session repeats it. | `core/index.ts:2538`; `terminals/history.ts:593-606`, `:482-579` | re-checked | Medium–Low |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **S-1.** In the host describe loop, yield to the event loop (`setImmediate`) every N files or every few milliseconds of elapsed time. Keep byte-budget accounting sequential and the inventory recheck as the consistency decision. Do not change the container executor.
- [x] **S-1.** Add a lateness probe test: a short timer keeps firing during a warm capture of a fixture worktree of a few thousand files.
- [x] **S-11.** Skip the ledger write when this process has already recorded the same key and nothing changed. See Decisions. *Approved by the maintainer on 2026-12-06 (Decision 2, first option); see Notes.*
- [x] **S-12.** Add the `(worktree_id, closed_seq)` index through the ledger's startup index installer and split the overlap query into indexed seeks for open and recently closed windows. Extend `ledger-scan-plans.test.ts` to assert the plan uses the new index.
- [x] **S-13.** Make `updateStoreRows` publish a copied row map with the written rows replaced, as `updateStoreRow` does.
- [x] **L-3.** Start the startup tmux orphan sweep without awaiting it (or leave it to the first 60 s pass), and do the same for the presence refresh and the two drains that 2 s jobs repeat. Record why the order is safe: the sweep has a one-hour grace before it reaps anything.
- [x] **D-5.** Do not await the startup `pruneStorage`; mark the root pruned when the prune starts so the first session does not repeat it.
- [x] **L-10.** Use one timer per service for due work and lightweight shared-store revision checks. Avoid full idle sweeps. Each keeps an explicit stop that its owner calls (invariant 15).

## Tests

- [x] The S-1 lateness probe above.
- [x] A capture's result (manifest, byte budget, skipped set) is identical with and without the yield, on the existing capture tests.
- [x] `init()` resolves while a stubbed tmux sweep and a stubbed history prune are still pending, and both still run to completion.
- [x] A rejected background sweep or prune is logged and does not reach the fatal rejection guard.
- [x] Outbox retries survive slow deliveries and pagination. Idle revision checks discover peer work. Credential expiries run when due and failed writes back off.
- [x] `updateStoreRows` followed by a snapshot read issues no whole-store select.

## Invariants to keep

- A capture's inventory recheck stays the consistency decision: yielding must not let a capture publish a mixed snapshot.
- Unhandled rejections are fatal under Bun: every promise that is no longer awaited gets a rejection handler.
- Approval and credential expiries still deny on time (invariant 10); a longer timer must not delay an expiry.
- Never hold a SQLite transaction across an `await`.
- Anything that schedules its own work exposes a stop its owner calls, and tests call it in `afterEach`.

## Decisions

1. **How S-1 yields.**
   - Every N files: simple and deterministic in tests. Con: N files cost different time on different disks.
   - Every few milliseconds of elapsed time (recommended): bounds the stall directly. Con: needs a clock read per file, which is cheap next to the system calls.
2. **S-11, whether the unchanged pull still writes.** This is a durable ledger row.
   - Skip when this process already recorded the key (recommended; **chosen, maintainer, 2026-12-06**): removes a write every 2 s per environment. Con: a reader that relies on the row's timestamp as a liveness signal would lose it; check for one before changing.
   - Leave as is: no risk, keeps the write.
3. **L-3, where the startup sweep runs.**
   - Not awaited, started from the same place (recommended): keeps today's timing for the sweep itself.
   - Left to the first 60 s job pass: less code. Con: the first sweep after a restart runs a minute later.

## Done when

- [x] A timer keeps firing during a warm host capture.
- [x] The gateway's ready line does not wait for the tmux sweep or the history prune.
- [x] An idle sweep checks shared-store revisions without scanning outstanding records.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the tests
that own the changed files through `mise run test:files`. Review preparation
runs `mise run test`. No scenario suite applies.

## To-dos to update

- [0741](../../docs/todo/cross-cutting/0741-backend-responsiveness-under-load.md): add a note that S-1's stall is fixed here, if its tasks mention capture cost.

## Notes

### S-11: approved by the maintainer, 2026-12-06

Decision 2, first option (skip the write when this process already recorded
the key), approved by the maintainer on 2026-12-06 and built by the
efficiency sign-offs pipeline. `ChangeTrackingService.pullEvidence` now calls
`recordEvidenceSourceOnce`, which skips the ownership upsert when this process
already committed the same `environmentId\0sourceKey` row. The row's value is
its source key, so "same key and value" is the same pair; a different source
key is a different row and is written. Details:

- The key is remembered only after the write's transaction commits, so a
  failed write is retried by the next pull.
- The memo is a `Set` bounded at 1,024 entries, like `sources`; the oldest is
  dropped, and an evicted key is simply written again on its next pull.
- Environment deletion and the end of its purge forget that environment's
  keys, because the purge deletes its `evidence-source:` rows.
- The ingestion path (`evidence-ingestion.ts:178`) still writes the row inside
  its own transaction; it runs only when a pull has entries.
- Test: `service-evidence.test.ts`, "S-11: a repeated pull does not rewrite a
  source row this process already recorded" (six pulls, one write; a new
  source key is written; a failed write is retried). It fails on the old code.

What the decision rested on, from re-reading the code on 2026-12-06 before
sign-off:

- `pullEvidence` (`change-tracking/service.ts:770-773`) runs
  `recordEvidenceSource` in its own ledger transaction on every pull; the other
  caller, `evidence-ingestion.ts:178`, writes it again inside the ingestion
  transaction.
- The row is `change_ledger_meta (key, value)`: an upsert of the same value, with
  no timestamp column. No reader can use it as a liveness signal. Its readers
  are `evidenceSources` (`change-ledger.ts:338-345`, the value only, used by
  environment deletion at `service.ts:436`) and the purge's prefix delete
  (`ledger-retirement.ts:487`).
- Options for the maintainer: (a) skip the call when this process already
  recorded the key (the item's recommendation; a process-local `Set` bounded
  like `this.sources`); (b) keep the call but make the upsert a no-op when the
  value is unchanged (`ON CONFLICT(key) DO UPDATE SET value = ?2 WHERE value !=
  ?2`), which still opens a write transaction but dirties no page; (c) leave
  it as is.

### Re-check of the cited sites (2026-12-06, against `cd59fada5`)

No finding was wrong or already fixed, so no box is struck. Drift:

- **S-1:** `capture.ts:904-946` still the describe loop; confirmed the stall
  needs the service's one-hour fence grace (`policy-registry.ts:124`): with an
  `ObjectStore`'s default grace of 0, `reuse` renews every fence with an async
  `utimes` (`object-store.ts:251-258`), which yields by itself.
- **S-11:** sites unchanged (`service.ts:770-773`, `change-ledger.ts:331-336`,
  `:347-353`).
- **S-12:** `change-ledger.ts:1181-1193` is `overlappingWindows`, the query
  `closeWindow` (`worktree-owner.ts:583-617`) runs; `ledger-schema.ts:276-277`
  unchanged.
- **S-13, L-3, D-5:** sites unchanged.
- **L-10:** the two sweeps are not alike. The rich-interaction sweep has no
  expiries: it retries `pending` and `queued` outbox receipts (request expiry
  is evaluated at read time, `isRichInteractionOpen`). The credential sweep
  expires requests and grants, but also retries vault and run-directory
  cleanups, recovers unavailable connections, cancels running operations a
  remote cancel reached, and (for the registry writer) settles dead owners'
  work, none of which has a due time. Idle revision checks also detect work
  committed by a peer. See Decisions taken.

### Decisions taken (2026-12-06)

- **S-1, how to yield:** every 4 ms of elapsed time (the recommended option),
  with `setImmediate`, at each record of the describe loop and of the
  missing-bytes fetch loop. A clock read per record is cheap next to the
  `openat`/`fstat` it follows. `CaptureRequest.yieldIntervalMs` exists so the
  identity test can compare a pass that never yields. The container executor is
  unchanged; its loop gets the same check, which rarely fires because its
  batches already await a process.
- **S-12, where the index is built:** through `LedgerRetirement.ensureIndexes`
  (run by `ChangeTrackingService.start` before reconciliation), the ledger's
  existing path for added indexes, not a file schema version bump. A version
  bump would make an older build refuse the ledger file (versions newer than
  the build are refused) and would take a pre-migration snapshot of a ledger
  that reached 1.26 GB on one host. The index is a full one on
  `(worktree_id, closed_seq)`; building it reads `change_tool_windows` once, on
  the first start after the upgrade. The query is two `UNION ALL` seeks (open
  windows; windows closed at or after the closing window opened).
- **L-3, where the startup sweep runs:** not awaited, started from the same
  place (recommended), through the 60 s job's coalescing guard so the first job
  pass cannot run a second sweep beside it. The handler is wrapped in an async
  function so a synchronous throw is logged, not thrown out of `init()`.
- **D-5:** `pruneStorage` marks the root pruned as it starts. The prune
  rechecks liveness before removal, and collector initialization waits for
  removal already in flight for its directory. The explicit startup prune
  reports unexpected filesystem errors to the backend startup logger.
- **L-10, rich interactions:** delivery retries run at 5 s intervals while
  outstanding. A pass preserves retry requests made during the pass and
  checks from the beginning after a paginated traversal wraps. An idle
  timer reads only the receipt store revision and sweeps on change.
- **L-10, credentials:** the timer uses the earliest expiry or timed cleanup
  poll. The registry writer also checks credential-store revisions every 5 s
  to discover peer work, and a failed sweep write backs off for one interval.
  Every credential use still checks expiry itself.

### Measurements

- **S-1** (item marks no box as needing a baseline; measured because the
  finding was). `output/efficiency-1001/s1-probe.ts` (not committed): a
  committed fixture of 13,822 files, the host executor with a zero settle
  window and the service's one-hour fence grace, three warm captures each with
  `yieldIntervalMs: Infinity` (before) and the default (after), a 2 ms
  `setInterval` running throughout. beelink, 2026-12-06:

  | | Walk | Timer fires during the walk | Longest stall |
  | --- | --- | --- | --- |
  | Before (no yield) | 142, 127, 140 ms | 0, 0, 0 | 142, 127, 140 ms |
  | After (4 ms yield) | 149, 175, 168 ms | 37, 42, 41 | 4.5, 6.7, 10.5 ms |

  The walk is 0.13–0.14 s here against the report's 0.9–1.0 s on its host and
  checkout; the fixture's files are small. The longest stall is now bounded by
  the yield interval plus one file, whatever the walk's length; the walk takes
  about 10–25 % longer because other work runs inside it.
- **S-12, S-13, L-3, D-5, L-10:** no measurement (the item lists none; each
  mechanism is plain). Their tests assert the mechanism: the query plan, no
  whole-store fetch, `init()` resolving with the sweep and prune pending, and
  lightweight idle revision probes with no full sweep while the revisions are stable.

## Work log

- 2026-12-06: build pipeline on branch `backend-event-loop-b3951e6d694f-r1`.
  Done: S-1, S-12, S-13, L-3, D-5, L-10 and all six tests. S-11 left open for
  sign-off. New tests: `change-tracking/capture-event-loop-yield.test.ts`,
  the S-12 block in `change-tracking/ledger-scan-plans.test.ts`, the S-13
  tests in `storage/database-update-rows.test.ts`,
  `index-startup-background.test.ts`, `terminals/history-startup-prune.test.ts`,
  `rich-interactions/sweep-timer.test.ts`, `credentials/sweep-schedule.test.ts`.
  Each new test was run against the old code once and failed there. To-do 0741
  task 6 got a note; its status is unchanged.
- 2026-12-06: S-11 built after the maintainer's sign-off (efficiency
  sign-offs pipeline, branch `efficiency-signoffs-4e59ade519b4-r1`). Every box is
  done; status `done`.
