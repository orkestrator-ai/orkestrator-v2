---
id: 1005
title: "Validation plan and tooling"
phase: 1
plan: "V-1 (root allowance), V-2, V-8, V-9, V-10, V-11, M-1"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
---

# 1005 · Validation plan and tooling

- **Report:** [V. Validation, CI and build](../../docs/reports/2026-12-05-efficiency.md#v-validation-ci-and-build), [M. Measurement tooling](../../docs/reports/2026-12-05-efficiency.md#m-measurement-tooling)
- **Depends on:** none
- **Blocks:** [2007](2007-ci-caches-and-job-gating.md), [3004](3004-test-concurrency.md)
- **Parallel with:** 1001, 1002, 1003, 1004 and every Phase 2 item except 2007
- **Size:** S
- **Area:** `scripts/`, `mise.toml`, `turbo.json`, `.github/workflows/ci.yml`, `tests/`

## Goal

A complete test run finishes sooner on the hosts and runners the project
uses, without raising the 8-worker ceiling, and the efficiency harness can be
trusted as a gate again. Read
[`docs/development/testing-guide.md`](../../docs/development/testing-guide.md)
before changing the runner.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| V-1 (first part) | `planWorkers` gives the root group one worker on any host of 8 cores or more: `root = max(1, budget − 1 − bridges − workspace × concurrency)` is `8 − 1 − 2 − 2×2 = 1`, though the comment says root absorbs the remaining capacity. | `scripts/test-all.ts:918`, `:1020-1047`; `docs/development/test-wait-review.md:134-148` | re-checked (the durations in the test-wait review are from 2026-11-13 and were not re-measured) | High |
| V-2 | The CI workspace shard runs six packages serially with one worker each on a dedicated four-core runner. | `.github/workflows/ci.yml:340-349`, `:437-444`; `scripts/test-all.ts:1033-1034`, `:1214-1222`; `tests/unit/test-all.test.ts:659-665` | traced | Medium |
| V-8 | `test:files` and `test:changed` rebuild the CLI outside Turbo right after Turbo built it. | `scripts/test-files.ts:523-525`, `:612`; `scripts/test-all.ts:1747-1754` | traced | Low–Medium |
| V-9 | The same projects are typechecked more than once per validation (`build` re-runs `bun check` for four packages), and three root-level checks are never cached. | `mise.toml:463-470`; `apps/web/package.json:7` | traced; the cost was measured in seconds | Low |
| V-10 | Every test file repeats three temp-directory sweeps that are needed once per run. | `tests/isolate-git-config.ts`; `tests/isolate-worktree-dir.ts`; `tests/private-tmpdir.ts:50-74`; `tests/temp-sweep.ts:76-91` | traced | Low |
| V-11 | Workspace setup builds the five bridges as five serial Turbo invocations. | `mise.toml:211-221` | traced | Low |
| M-1 | `mise run efficiency:baseline` exits 1 after writing its report: workloads open a `StorageService` in a temporary directory and remove the directory without `close()`, and the WAL checkpointer's failure handler then throws on the orphaned handle. Reproduced twice (161 `SQLiteError: disk I/O error` traces). The cause is read from the traces and the code. | `scripts/efficiency/workloads-storage.ts:38-44`, `:122`, `:135`; `scripts/efficiency/workloads-supervision.ts:23-27`, `:595`; `apps/backend/src/core/storage/checkpointer.ts:240-259`, `:313-317`, `:353-357` | measured (the exit), cause traced | Low for the product; the harness gates structural efficiency changes |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline.** Record one `mise run test` wall time and per-group durations on a named host before changing the plan.
- [ ] **V-1.** Give root a default-tier allowance on larger hosts inside the 8-worker ceiling (see Decisions), fix the comment to match, and measure the same run again. Watch for the UI-worker SIGTERM/SIGSEGV crashes that set the cap; if they return, revert and record it.
- [ ] **V-2.** Mirror the backend-only branch for a workspace-only selection, so a shard that is alone on its runner uses its cores. Update `tests/unit/test-all.test.ts`.
- [ ] **V-8.** Have `test:files` and `test:changed` call the cached Turbo build of the CLI and not rebuild it.
- [ ] **V-9.** Make `build` depend on `typecheck` where it re-runs `bun check`, and move the three root-level checks into a cached task.
- [ ] **V-10.** Run the three temp-directory sweeps once per runner process, not once per test file.
- [ ] **V-11.** Build the five bridges with one Turbo call, as `dev:test` already does.
- [ ] **M-1.** Close each `StorageService` before `withTempDir` removes its directory, in both workload files. Confirm `mise run efficiency:baseline` exits 0.
- [ ] **M-1.** In `SharedCheckpointer.onFailure`, do not let `setThreshold` throw out of the worker message handler; degrade to inline checkpoints and log. Add a test. This is a backend change in an otherwise tooling item; keep it in the same pull request because it is the cause.

## Tests

- [ ] `tests/unit/test-all.test.ts`: the plan for 8, 12 and 18 cores gives root more than one worker and never plans more than 8; the 4-core workspace-only plan uses the runner's cores.
- [ ] A checkpointer test: a failure reported for a closed or missing database does not throw from the message handler.
- [ ] `mise run efficiency:baseline` exits 0 and writes all 15 workloads.
- [ ] `tests/unit/ci-workflows.test.ts` passes if `ci.yml` changes.

## Invariants to keep

- The aggregate stays at or under 8 workers. To-do [0030](../../docs/todo/cross-cutting/0030-test-suite-and-ci-health.md) records that ceiling as a constraint; raising it is [3004](3004-test-concurrency.md)'s question, not this item's.
- Only one complete aggregate run holds a host at a time (`host:aggregate-test-suite`).
- Test tasks stay uncached; only build and typecheck tasks are cached.
- The default suite stays deterministic and makes no paid provider call.
- Worker counts travel outside the Turbo hash.

## Decisions

1. **V-1, where root's extra workers come from.**
   - Take one of the two workspace concurrency slots on hosts of 12 cores or more (recommended as the first experiment): root goes from 1 to 3 workers. Con: web's lane gets longer; the measurement decides.
   - Hand freed slots to root when bridges and the protocol check finish: no lane gets shorter. Con: the count is fixed at spawn today, so this needs a second root invocation or a restart, which is a larger change.
   - Leave the plan and only fix the comment: no risk. Con: the long pole stays.
2. **V-10, where the once-per-run sweep lives.**
   - In the runner before the groups start (recommended): one place, one run.
   - In a preload guarded by a marker file: works for a direct `bun test` too. Con: a marker is one more piece of temp state to clean.

## Done when

- [ ] Before and after wall times for `mise run test` on the same host are in Notes, with the worker plan used.
- [ ] `mise run efficiency:baseline` exits 0.
- [ ] Each remaining box is ticked or struck with a dated reason.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`,
`tests/unit/test-all.test.ts` and the other owning tests. This item edits the
aggregate runner, so run `mise run test:full` once through `test:logged`
before handing off, as `AGENTS.md` asks for runner changes.

## To-dos to update

- [0030](../../docs/todo/cross-cutting/0030-test-suite-and-ci-health.md) task 7: record the new root allowance and the measured result.

## Notes

## Work log
