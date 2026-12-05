---
id: 1001
title: "Backend event-loop stalls and awaited start-up scans"
phase: 1
plan: "S-1, S-11, S-12, S-13, L-3, L-10, D-5"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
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
gateway does not wait for maintenance scans before it listens. Work that runs
on a timer with nothing to do stops running.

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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **S-1.** In the host describe loop, yield to the event loop (`setImmediate`) every N files or every few milliseconds of elapsed time. Keep byte-budget accounting sequential and the inventory recheck as the consistency decision. Do not change the container executor.
- [ ] **S-1.** Add a lateness probe test: a short timer keeps firing during a warm capture of a fixture worktree of a few thousand files.
- [ ] **S-11.** Skip the ledger write when this process has already recorded the same key and nothing changed. See Decisions.
- [ ] **S-12.** Add the `(worktree_id, closed_seq)` index through the ledger's schema migration path and split the query so it searches only open windows. Extend `ledger-scan-plans.test.ts` to assert the plan uses the new index.
- [ ] **S-13.** Make `updateStoreRows` publish a copied row map with the written rows replaced, as `updateStoreRow` does.
- [ ] **L-3.** Start the startup tmux orphan sweep without awaiting it (or leave it to the first 60 s pass), and do the same for the presence refresh and the two drains that 2 s jobs repeat. Record why the order is safe: the sweep has a one-hour grace before it reaps anything.
- [ ] **D-5.** Do not await the startup `pruneStorage`; mark the root pruned when the prune starts so the first session does not repeat it.
- [ ] **L-10.** Arm one timer to the earliest outstanding expiry in each of the two services, with no timer when nothing is outstanding. Each keeps an explicit stop that its owner calls (invariant 15).

## Tests

- [ ] The S-1 lateness probe above.
- [ ] A capture's result (manifest, byte budget, skipped set) is identical with and without the yield, on the existing capture tests.
- [ ] `init()` resolves while a stubbed tmux sweep and a stubbed history prune are still pending, and both still run to completion.
- [ ] A rejected background sweep or prune is logged and does not reach the fatal rejection guard.
- [ ] Each of the two sweep services creates no timer with nothing outstanding and fires at the earliest expiry.
- [ ] `updateStoreRows` followed by a snapshot read issues no whole-store select.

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
   - Skip when this process already recorded the key (recommended, needs maintainer sign-off): removes a write every 2 s per environment. Con: a reader that relies on the row's timestamp as a liveness signal would lose it; check for one before changing.
   - Leave as is: no risk, keeps the write.
3. **L-3, where the startup sweep runs.**
   - Not awaited, started from the same place (recommended): keeps today's timing for the sweep itself.
   - Left to the first 60 s job pass: less code. Con: the first sweep after a restart runs a minute later.

## Done when

- [ ] A timer keeps firing during a warm host capture.
- [ ] The gateway's ready line does not wait for the tmux sweep or the history prune.
- [ ] No timer of the two sweep services exists with nothing outstanding.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the tests
that own the changed files through `mise run test:files`. Review preparation
runs `mise run test`. No scenario suite applies.

## To-dos to update

- [0741](../../docs/todo/cross-cutting/0741-backend-responsiveness-under-load.md): add a note that S-1's stall is fixed here, if its tasks mention capture cost.

## Notes

## Work log
