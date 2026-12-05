---
id: 3004
title: "Test concurrency: the pressure gate and the root group split"
phase: 3
plan: "V-1 (pressure gate), V-7"
status: not-started
depends_on: [1005]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline.** After 1005 has merged, record three `mise run test` runs on one named host: wall time, per-group durations, peak memory, and any worker crash.
- [ ] **V-7, measure.** Time the root group's DOM preload per file (a run with and without it on a sample of files that pass both ways). Record the cost per file. Drop the split with a dated reason if the saving is small.
- [ ] **V-7, split.** Classify root test files as DOM or node by what they import, not by a text heuristic: a file is node-only when it runs green without the DOM preload. Run the two sets as two root invocations, the node set with a node-only preload. Add a guard so a new file lands in the right set (a file that touches `document` without the DOM preload fails with a message naming the fix).
- [ ] **V-1, experiment.** On a host of 16 cores or more, run two complete aggregate runs from two worktrees at the same time with the host lock lifted for the experiment only. Record wall time for each, peak memory, load, every failure, and whether any failure is the UI-worker SIGTERM/SIGSEGV class that set the 8-worker cap. Repeat three times.
- [ ] **V-1, decision.** Take the figures to the maintainer (Decisions). Implement only what is chosen.
- [ ] **V-1, if chosen.** Enable the pressure gate and adaptive reservation so a second run is admitted when measured headroom allows, and otherwise queues as today.
- [ ] Record any test that failed only under the experiment in [`docs/tests/flaky-tests/`](../../docs/tests/flaky-tests/0000-index.md), following the flaky-test procedure: rerun the owning file alone first, and treat it as a possible product race before a slow test.

## Tests

- [ ] `tests/unit/test-all.test.ts` covers the two root invocations and their worker counts within the 8-worker ceiling.
- [ ] The guard for V-7: a node-set file that needs the DOM fails with the naming message.
- [ ] Admission tests: with the gate on, a second run is admitted under headroom and queued without it; with the gate off, behaviour is today's.
- [ ] `mise run test:full` passes with the split.

## Invariants to keep

- The 8-worker aggregate ceiling stays unless the maintainer changes it. To-do [0030](../../docs/todo/cross-cutting/0030-test-suite-and-ci-health.md) records "Keep the 8-worker aggregate ceiling" as a constraint.
- Production Orkestrator shares the host: the experiment signals only processes it spawned, uses temporary data directories, and never kills by name, pattern or port.
- The default suite stays deterministic; nothing moves from the slow tier into it, and no test is skipped or loosened to make a run pass.
- `--parallel` implies `--isolate`: a file that passes only because a sibling installed a global is a bug in that file, to be fixed, not worked around by the split.
- `mock.module()` rules: shared mocks stay registered once in `tests/setup.ts`; the node-only preload must not register a competing mock for a module the DOM set imports for real.
- A queued run that cannot start still ends INCOMPLETE with exit 75, never as a pass.

## Decisions

1. **Whether two complete runs may overlap on one host.** The maintainer decides, with the experiment's figures.
   - Admit a second run under a measured pressure gate (recommended if the experiment shows no crash class and less than proportional slowdown): doubles throughput on large hosts.
     - Cons: the failure mode that set the cap was intermittent, so three clean repeats are weak evidence; keep a switch to turn the gate off.
   - Keep one run per host: no new failure mode.
     - Cons: an 18-core host validates one change at a time.
   - Raise the 8-worker ceiling for a single run: uses the cores without overlap.
     - Cons: this is exactly what produced the crashes before.
2. **V-7, how files are classified.**
   - By running each file without the DOM preload once and recording the result in a checked-in list, with a guard for new files (recommended): exact.
   - By directory convention (`tests/node/`, `tests/dom/`): self-describing. Con: moves 340 files and every reference to them.

## Done when

- [ ] The experiment's figures are in Notes, and the decision is recorded with who made it and when.
- [ ] The root split is in, or dropped with the measurement that says why.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`,
`tests/unit/test-all.test.ts`, and, because this edits the aggregate runner
and the test preloads, `mise run test:full` through `test:logged`.

## Needs live evidence or user approval

- Decision 1 is the maintainer's.
- The experiment loads a shared host for tens of minutes; say when it will run, and do not run it while another agent's validation is queued on that host.

## To-dos to update

- [0030](../../docs/todo/cross-cutting/0030-test-suite-and-ci-health.md) task 7: the experiment's result and the decision.

## Notes

## Work log
