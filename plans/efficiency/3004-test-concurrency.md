---
id: 3004
title: "Test concurrency: the pressure gate and the root group split"
phase: 3
plan: "V-1 (pressure gate), V-7"
status: done
depends_on: [1005]
blocked_by: ""
owner: claude (build pipeline)
branch: 20261209-004842-2a22ebaa7048
pr: "https://github.com/orkestrator-ai/orkestrator-v2/pull/2728"
updated: 2026-12-09
---

# 3004 · Test concurrency: the pressure gate and the root group split

- **Report:** [V. Validation, CI and build](../../docs/reports/2026-12-05-efficiency.md#v-validation-ci-and-build) (V-1, V-7)
- **Depends on:** [1005](1005-validation-plan-and-tooling.md), which changes the worker plan this item measures against
- **Blocks:** nothing
- **Parallel with:** every item that does not edit `scripts/test-all.ts`, `scripts/test-admission.ts` or the test preloads
- **Size:** M
- **Area:** `scripts/test-all.ts`, `scripts/test-admission.ts`, `bunfig.toml`, `tests/`. Read [`docs/development/testing-guide.md`](../../docs/development/testing-guide.md) and [`docs/development/test-wait-review.md`](../../docs/development/test-wait-review.md) first.

## Goal

Two worktrees can validate on one large host without the second queueing for
the whole of the first, if a measurement shows that is safe; and the root
test group stops paying DOM setup for files that do not use the DOM.

Every pipeline runs the full validation, and one complete run holds a
host-wide lock, so this bounds how many changes a host can validate per hour.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| V-1 (second part) | Only one complete aggregate run holds a host at a time (`host:aggregate-test-suite`); a queued run past 30 minutes ends incomplete with exit 75. The pressure gate and adaptive reservation that would let runs overlap are waiting on an experiment that has not been run. | `scripts/test-admission.ts:19`, `:185-187`, `:381-390`; `scripts/test-all.ts:918`, `:1020-1047`; `docs/development/test-wait-review.md:134-148` | re-checked (the lock and the plan); the lane durations are from 2026-11-13 | High (throughput) |
| V-7 | The root group loads the DOM preload for every file, though by a text heuristic 213 of its 340 files show no renderer signal. Root is the one-worker lane. | `bunfig.toml:9-10`; `tests/register-dom.ts:20`; `tests/setup.ts:55`, `:67` | traced; the count is a heuristic | Low–Medium |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline.** After 1005 has merged, record three `mise run test` runs on one named host: wall time, per-group durations, peak memory, and any worker crash.
- [x] **V-7, measure.** Time the root group's DOM preload per file (a run with and without it on a sample of files that pass both ways). Record the cost per file. Drop the split with a dated reason if the saving is small.
- [x] **V-7, split.** Classify root test files as DOM or node by what they import, not by a text heuristic: a file is node-only when it runs green without the DOM preload. Run the two sets as two root invocations, the node set with a node-only preload. Add a guard so a new file lands in the right set (a file that touches `document` without the DOM preload fails with a message naming the fix).
- [x] **V-1, experiment.** On a host of 16 cores or more, run two complete aggregate runs from two worktrees at the same time with the host lock lifted for the experiment only. Record wall time for each, peak memory, load, every failure, and whether any failure is the UI-worker SIGTERM/SIGSEGV class that set the 8-worker cap. Repeat three times.
- [x] **V-1, decision.** Take the figures to the maintainer (Decisions). Implement only what is chosen. Taken by the user on 2026-12-09: a second complete run may overlap, in the form recommended in Notes (see Decisions taken).
- [x] **V-1, if chosen.** Enable the pressure gate and adaptive reservation so a second run is admitted when measured headroom allows, and otherwise queues as today. Done 2026-12-09 as decided: the pressure gate is a supported opt-in per host (`ORKESTRATOR_TEST_AGGREGATE_PRESSURE_GATE=1`), admitted only on hosts of 16 or more logical cores, with the CPU ceiling at 20 % and a two-cohort limit so a third run never joins; the mutex stays the default and the fallback. Adaptive reservation was not part of the decision and stays its own opt-in (`ORKESTRATOR_TEST_ADAPTIVE_RESERVATION=1`), unchanged.
- [x] Record any test that failed only under the experiment in [`docs/tests/flaky-tests/`](../../docs/tests/flaky-tests/0000-index.md), following the flaky-test procedure: rerun the owning file alone first, and treat it as a possible product race before a slow test.

## Tests

- [x] `tests/unit/test-all.test.ts` covers the root invocations and their shared worker allocation.
- [x] The guard for V-7: a node-set file that needs the DOM fails with the naming message.
- [x] Admission tests: with the gate on, a second run is admitted under headroom and queued without it; with the gate off, behaviour is today's. `tests/unit/test-admission-pressure-gate.test.ts` (moved out of `host-test-scheduler.test.ts`, with the existing gate cases) covers gate off, gate on under the ceiling, over the ceiling, fewer than 16 cores, a third run while two are active, and a queued run's expiry ending with exit 75.
- ~~`mise run test:full` passes with the split.~~ Struck 2026-12-06. The recorded default command stopped at the startup handoff source guard and the slow command exited nonzero, including WebKit launch failures. There is no passing full-suite result for this experiment.

## Invariants to keep

- The 8-worker aggregate ceiling stays unless the maintainer changes it. To-do [0030](../../docs/todo/cross-cutting/0030-test-suite-and-ci-health.md) records "Keep the 8-worker aggregate ceiling" as a constraint.
- Production Orkestrator shares the host: the experiment signals only processes it spawned, uses temporary data directories, and never kills by name, pattern or port.
- The default suite stays deterministic; nothing moves from the slow tier into it, and no test is skipped or loosened to make a run pass.
- `--parallel` implies `--isolate`: a file that passes only because a sibling installed a global is a bug in that file, to be fixed, not worked around by the split.
- `mock.module()` rules: shared mocks stay registered once in `tests/setup.ts`; the node-only preload must not register a competing mock for a module the DOM set imports for real.
- A queued run that cannot start still ends INCOMPLETE with exit 75, never as a pass.

## Decisions

1. **Whether two complete runs may overlap on one host.** The maintainer decides, with the experiment's figures. Taken by the user on 2026-12-09: the first option, in the form recorded under Notes, Decisions taken.
   - Admit a second run under a measured pressure gate (recommended if the experiment shows no crash class and less than proportional slowdown): doubles throughput on large hosts.
     - Cons: the failure mode that set the cap was intermittent, so three repeats without a crash are weak evidence; keep a switch to turn the gate off.
   - Keep one run per host: no new failure mode.
     - Cons: an 18-core host validates one change at a time.
   - Raise the 8-worker ceiling for a single run: uses the cores without overlap.
     - Cons: this is exactly what produced the crashes before.
2. **V-7, how files are classified.**
   - By running each file without the DOM preload once and recording the result in a checked-in list, with a guard for new files (recommended): exact.
   - By directory convention (`tests/node/`, `tests/dom/`): self-describing. Con: moves 340 files and every reference to them.

## Done when

- [x] The experiment's figures are in Notes, and the decision is recorded with who made it and when: Decision 1, the user, 2026-12-09 (Decisions taken).
- [x] The root split is in, or dropped with the measurement that says why.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`,
`tests/unit/test-all.test.ts`, and, because this edits the aggregate runner
and the test preloads, `mise run test:full` through `test:logged`.

## Needs live evidence or user approval

- Decision 1 was taken by the user on 2026-12-09.
- The experiment loads a shared host for tens of minutes; say when it will run, and do not run it while another agent's validation is queued on that host.
- No live overlapped run with the gate itself admitting the second run was made for this change; the admission tests drive the gate with injected hardware and pressure. The first hosts that opt in are the live evidence; case 10123 and the unidentified gateway SSE failure remain the follow-ups to watch before any default rollout.

## To-dos to update

- [0030](../../docs/todo/cross-cutting/0030-test-suite-and-ci-health.md) task 7: the experiment's result and the decision.

## Notes

All measurements on beelink2 (16 logical cores, 62 GiB, Linux, headless), at
`main` `5124c9a58` (1005 and 2007 merged) plus this branch's split commit
`04809f4ec`, on 2026-12-06 between 20:56 and 21:36 UTC. Run logs, the host
samplers' CSVs and the driver scripts are under `output/efficiency/3004/`,
which Git ignores.

### Re-check of the cited sites (2026-12-06)

- `scripts/test-admission.ts:19` (`AGGREGATE_SUITE_RESOURCE`), `:185-187`
  (the suite resource taken only for an exclusive run) and `:381-390` (the
  resources a group enqueues): unchanged.
- `scripts/test-all.ts:918` and `:1020-1047`: drifted with 1005. The 8-worker
  cap is `MAX_AGGREGATE_TEST_WORKERS` at `:927` of the base and `planWorkers`
  starts at `:1036`; `exclusiveSuite` is set at `:1564`, and is off when
  `ORKESTRATOR_TEST_ALLOW_CONCURRENT=1` (the switch the experiment used).
- `docs/development/test-wait-review.md:134-148`: unchanged.
- `bunfig.toml:9-10`, `tests/register-dom.ts:20`, `tests/setup.ts:55` and
  `:67`: unchanged before this item. The report's heuristic count (213 of 340
  root files without a renderer signal) is replaced by a measured one: 262 of
  337 root files run green without the DOM preload.

### How the runs were made

- Each repeat checked the host test scheduler's queue first (read-only) and
  started only when it held and queued no job; every check found it empty,
  so no repeat waited. This pipeline was the only work on the host.
- A run is `bun scripts/run-logged.ts --show-output -- bun scripts/test-all.ts`
  (what `mise run test` runs) with `ORKESTRATOR_TEST_SKIP_GUARDS=1`. The guard
  stage was skipped because `main` fails it (below); it takes about 6 s and
  starts before any group.
- Overlapped runs: a second Git worktree of the same commit (on `/home`, not
  the tmpfs `/tmp`, so its files do not count as memory), its build cache
  already warm through Turbo's shared cache. Both runs set
  `ORKESTRATOR_TEST_ALLOW_CONCURRENT=1`, which lifts only the aggregate lock:
  both still reserved slots from the one host scheduler (16 slots), so the
  second run's bridges and protocol groups queued 50–76 s for slots. The
  second run started 5 s after the first. The worktree was removed afterwards.
- Host figures come from a 2 s sampler of `/proc/meminfo`, `/proc/loadavg`
  and `/proc/pressure`; memory is "used" (total minus available) above the
  first sample. Core dumps were counted with `coredumpctl` over each window.

### Baseline: three runs alone

| Run | Wall | Workspace | Root DOM | Root node | Bridges | Protocol | Peak memory over idle | Peak / mean load | CPU pressure peak (some avg10) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 267.2 s | 266.9 s | 61.0 s | 52.4 s | 47.4 s | 0.3 s | 6.7 GiB | 8.6 / 6.0 | 13.7 % |
| 2 | 245.0 s | 244.8 s | 61.3 s | 52.2 s | 46.9 s | 0.3 s | 4.7 GiB | 9.8 / 8.4 | 4.8 % |
| 3 | 240.5 s | 240.3 s | 59.8 s | 51.8 s | 45.4 s | 0.2 s | 4.9 GiB | 11.1 / 9.5 | 1.9 % |

Failures: one in every run, `tests/unit/release/package-config.test.ts`
("keeps package entry points and package files aligned with the Electron
build output"), which fails alone on `main` at `5124c9a58` (it expects
`backend = await startLocal()` in `apps/desktop/electron/main.ts`, which
3005's #2655 changed). No worker crash, no SIGTERM or SIGSEGV, no core dump.

### V-1 experiment: two complete runs at once, three repeats

| Repeat | Run | Wall | Workspace | Root DOM | Root node | Bridges | Protocol | Queued for slots |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | A | 338.8 s | 338.6 s | 72.5 s | 75.1 s | 55.1 s | 0.3 s | — |
| 1 | B | 377.1 s | 376.0 s | 75.3 s | 73.8 s | 117.4 s | 68.0 s | bridges 50 s, protocol 68 s |
| 2 | A | 352.4 s | 352.2 s | 76.8 s | 78.8 s | 79.0 s | 0.3 s | — |
| 2 | B | 358.4 s | 358.2 s | 81.1 s | 77.5 s | 160.7 s | 72.3 s | bridges 74 s, protocol 72 s |
| 3 | A | 364.5 s | 360.8 s | 80.5 s | 76.2 s | 59.4 s | 0.2 s | — |
| 3 | B | 345.4 s | 345.1 s | 84.0 s | 75.4 s | 123.3 s | 75.8 s | bridges 54 s, protocol 76 s |

Group durations include time queued for slots. Pair wall time runs from A’s launch to the last completion, using the recorded five-second start offset for B.

| Repeat | Both finished | Peak memory over idle | Min available | Peak / mean load | CPU pressure peak / mean (some avg10) | Memory pressure | Core dumps |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 382.1 s | 8.9 GiB | 33.6 GiB | 25.6 / 19.8 | 32.9 % / 18.8 % | 0 | 0 |
| 2 | 363.4 s | 8.9 GiB | 33.2 GiB | 27.0 / 22.2 | 33.2 % / 23.5 % | 0 | 0 |
| 3 | 364.5 s | 9.0 GiB | 33.1 GiB | 24.9 / 22.1 | 33.9 % / 23.9 % | 0 | 0 |

Swap stayed at its idle 0.9 GiB throughout. CPU `full` pressure stayed 0.

Failures, all six overlapped runs: `package-config.test.ts` as in the
baseline (fails alone on `main`). Two more, each in one run only, both passed
when the aggregate reran the file alone, and neither is the UI-worker
SIGTERM/SIGSEGV class (no signal exit, no crash line, no core dump):

- repeat 1, run B: `packages/protocol/src/node/preview-websocket.test.ts`,
  new flake case [10123](../../docs/tests/flaky-tests/previews-annotations-and-gateway/10123-preview-websocket-overlapped-aggregate-runs.md);
- repeat 3, run A: `apps/backend/tests/gateway-sse-gzip-routes.test.ts`,
  a file-level observation recorded alongside resolved case
  [9931](../../docs/tests/flaky-tests/previews-annotations-and-gateway/9931-gzip-sse-reconnect-first-upstream-wait.md).
  The tested base contains the old fix. The failing assertion is unknown, so
  the case remains resolved.

Neither reproduced under single-core contention afterwards (10 and 5 reruns
each, all passing). The failing test names and messages were not retained:
they sat in the part of the group log kept only in the runner's failure
artifacts, which this work was not permitted to read.

### What the figures say

- **Throughput.** Two validations finished in 363–382 s (mean 370 s) side
  by side, against a mean of 251 s each alone, 502 s one after the other:
  26 % less time for two runs.
- **Latency.** Each overlapped run took 339–377 s (mean 356 s), 42 % longer
  than alone. The workspace group (the long pole) slowed from 240–267 s to
  339–376 s.
- **Resources.** Memory was never short (33 GiB available at the worst, no
  memory pressure, no swap growth). CPU was contended: load averaged about 22
  on 16 cores and the CPU `some` pressure averaged 19–24 %, peaking at 34 %.
- **Failures.** No crash class in nine runs. Two load-only test failures in
  six overlapped runs (none in three alone) left their original validations
  red. A passing isolated rerun classifies the failure. A new passing
  validation or an applicable merge decision is still needed.

### Recommendation for Decision 1 (for the maintainer)

Admit a second run under the measured pressure gate, opt-in per host first
(`ORKESTRATOR_TEST_AGGREGATE_PRESSURE_GATE=1`), on hosts of 16 cores or more,
with a CPU pressure ceiling near the 20–25 % the overlapped runs averaged so
a third run cannot join; keep the mutex as the default and the fallback.
The figures meet the plan's condition (no crash class, slowdown less than
proportional), but three repeats without a crash are weak evidence for an intermittent
crash. Case 10123 and the unidentified gateway SSE failure warrant
follow-up before a default rollout. Keeping one run per host remains safe; raising
the 8-worker ceiling for a single run was not measured here.

### V-7: measurement and the split

- **Classification.** `bun scripts/classify-root-test-files.ts` ran each of
  the 337 root test files alone without the DOM preload. 262 passed and form
  the node set (`scripts/root-node-test-files.ts`); the 75 others touch
  `window`, `document`, `localStorage`, `KeyboardEvent`, `FileReader` or a
  renderer mock from `tests/setup.ts`, and stay in the DOM set.
- **Cost per file.** With `--measure`, 257 node-set files that pass both ways
  ran once each with and once without the DOM preload (six at a time): 229.3 s
  against 203.0 s of process wall time, a median of 108 ms (mean 102 ms) per
  file.
- **Root group alone, same base, one run at a time** (`ORKESTRATOR_TEST_GROUPS=root`):
  before the split 102.1 s and 101.1 s; after it 90.0 s twice (DOM set
  47.7 s and 47.4 s, then the node set 42.1 s and 42.5 s), about 12 % less.
  In a full run root is not the long pole (the workspace group is), so the
  whole run's wall time does not change; the saving frees the one-worker lane
  and CI's third shard. The split was kept: the saving is measured and real,
  and node-set files now run on Bun's own `fetch`, timers and
  `AbortController`, as the code ships, instead of Happy DOM's.
- **Shape.** The root group's two invocations share the workers `planWorkers`
  gave root: on hosts of eight cores or more (one root worker) the node set
  starts when the DOM set finishes, in the same lane; with two or more root
  workers they run side by side and split them. A single admission ticket
  holds the sequential lane across both invocations. The split preserves
  root’s allocation (`tests/unit/test-all-root-split.test.ts` checks 1 to 64
  cores). On 16 cores the existing backend override makes planned group
  reservations total 10 slots: six workspace slots and four across root,
  bridges and protocol. The eight-worker planning constant predates this
  split and does not include that override.
  `mise run test:files` and the failing-file rerun run a node-set file the
  same way.
- **Guard.** A node-set file that touches `window`, `document`,
  `HTMLElement`, `Element`, `Node`, `localStorage`, `KeyboardEvent` or `FileReader` fails with `NodeOnlyDomAccessError`,
  naming the list and the classifier
  (`tests/unit/root-node-set-guard.integration.test.ts` runs a fixture both
  ways). A new file is in the DOM set until the classifier moves it.
- **Tests box.** The two invocations' worker counts are covered in
  `tests/unit/test-all-root-split.test.ts` rather than `test-all.test.ts`,
  which is in the slow tier and over the file-size guideline;
  `test-all.test.ts` was updated for the second root group.

### Slow tier with the split

`mise run test:slow` once on beelink2 (guard stage skipped, as above), after
the measurements: root node set 150.8 s, passed; root DOM set 3.7 s, one
failure; bridges 57.5 s, passed; workspace 390.3 s, failed. Two of the
failures came from the split and are fixed in this branch:
`tests/unit/test-diagnostic-bounds.test.ts` checked that the root
`bunfig.toml` names `register-dom.ts` (it now checks that the root preload
is `tests/root-preload.ts` and that it loads both stacks), and
`apps/backend/src/core/review/validation-worker.policy.test.ts` counted its
fixture's one file twice, because its fake group runner ran it for the new
node-set group too. Both now pass alone. The others fail the same way on a
clean `main` worktree at `5124c9a58`, run alone:
`apps/backend/tests/commands-registry-pr.test.ts` (18 failures alone, two in
the aggregate) and `apps/backend/src/core/tmux/poll-lifecycle.test.ts` (one);
and the three `content-server.engines-webkit-*.test.ts` files cannot launch
WebKit on this host (Playwright reports missing system libraries, `libicu74`
and `libxml2`; installing them needs root, which this work may not use). With
the default tier's `package-config.test.ts` failure, `mise run test:full`
did not have a passing result in this measurement round. The checklist records that gap.

### Found on `main`, not fixed here

`main` at `5124c9a58` fails two checks, both from 3005's #2655, which is still
in progress: `tests/unit/release/package-config.test.ts` (above) and the
`released-port-rebind` source guard on
`e2e/agent-testing/startup-handoff-electron.spec.ts:81`; the same spec also
fails the root typecheck (`window.orkestrator` at line 198). They are left to
3005: the fixes need an Electron run this headless host cannot make.

### Decisions taken

- **V-7 classification:** the recommended option (user, 2026-12-06): run each
  file without the DOM preload once, record the node set in a checked-in list,
  guard new files.
- **Where the experiment ran:** beelink2, only while no other validation held
  or queued for the host's test lock (user, 2026-12-06).
- **Decision 1:** on 2026-12-06 the user left it to the maintainer, and the
  pressure gate stayed off. **Taken by the user on 2026-12-09: yes**, a
  second complete run may overlap, in the recommended form:
  - opt-in per host first (`ORKESTRATOR_TEST_AGGREGATE_PRESSURE_GATE=1`),
    admitted only on hosts with 16 or more logical cores
    (`AGGREGATE_PRESSURE_GATE_MIN_CORES`); below that the variable is
    ignored with a `NOTE` line;
  - a CPU pressure ceiling (`some avg10`) of 20 % by default, the bottom of
    the 19–24 % the overlapped runs averaged, held for the 15 s settle
    window, with the existing memory checks;
  - at most two complete runs: the scheduler grants the second cohort's first
    group only if there is room at the time of the pressure check. Cohorts
    keep their places between groups, and waiting runs keep their original
    queue tickets until granted;
  - the mutex stays the default and the fallback; the 8-worker aggregate
    ceiling is unchanged; a run that cannot start still ends INCOMPLETE with
    exit 75.

  Case 10123 and the unidentified gateway SSE failure stay recorded
  follow-ups. Opting in is documented in the testing guide's
  [Overlapping complete runs](../../docs/development/testing-guide.md#overlapping-complete-runs-the-cpu-pressure-gate).

## Work log

- 2026-12-06: built the V-7 split, ran the baseline and the V-1 experiment on beelink2, recorded case 10123 and a file-level observation in case 9931; Decision 1 awaits the maintainer.
- 2026-12-08: the complete-run lock now covers only contention-sensitive groups (the slow tier and the default-tier files listed in `CONTENTION_SENSITIVE_TESTS`, including `preview-websocket.test.ts` and `gateway-sse-gzip-routes.test.ts` from this experiment). Contention-tolerant groups of two runs overlap without it, up to twice the slot budget; see [Contention classes](../../docs/development/testing-guide.md#contention-classes). The pressure gate is unchanged and still governs only the sensitive groups.
- 2026-12-09: Decision 1 taken by the user (a second run may overlap). Built the recommended form: the gate's 16-core floor, the at-most-two check before a run moves to the overflow lock, the opt-in documentation, and the admission tests in `tests/unit/test-admission-pressure-gate.test.ts`. Status set to done.
- 2026-12-09: Review fixes moved the overlap decision into the scheduler transaction, retained each waiting group's queue ticket, and kept admitted cohorts registered between sensitive groups.
