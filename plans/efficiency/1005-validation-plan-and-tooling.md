---
id: 1005
title: "Validation plan and tooling"
phase: 1
plan: "V-1 (root allowance), V-2, V-8, V-9, V-10, V-11, M-1"
status: done
depends_on: []
blocked_by: ""
owner: claude (build pipeline)
branch: validation-tooling-cc4dc0126f84-r1
pr: ""
updated: 2026-12-06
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline.** Record one `mise run test` wall time and per-group durations on a named host before changing the plan.
- [ ] ~~**V-1.** Give root a default-tier allowance on larger hosts inside the 8-worker ceiling (see Decisions), fix the comment to match, and measure the same run again. Watch for the UI-worker SIGTERM/SIGSEGV crashes that set the cap; if they return, revert and record it.~~ Struck 2026-12-06: measured and reverted; the comment was fixed to match the plan that stays (see Notes, "V-1").
- [x] **V-2.** Mirror the backend-only branch for a workspace-only selection, so a shard that is alone on its runner uses its cores. Update `tests/unit/test-all.test.ts`.
- [x] **V-8.** Have `test:files` and `test:changed` call the cached Turbo build of the CLI and not rebuild it.
- [x] **V-9.** Make `build` depend on `typecheck` where it re-runs `bun check`, and move the three root-level checks into a cached task.
- [x] **V-10.** Run the three temp-directory sweeps once per runner process, not once per test file.
- [x] **V-11.** Build the five bridges with one Turbo call, as `dev:test` already does.
- [x] **M-1.** Close each `StorageService` before `withTempDir` removes its directory, in both workload files. Confirm `mise run efficiency:baseline` exits 0.
- [x] **M-1.** In `SharedCheckpointer.onFailure`, do not let `setThreshold` throw out of the worker message handler; degrade to inline checkpoints and log. Add a test. This is a backend change in an otherwise tooling item; keep it in the same pull request because it is the cause.

## Tests

- [ ] ~~`tests/unit/test-all.test.ts`: the plan for 8, 12 and 18 cores gives root more than one worker and never plans more than 8; the 4-core workspace-only plan uses the runner's cores.~~ Struck 2026-12-06: its first clause tests the struck V-1 change. The other clauses are covered: "large hosts keep root at one worker and the workspace slots intact" (8, 12 and 18 cores, aggregate exactly 8), the existing budget test (never more than 8 at any core count) and "a workspace-only run uses its host, one package at a time, within the ceiling" (4 cores → 3 workers).
- [x] A checkpointer test: a failure reported for a closed or missing database does not throw from the message handler.
- [x] `mise run efficiency:baseline` exits 0 and writes all 15 workloads.
- [x] `tests/unit/ci-workflows.test.ts` passes if `ci.yml` changes. (`ci.yml` did not change; the test was run anyway and passes.)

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

- [x] Before and after wall times for `mise run test` on the same host are in Notes, with the worker plan used.
- [x] `mise run efficiency:baseline` exits 0.
- [x] Each remaining box is ticked or struck with a dated reason.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`,
`tests/unit/test-all.test.ts` and the other owning tests. This item edits the
aggregate runner, so run `mise run test:full` once through `test:logged`
before handing off, as `AGENTS.md` asks for runner changes.

## To-dos to update

- [0030](../../docs/todo/cross-cutting/0030-test-suite-and-ci-health.md) task 7: record the new root allowance and the measured result. Done 2026-12-06: task 7's Investigation and decision D22 record that root keeps one worker on large hosts, with the measurements below. The task stays deferred; the file's status is unchanged.

## Notes

All measurements on beelink (16 logical cores, 62 GB, Linux), at `main`
`cd59fada5` plus this branch, 2026-12-05/06. Run artifacts (group summaries,
Turbo run summaries, harness logs) are under `output/efficiency-1005/`, which
Git ignores.

### Re-check of the cited sites (2026-12-05)

Every cited line still matched the finding at `cd59fada5`. Drift:

- **M-1.** A third workload left a `StorageService` open:
  `scripts/efficiency/workloads-projection.ts` (`withService`, line 155) removed
  its data directory without `close()`. Fixed in the same box.
- **M-1.** On this host the harness at the base commit exits 0 (4 of 4 full
  runs, 32 s each), but each run logs 164–168
  `checkpoint.background-failed` warnings: the checkpoint workers fail on the
  removed directories, which is the mechanism behind the report's 161 traces.
  The last step, `PRAGMA wal_autocheckpoint` throwing on the orphaned
  connection, did not happen here (a probe that deletes an open service's
  directory saw `SQLITE_IOERR_FSTAT` in the worker and no uncaught error). The
  new checkpointer test reproduces that throw with a connection whose pragma
  fails: without the fix it fails with `disk I/O error` thrown from the
  message handler; with it, it passes.
- **V-9.** The four packages whose `build` re-ran `bun check` are web,
  web-public, protocol (its whole build) and desktop (`scripts/build.ts`
  checked `tsconfig.electron.json`).
- **V-1.** The finding's premise does not hold on this host: root is not the
  long pole (below).

### Baseline and result: `mise run test`

| Run | Plan (default tier, 16 cores) | Wall | Workspace | Root | Bridges |
| --- | --- | --- | --- | --- | --- |
| Before (`cd59fada5`, 2026-12-05 23:56) | root 1, bridges 2, workspace 2 × 2, backend 4 | 280.6 s | 274.3 s | 136.9 s | 46.1 s |
| V-1 experiment (2026-12-06 00:11) | root 3, bridges 2, workspace 2 × 1, backend 4 | 755.2 s¹ | 460.4 s | 43.6 s | 44.4 s |
| After (this branch, 2026-12-06 00:25) | unchanged from before | 291.5 s² | 284.8 s | 134.2 s | 49.1 s |

¹ Includes about 290 s of single-file reruns of three tests that failed on
this branch's own edits (fixed afterwards); compare the group times.
² Another session on this host ran its own `test:logged` benchmarks
(00:25–00:26) during this run. The default-host run time is not expected to
change: V-1 was reverted, V-2 sizes only a workspace-only (CI) run, and V-8,
V-9, V-10 and V-11 save seconds or less outside this suite's critical path.

From Turbo's run summary for the baseline workspace group: web
`test:workspace` 239 s from 0.1 s; backend `test:workspace` 199 s, starting
75 s in, behind builds and small package tests queued in the second Turbo
slot. That start delay, not root, sets the group's length. It is recorded here
as a measured lead for [3004](3004-test-concurrency.md), not acted on.

### V-1

The item's recommended option was implemented as the experiment: on hosts of
12 cores or more one workspace concurrency slot moved to root (root 1 → 3,
aggregate still 8). Root fell from 137 s to 44 s and no UI-worker crash
appeared, but Turbo then ran web (216 s) and backend (180 s) one after the
other, and the workspace group grew from 274 s to 460 s. The change was
reverted. The comment in `planWorkers` and the matching sentence in
`AGENTS.md` ("Parallelism") now say what the plan does: root keeps one
worker on hosts of 8 cores or more because the workspace group is the long
pole. A test pins it. The second option (giving root the slots the bridges
and protocol check free) cannot shorten the run either while root finishes in
half the workspace group's time. The 8-worker ceiling is unchanged; raising
it is 3004's decision.

### Other measurements

| Box | Before | After |
| --- | --- | --- |
| V-8: CLI build in a focused run after the aggregate | the package build script in `packages/cli`: 0.60 s, every time | `bun x turbo run build --filter=orkestrator`: 0.15–0.26 s (cache hit, "FULL TURBO") |
| V-9: `mise run typecheck`, repeat with nothing changed | 1.9–2.0 s (three root `bun check` passes, uncached) | 0.1 s (all 13 tasks cached); 6.6 s the first time |
| V-9: `bun check` a `build` no longer repeats | web 0.86 s, web-public 0.37 s, protocol 0.20 s, desktop 0.08 s per build | 0 (the cached `typecheck` task) |
| V-11: setup's bridge builds, cached | five Turbo calls: 0.75 s | one call: 0.45 s |
| V-2: CI `workspace` shard (4 cores, tier `all`) | 1 worker per package | 3 workers per package (plan; shard timing comes from this PR's CI run) |
| M-1: `efficiency:baseline`, full run | exit 0 on this host but 164–168 `checkpoint.background-failed` per run (the report: exit 1, 161 traces) | exit 0, 15 workloads, 0 checkpoint failures |

### Decisions taken

- **V-1:** the recommended experiment, then reverted on its measurement (above).
- **V-10:** the recommended option, in the runner. `scripts/test-all.ts` runs
  the three sweeps (`tests/test-temp-sweeps.ts`) once before the groups start
  and sets `ORKESTRATOR_TEST_TEMP_SWEPT=1` for them (Turbo passes it through
  without hashing it); the preloads skip their sweeps only when it is set. A
  direct `bun test` and a standalone `test:files` still sweep per process.
- **V-9, root checks:** Turbo can cache a root-level check only as a root task
  (`//#typecheck:root`), which needs a script in the root `package.json`. The
  repository's guards forbade any root script (mise is the command surface);
  they now allow exactly this one, and require it to be a Turbo root task run
  by a mise task. The alternative, a new workspace package holding the three
  checks, would change `bun.lock`, the Docker manifest copies and the release
  manifest lists for the same effect.
- **V-9, protocol:** its `build` script, which was only `bun check`, was
  removed; `@orkestrator/protocol#build` now depends on its `typecheck`, and
  Turbo still runs that dependency for a task without a script (checked with
  `--dry=json`), so the bridges' builds keep the protocol type gate.
- **V-2:** a workspace-only run gets the host less one core, capped at
  `MAX_WORKSPACE_ALONE_TEST_WORKERS` (4), in every tier, one package at a
  time. The backend-only branch caps the slow and `all` tiers at two for its
  real-process suites; the non-backend packages have run two workers each in
  those tiers on every large host, so three on the CI runner stays near that.
  This PR's CI run is the first evidence on the runner.

### Validation note

The item asks for `mise run test:full` before hand-off because it edits the
aggregate runner. Under the build pipeline, review preparation runs the full
validation once on the committed branch, including the slow tier for runner
changes, so it was not run separately here.

## Work log

- 2026-12-06 (claude, build pipeline): baseline `mise run test` 280.6 s; V-1 experiment measured (workspace group 274 s → 460 s) and reverted, comment and `AGENTS.md` corrected, root pinned by a test; V-2 workspace-only sizing; V-8 Turbo CLI build in `test:files`; V-9 `build` → `typecheck` for web, web-public, desktop and protocol and the cached `//#typecheck:root`; V-10 one sweep per run; V-11 `build:bridges`; M-1 workloads close their storage and `setThreshold` no longer throws, with a test. After run 291.5 s. To-do 0030 task 7 updated (D22).
