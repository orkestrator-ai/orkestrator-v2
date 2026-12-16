# Focused-switch review default suite needed isolated retries

- **ID:** 10254
- **Status:** resolved
- **Date observed:** 2026-12-11

The Address Findings rerun of
`mise run test:logged -- --name review-default-tests -- mise run test`
ran on branch `first-visit-waterfalls-b4bb2f600da6-r1` with local
focused-switch edits above reviewed commit `1100eb2f2` and base
`69d1013513d1fd6336385285997d3119fe7fec19`.
It exited 1 after 1435.1 s. The workspace group reported 47,268 passes,
one failure and 187 skips, with four Bun workers in the backend task.
The root Node group used one Bun worker and reported 2732 passes, two
failures and one skip. Both groups ran alongside other groups and worktrees.

| File | Test | Aggregate result |
| --- | --- | --- |
| `apps/backend/src/core/build-pipeline/service-recovery.test.ts:326` | BuildPipelineService prompt dispatch > SIGKILL before provider acceptance retries the durable request id once on a fresh owner | `held-dispatch fixture timed out` (8140.59 ms) |
| `tests/unit/tmux-mail-benchmark.test.ts:167` | SIGINT unwinds configured fixtures and awaits cleanup before exit | `ENOENT` opening the fixture's `events` file (3422.21 ms) |
| `tests/unit/tmux-mail-benchmark.test.ts:167` | SIGTERM unwinds configured fixtures and awaits cleanup before exit | `ENOENT` opening the fixture's `events` file (3437.35 ms) |

The runner's isolated retries passed. The backend invocation was
`bun test ./src/core/build-pipeline/service-recovery.test.ts --preload ../../tests/setup-node.ts --only-failures --parallel=1`
from `apps/backend` (57 passed in 4.03 s). The root invocation was
`bun test ./tests/unit/tmux-mail-benchmark.test.ts --parallel=1`
(20 passed in 3.37 s). The logged rerun artifacts and `summary.json`
are in `/tmp/orkestrator-test-run.Zz8YE3`. Preparation's unsealed run
also recorded both missing `events` files in `validation-08.tests.json`
under review validation `f7db6d11-c116-4395-aeb2-b5a392d70093`.

The failures occurred before the fixtures showed they were ready.
The isolated results establish intermittency. A common root cause
remains unconfirmed.

## Recurrences on 2026-12-12

### Codex bridge review

On base `ba5c2c8e33d0ecc2ef2c37db644f0805bd488469`, `mise run test` ran
the root Node group with one Bun worker alongside the workspace group.
`SIGTERM unwinds configured fixtures and awaits cleanup before exit` in
`tests/unit/tmux-mail-benchmark.test.ts:167` failed after 3958.63 ms with
`ENOENT` opening the fixture's `events` file. The group reported 2691 passes,
49 skips and one failure across 220 files.

With the same local server access as the aggregate run,
`mise run test:logged -- --name tmux-mail-isolated --show-output -- bun test ./tests/unit/tmux-mail-benchmark.test.ts --parallel=1 --only-failures`
passed all 20 tests in 2.43 s. The parent polls 300 times at 10 ms intervals
for the child to enter its first sleep. Under load the child may still be
starting when the parent attempts the unconditional read.

### Federation network-bytes review

The federation network-bytes Address Findings rerun of
`mise run test:logged -- --name review-default-tests -- mise run test`
ran above reviewed commit `6fc9f491c86df42ffb92fb9ffe825e2d2bde3904`
on merge base `ba5c2c8e33d0ecc2ef2c37db644f0805bd488469`.
The root Node group used one Bun worker alongside the other validation
groups and reported 2,738 passes, one failure and one skip across 220 files.

`tests/unit/tmux-mail-benchmark.test.ts:167`, “SIGTERM unwinds configured
fixtures and awaits cleanup before exit”, failed after 3,236 ms with
`ENOENT` opening the fixture's `events` file. The owning file passed on
its own with `mise run test:files -- tests/unit/tmux-mail-benchmark.test.ts`
(20 passed, one Bun worker, 8.94 s). The failure again occurred before
the fixture recorded its ready event. The recurrence check against
`origin/main` reported the case open.

### Default build model

On 2026-12-12, base `ae7e3209d0f8d6416ee2a143c05ee8136c2e865e`,
`mise run test:logged -- --name build-suite -- mise run test` failed in
the root Node group (one Bun worker, 2,744 passed, one failed, one skipped
across 221 files). The other eight groups passed.
`SIGTERM unwinds configured fixtures and awaits cleanup before exit` in
`tests/unit/tmux-mail-benchmark.test.ts:167` hit `ENOENT` reading the
fixture's `events` file after 3,320.89 ms, before signalling the child.
The runner's isolated `bun test ./tests/unit/tmux-mail-benchmark.test.ts --parallel=1`
passed all 20 tests in 4.18 s. The readiness loop again ended before the
file appeared. The recurrence check against this base found the case open.

### Efficiency 06 output-conversions review

On base `1df104514708ff872c0f7f3fa0d95d9c8e2b45ba`, review preparation
for reviewed commit `4c7afc30435ffd8abdee22c3263d983095d897de` ran
`mise run test:logged -- --name review-default-tests -- mise run test`,
which exited 1 after 996.3 s. Only the root Node group failed (one Bun
worker, 2,743 passed, one failed, one skipped across 220 files).
`SIGTERM unwinds configured fixtures and awaits cleanup before exit` in
`tests/unit/tmux-mail-benchmark.test.ts:167` hit `ENOENT` opening the
fixture's `events` file after 3,219.90 ms, before signalling the child.
The failure triage labelled it `undetermined`
(`reaches-changed-file-indirectly`, seven import hops to
`packages/protocol/src/native-agent-tool-output.ts`); no merge-base rerun
completed. The Address Findings stage then ran
`mise run test:logged -- --name tmux-mail-benchmark -- bun test ./tests/unit/tmux-mail-benchmark.test.ts`,
which passed in 4.0 s. `mise run flaky:recurrence -- 10254 --base 1df104514708ff872c0f7f3fa0d95d9c8e2b45ba`
reported the case open.

### Tmux probe-sharing review

Review preparation for reviewed commit
`5bec7976a51f69a759c6e102f5ac87b2b4486db2` on merge base
`1df104514708ff872c0f7f3fa0d95d9c8e2b45ba` ran
`mise run test:logged -- --name review-default-tests -- mise run test`,
which exited 1 after 935.7 s. The root Node group reported 2,742 passes,
two failures and one skip. `SIGINT unwinds configured fixtures and awaits
cleanup before exit` and `SIGTERM unwinds configured fixtures and awaits
cleanup before exit` in `tests/unit/tmux-mail-benchmark.test.ts:167` both
hit `ENOENT` opening the fixture's `events` file. The branch changed only
`apps/backend/src/core/tmux/launch-probes.test.ts` and an efficiency report,
neither of which the mail benchmark imports. The Address Findings stage
reran `mise run test:files -- ./tests/unit/tmux-mail-benchmark.test.ts`,
which passed all 20 tests in 3.96 s. The recurrence check against this base
found the case open.

## Recurrence on 2026-12-13

### Cross-machine build admission review

The cross-machine build Address Findings rerun of
`mise run test:logged -- --name review-default-tests -- mise run test`
ran above commit `736addd6a` on branch `cross-machine-build-bb168b40b385-r1`,
merge base `7b778826866dfece4c650a7f6c090b4ac4b19cc0`. It exited 1 after 986.9 s. Only the root Node group
failed (one Bun worker, 2,746 passed, two failed, one skipped across 220
files), alongside the other groups and another worktree's suite.
`SIGINT unwinds configured fixtures and awaits cleanup before exit`
(3,347.47 ms) and `SIGTERM unwinds configured fixtures and awaits cleanup
before exit` (3,142.46 ms) in `tests/unit/tmux-mail-benchmark.test.ts:167`
both hit `ENOENT` opening the fixture's `events` file, again before the
readiness loop saw the child's first event. The branch does not touch the
mail benchmark or anything it imports. The runner's isolated rerun passed
all 20 tests in 3.14 s (artifacts in `/tmp/orkestrator-test-run.2QP4mD`).
`mise run flaky:recurrence -- 10254 --base 7b778826866dfece4c650a7f6c090b4ac4b19cc0` reported the case open.

### Project sync integrity review fixes

On 2026-12-13 the Address Findings stage of the project sync integrity
pipeline merged `origin/main` (merge base
`473c88c49c973db04add12bf1806e1939c03238e`) and reran
`mise run test:logged -- --name review-default-tests -- mise run test`,
which exited 1 after 861.9 s of test groups on a busy host (the
contention-sensitive groups took over 800 s). Only the root Node group
failed: 2,748 passed, one failed, one skipped across 221 files.
`SIGINT unwinds configured fixtures and awaits cleanup before exit` in
`tests/unit/tmux-mail-benchmark.test.ts:167` hit `ENOENT` opening the
fixture's `events` file after 3,434.44 ms. The branch changes settings
saves, project notes and a release packaging test, none of which the mail
benchmark imports. The runner's isolated retry passed (3.3 s), and
`mise run test:files -- ./tests/unit/tmux-mail-benchmark.test.ts` then
passed all 20 tests. `mise run flaky:recurrence -- 10254 --base 473c88c49c973db04add12bf1806e1939c03238e`
reported the case open.

## 2026-12-13 Features verification

Base `161227e2a578dbb900b40ab70fd2f133e394e96f`. The recurrence check against
origin/main returned open. In `mise run test:logged -- --name features-suite -- mise run test`
(four backend workers), “BuildPipelineService prompt dispatch > SIGKILL before
provider acceptance retries the durable request id once on a fresh owner”
failed after 8272 ms with “held-dispatch fixture timed out” at
`apps/backend/src/core/build-pipeline/service-recovery.test.ts:326`.
The outer runner received SIGTERM before final counts. The owner passed on
its own in 23.4 s after rebasing onto `f7bfeb4b4`.

```sh
mise run test:logged -- --name recovery-owner -- bun --cwd=apps/backend test ./src/core/build-pipeline/service-recovery.test.ts --parallel=1 --only-failures
```

The root Node group (2746 pass, 1 skip, 2 fail) also saw missing events files
in both mail benchmark signal tests. Both still failed in isolation (18 pass,
2 fail), so this observation establishes only the dispatch recurrence.

The first workspace backend group eventually reported 20,995 passes, 150
skips and four failures. The second run,
`mise run test:logged -- --name features-suite-recheck -- mise run test`,
started on the same base. The single-worker root Node group again recorded
2746 passes, one skip and two failures. In `tests/unit/tmux-mail-benchmark.test.ts`,
“SIGINT unwinds configured fixtures and awaits cleanup before exit” (3329 ms)
and “SIGTERM unwinds configured fixtures and awaits cleanup before exit”
(3238 ms) hit ENOENT opening the fixture events file. This time the
runner's isolated `bun test ./tests/unit/tmux-mail-benchmark.test.ts --parallel=1`
passed all 20 tests in 3.31 s. This confirms the signal cases also recurred.

### Backend diff reviews address findings, and the mail benchmark fix

The Address Findings stage on branch `backend-diff-reviews-2340e43a6f2a-r1`
(merge base `7b778826866dfece4c650a7f6c090b4ac4b19cc0`) ran
`mise run test:logged -- --name review-default-tests -- mise run test`,
which exited 1 after 814.7 s of test groups. The root Node group reported
2,747 passes, one failure and one skip across 220 files.
`SIGTERM unwinds configured fixtures and awaits cleanup before exit` in
`tests/unit/tmux-mail-benchmark.test.ts:167` hit `ENOENT` opening the
fixture's `events` file after 3,226 ms. The runner's isolated rerun of the
file passed in 2.5 s. `mise run flaky:recurrence -- 10254 --base 7b778826866dfece4c650a7f6c090b4ac4b19cc0`
reported the case open.

**Root cause (mail benchmark signal cases).** The parent gave the spawned
child 300 polls of 10 ms, about three seconds, to boot Bun, import the
benchmark scripts and write `waiting` to `events`. It then read the file
unconditionally. On a loaded host the child takes longer than that, so the
read found no file. Every recorded failure stopped at 3.2 to 3.4 s, which
matches the poll budget, not the test's 15 s timeout.

**Reproduction.** Forty concurrent
`bun test <file> -t "unwinds configured"` runs of the previous test on a
16-core host failed in all 40 with the same `ENOENT`.

**Fix.** The child fixture now prints a ready line on stdout once it is
parked in the benchmark's wait. The parent awaits that line, or the child's
exit, with only the test's own timeout as the bound, before signalling it.
The same 40-way concurrent run of the fixed test passed 40 of 40 (2 pass,
0 fail each). The `apps/backend/src/core/build-pipeline/service-recovery.test.ts`
held-dispatch timeout in this case is not addressed by that fix, so the case
stays open.

## Resolution (2026-12-16)

- **Root cause:** The aggregate classified recovery as safe to start on a
  saturated host. The parent started the eight-second dispatch clock at spawn,
  charging a cold Bun import, storage initialization and service startup to
  dispatch. In the same case the mail tests had a separate child-start race
  already repaired in `7f8f4f949` (40/40 failures to 40/40 passes above).
- **Fix:** The runner reserves capacity for this owner in both default and
  full runs. The fixture emits a ready marker after initialization, immediately
  before advancing the pipeline. Only then does the parent arm the unchanged
  eight-second dispatch deadline. The held marker still requires a committed
  request before SIGKILL. Cold startup has its own 40 s guard inside the
  standard 60 s watchdog, leaving time to reap the child and verify recovery.
  The loaded passing case took 38.24 s, well beyond the old 15 s outer limit.
- **Reproduced:** yes on Linux at base `fc552f5` (recurrence verdict open).
  The first command below failed 1/1 before (9.65 s, held-dispatch timeout)
  and passed 1/1 after. Both new admission checks failed before the list
  change. With scheduling alone, running the owner directly still failed
  2/171 (two of three SIGKILL cases at 8.32 and 8.20 s). The same direct run
  passed 171/171 with the startup handshake. Local failure logs are under
  `/tmp/orkestrator-test-run.5Rz4Io`, `/tmp/orkestrator-test-run.rI5byg`
  and `/tmp/orkestrator-test-run.LUvTuc`.
- **Stress:** The complete recovery file passed three runs on one core with
  four burners, contention selection passed five runs (75/75), and mail
  passed three runs (60/60). The one-worker recovery baseline also passed
  alone before the change. All commands used `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`.

```sh
mise run test:logged -- --name held-after --show-output -- bun scripts/test-under-contention.ts --core 11 --burners 24 -- bun --cwd=apps/backend test ./src/core/build-pipeline/service-recovery.test.ts --preload ../../tests/setup-node.ts --parallel=1 -t "SIGKILL before"
mise run test:logged -- --name stress --show-output -- bun scripts/test-under-contention.ts --core 11 --burners 4 -- bun --cwd=apps/backend test ./src/core/build-pipeline/service-recovery.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures --rerun-each=3
mise run test:logged -- --name focus0 --show-output -- bun scripts/test-under-contention.ts --core 10 --burners 4 -- bun test ./tests/unit/test-contention-classes.test.ts --parallel=1 --rerun-each=5 --only-failures
mise run test:logged -- --name mail --show-output -- bun test ./tests/unit/tmux-mail-benchmark.test.ts --parallel=1 --rerun-each=3 --only-failures
```
