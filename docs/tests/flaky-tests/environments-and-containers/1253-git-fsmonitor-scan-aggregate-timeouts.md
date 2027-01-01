# Git fsmonitor scans exceed the aggregate test deadline

- **ID:** 1253
- **Status:** resolved
- **Date observed:** 2026-10-28
- **File:** `apps/backend/src/core/git/fsmonitor.test.ts`
- **Original command:** `mise run test` during review preparation at `05737aff0133f4d7a377ec30d1cfb37f514b71de`.
- **Worker configuration:** default concurrent workspace/root/bridges/protocol groups, with 6/1/2/1 reserved worker slots respectively.

Four `git fsmonitor` cases exceeded the 5,000 ms test deadline:

| Test | Reported duration |
| --- | --- |
| `a linked project-home scan preserves the user's setting and daemon` | 5,011.98 ms |
| `a scan retries migration after a transient rev-parse failure` | 5,006.85 ms |
| `a scan retries migration after a transient --get failure` | 5,007.89 ms |
| `a scan retries migration after a transient --unset failure` | 5,010.35 ms |

The backend reported 10,117 pass, 87 skip, 4 fail and 4 between-test errors
across 664 files (100.98 s). The errors included Git status/diff commands
terminated with SIGTERM after the test deadline. The other three aggregate
groups passed; the aggregate exited 1 after 155.6 s.

Preparation evidence is in `validation-05.stdout.txt` under
`.orkestrator/review-artifacts/review-validation-8de2a0fc-89bc-48db-8014-285a48ced97e/`.

The complete unchanged owner passed alone (exit 0, 8.3 s) with:

```sh
mise run test:logged -- --name git-fsmonitor-isolated -- bun test --cwd apps/backend ./src/core/git/fsmonitor.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures
```

The aggregate-only recurrence is consistent with timing contention around real
Git processes, but the cause has not been established. No fsmonitor code,
assertions, timeouts or skips changed.

The exact original command then passed through the logging wrapper:

```sh
mise run test:logged -- --name default-tests-rerun -- mise run test
```

The wrapper exited 0 after 147.3 s. Keep the case open: a passing rerun does
not establish that the aggregate timing issue is fixed.

## Coordinator upstream-send review recurrence — 2026-10-28

Review preparation at `3f6fc3016ae881312ba3afde8145832603d59719` repeated
five-second timeouts in the linked project-home scan and the transient
`rev-parse` and `--get` migration scans. The aggregate exited 1 after 373.0 s;
its root, bridge and protocol-lockfile groups passed. Preparation evidence is
`.orkestrator/review-artifacts/review-validation-41f403c0-5bc8-4df1-8983-e2fdbef55ac5/validation-04.stdout.txt`.

The complete unchanged fsmonitor owner passed alone in 10.1 s (exit 0):

```sh
mise run test:logged -- --name git-fsmonitor-isolated -- bun test --cwd apps/backend ./src/core/git/fsmonitor.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures
```

It also passed alongside the native-agent admission and image-download owners
with one Bun worker (99 tests, 14.5 s). No fsmonitor implementation, assertion,
clock or skip changed in this repair.

The exact aggregate rerun (`mise run test` through `test:logged`) passed the
fsmonitor cases and retained only the unrelated activity-batch timeout tracked
in [0247](../native-agents-and-transcripts/0247-activity-batch-sweep-no-requests.md).


## Queued-prompt keyboard review recurrence — 2026-10-28

Preparation at `91513d96d` repeated all four named five-second timeouts:
linked project-home scan (5,033.16 ms), transient `rev-parse` (5,013.48 ms),
`--get` (5,029.51 ms) and `--unset` (5,010.94 ms). `mise run test` used default
workspace/root/bridge/protocol reservations of 6/1/2/1 (backend four workers)
alongside the nine-worker browser suite. Backend reported 10,153 passed,
87 skipped and six failed, including the two source-store cases in 0932;
the aggregate failed its workspace group after 332.2 s. Evidence:
`.orkestrator/review-artifacts/review-validation-23a7a6f9-6912-45a3-b66d-327817cf8f1d/validation-04.stdout.txt`.

The complete unchanged fsmonitor and source-store owners passed sequentially
with one Bun worker (exit 0, 9.8 s):

```sh
mise run test:logged -- --name recorded-backend-owners -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/git/fsmonitor.test.ts ./src/core/mcp-management/source-store.test.ts --parallel=1 --only-failures
```

No fsmonitor implementation, assertion, timeout or skip changed. The passing
logged runner discarded detailed output; contention remains an unproven cause.

The exact original aggregate command then passed (exit 0, 274.7 s):

```sh
mise run test:logged -- --name review-repair-tests -- mise run test
```

The successful rerun does not establish a flake fix; this case remains open.

## Merge-readiness review preparation — 2026-10-28

Preparation for `mergeable-pr-environment-shimmer-09258728cf65` repeated the
transient `--get` and `--unset` migration scan timeouts (5,010.70 ms and
5,020.74 ms). Evidence is `validation-04.stdout.txt` in
`.orkestrator/review-artifacts/review-validation-2b5424e9-f105-4cc7-afcd-918fa109916c/`.
The complete unchanged owner passed alone (exit 0, 12.6 s):

```sh
mise run test:logged -- --name git-fsmonitor-owner -- bun test --cwd apps/backend ./src/core/git/fsmonitor.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures
```

No fsmonitor implementation, tests, assertions or deadlines changed.

## Uniform app shortcuts review recurrence — 2026-10-28

Preparation at `c73f44755` repeated the four five-second scan deadlines
(linked project-home 5,012.92 ms; transient rev-parse 5,038.27 ms; --get
5,008.28 ms; --unset 5,024.25 ms), during `mise run test` with the default
workspace/root/bridges/protocol worker reservations of 6/1/2/1 alongside
component-browser validation. The complete unchanged owner passed alone:

```sh
mise run test:logged -- --name fsmonitor-owner -- bun test --cwd apps/backend ./src/core/git/fsmonitor.test.ts --parallel=1 --only-failures
```

Exit 0, 8.9 seconds. Preparation evidence:
`.orkestrator/review-artifacts/review-validation-b78694d3-cfea-4eae-8896-38cb77ce8e81/validation-04.stdout.txt`.
No implementation, assertion, timeout or skip changed; this remains an open
aggregate timing case.


After fixing an unsupported build option in the newly added minification
regression, the exact original repository command was rerun:
`mise run test:logged -- --name review-repair-tests -- mise run test`.
All four groups passed (exit 0, 204.1 seconds). The fsmonitor assertions and
timeouts remain unchanged.

## Remote project-search review recurrence — 2026-10-28

Preparation at `8ac47666e` repeated the linked project-home scan (5,028.33 ms),
transient `--get` (5,039.73 ms), and transient `--unset` (5,012.08 ms) deadlines.
The default `mise run test` ran alongside component browser validation and
failed its workspace group after 394.1 seconds; root, bridge, and protocol
checks passed. Backend reported 10,163 passed, 87 skipped, three failed and
three between-test errors. Evidence is `validation-04.stdout.txt` under
`.orkestrator/review-artifacts/review-validation-567e75fe-4f47-4151-9031-8f6c94a373ce/`.

The complete unchanged owner passed alone (exit 0, 7.1 seconds):

```sh
mise run test:logged -- --name fsmonitor-owner -- bun test --cwd apps/backend ./src/core/git/fsmonitor.test.ts --parallel=1 --only-failures
```

No fsmonitor implementation, assertion, deadline, or skip changed. Contention
remains a hypothesis; this is an open recurrence, not an established fix.

The exact recorded aggregate command then passed all four groups (exit 0,
369.4 seconds):

```sh
mise run test:logged -- --name review-repair-tests -- mise run test
```

The passing aggregate does not establish a timing fix; this case remains open.


## Live logging round 2 repair — 2026-11-02

`mise run test:logged -- --name fix-default -- mise run test` failed
`git fsmonitor > a scan retries migration after a transient --unset failure`
after 5,012.89 ms, with a SIGTERM `git diff --name-status` rejection between
tests. Workspace used five worker slots (backend two), root one, bridges two,
and protocol one. Backend totals were 13,069 pass, two fail, with the other
failure in standalone-ready timing. The complete unchanged fsmonitor owner
passed alone (23 tests, exit 0, 8.3 s):

`mise run test:logged -- --name branch-fsmonitor-owner -- bun test --cwd apps/backend ./src/core/git/fsmonitor.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures`

Detached `origin/main` at `88c3c6bac`, using independently installed dependencies,
also passed the complete owner (7.8 s). An attempted `--rerun-each=10` run
reported nine failures in the preload-inheritance assertion after its first
iteration (221 pass, nine fail); these are different failures and do not
reproduce the aggregate scan timeout. Main has not reproduced that timeout,
so this sighting is not an environmental excuse. No fsmonitor implementation,
assertion, timeout or skip changed.

Evidence: `output/agent-testing/review-fix-53284689/default-workspace.log.gz`.


The final exact aggregate rerun (`fix-default-final`, 562.0 s) passed this
owner unchanged. Its only failure was the independently reproduced design
profile ledger race in case 1314. This passing rerun does not establish a
timing fix for the earlier observation.


## Backend logger review repair — 2026-11-02

The unintended four-worker broad backend invocation recorded in
[1250](../aggregate-validation-runs/1250-structured-tickets-validation.md#backend-logger-review-repair--2026-11-02)
reported `git fsmonitor > a scan retries migration after a transient rev-parse
failure` at 5,019.36 ms, with an in-flight Git diff rejected after SIGTERM.
That run was stopped after 146.3 s (exit 130), so complete-suite counts are
unavailable. Evidence: host temporary artifact directory
`orkestrator-test-run.Lba259`, `review-fix-backend.log.gz`.

The unchanged complete owner was rerun alone:

```sh
mise run test:logged -- --name fsmonitor-isolated -- bun test --cwd apps/backend ./src/core/git/fsmonitor.test.ts --parallel=1 --only-failures
```

It still failed: 22 pass, one fail, one between-test error, 12.5 s. This time
`a scan retries migration after a transient --unset failure` hit 5,017.10 ms;
Git diff `--numstat` was interrupted with SIGTERM. Evidence: host temporary
artifact directory `orkestrator-test-run.N8qXT0`, `fsmonitor-isolated.log.gz`.
This observation has no isolated passing result and is an outstanding
validation limitation, not a newly established flake or an environmental
excuse. No fsmonitor implementation, assertion, timeout or skip changed.


## Backend logger main merge — 2026-11-02

`mise run test:logged -- --name merge-default-tests-recheck -- mise run test`
while merging `d7054dace` into `8f174e4db` repeated
`git fsmonitor > a scan retries migration after a transient rev-parse failure`
(5005.18 ms, 5000 ms budget). Default scheduler reservations for
workspace/root/bridges/protocol were 5/1/2/1. The aggregate exited 1 in
282.9 s; the workspace also retained four shifted-link failures and one
desktop keepalive failure.

The complete unchanged owner passed alone, exit 0 in 3.5 s:
`mise run test:logged -- --name merge-rerun-git-fsmonitor -- bun test --cwd apps/backend ./src/core/git/fsmonitor.test.ts --parallel=1 --only-failures`.
No Git implementation, assertion, timeout, or skip changed. Evidence:
`/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.LvO7CJ/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.

## R4 diagnostics final validation — 2026-11-03

`mise run test:logged -- --name r4-final-default-suite -- mise run test` timed
out `git fsmonitor > a scan retries migration after a transient --unset failure`
at 5029.46 ms. Backend totals: 13,378 passed, 99 skipped, two failed and one
error; the other failure was preview-upstream-pool. The root, bridges and
protocol groups passed. The owner and implementation have no diff in
`origin/main...HEAD`.

The complete unchanged branch owner passed alone (exit 0, 3.6 s):
`mise run test:logged -- --name r4-git-fsmonitor-owner -- bun test --cwd apps/backend ./src/core/git/fsmonitor.test.ts --parallel=1 --only-failures`.

A detached main worktree at `62e99ff599cfcfa2bfdd23f907b8f05039925d63`, with
independently installed frozen dependencies, reproduced the exact --unset scan
timeout at 5006.19 ms:
`mise run test:logged -- --name r4-main-git-fsmonitor-preloaded -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/git/fsmonitor.test.ts --parallel=1 --rerun-each=10 --only-failures`.
It reported 218 passed, 12 failed and three errors across 230 cases. Ten failures
were the fixture's fsmonitor-off prerequisite; the remaining failures included
--get and --unset scan timeouts. An earlier 20-repeat main run reported 438
passed, 22 failed and three errors, including --get timeouts. These are observed
baseline failures, not a root-cause diagnosis or a production fix.

Evidence:
- Branch: `/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.OdacnP/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.
- Main (10 repeats): `/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.7G8PDc/r4-main-git-fsmonitor-preloaded.log.gz`.
- Main (20 repeats): `/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.P19uWS/r4-main-git-fsmonitor-owner.log.gz`.

No assertion, timeout, skip, or unrelated implementation changed.

## E19 terminal WebSocket review preparation — 2026-11-04

Review preparation at `b211f60f6` ran `mise run test` with
workspace/root/bridges/protocol reservations of 6/1/2/1 and timed out a case
not named above: `git fsmonitor > project-home status auto-starts and preserves
the configured daemon` at 5,010.51 ms against its 5,000 ms budget. Bun printed
`killed 1 dangling process` directly before the failure. Backend totals were
15,016 pass, 113 skip, two fail and one error across 1,012 files (247.63 s). The
other failure was the coordinator-mail fallback, triaged unrelated. The root,
bridges and protocol groups passed.

The one error was `# Unhandled error between tests`, a `CommandFailedError` for
`git status --porcelain=v2 --branch --untracked-files=normal` with signal
`SIGTERM` and `timedOut: false`, thrown through
`retryGitWithoutFsmonitorOnTimeout` from `readStatus` in
`project-git-service.ts`, the path this test exercises. It fits the between-test
errors recorded above: a Git child outlives the test deadline, is signalled and
rejects late. The log does not name the process Bun killed, so that link is
inferred from the matching call path and signal.

The complete unchanged owner passed alone at `71bd88528` (exit 0, 18.0 s):
`mise run test:logged -- --name fsmonitor-owner -- bun test --cwd apps/backend ./src/core/git/fsmonitor.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures`.

The branch does not change the owner or `git-fsmonitor.ts`. The cause of the
slow scan is still not established, so this stays open. Evidence:
`.orkestrator/review-artifacts/review-validation-d2e06c1d-324f-4187-a3a6-4afd8fae5ffd/validation-04.stdout.txt`
and `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.sNlZvR/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.

No assertion, timeout, skip, or unrelated implementation changed.

### Resolution — 2026-11-06

- **Root cause:** the generic five-second budget was too small for real Git
  and fsmonitor daemon work on a loaded macOS host. The affected cases build
  a repository with a linked worktree and scan it with real Git, and the
  project-home cases also start or stop a real `git fsmonitor--daemon`. On
  macOS the owner took 8.3–18.0 s alone across the recurrences (about 0.3–0.6
  s a case). The original fsmonitor change measured about 1.1 s added to
  each fsmonitor-enabled Git call there. Each command already carries its own
  10–30 s deadline, but Bun's generic five-second test deadline cut the case
  off first ("killed 1 dangling process"). The killed `git status` then
  rejected through `retryGitWithoutFsmonitorOnTimeout` after the test ended,
  which is the recorded "Unhandled error between tests" with SIGTERM and
  `timedOut: false`. On Linux, where no daemon starts, the slowest case takes
  0.15 s.
- **Fix:** `apps/backend/src/core/git/fsmonitor.test.ts` sets a 30 s file
  budget with `setDefaultTimeout`, matching its own per-command Git
  deadlines. No assertion changed.
- **Reproduction:** the unchanged file with `--timeout 60` reproduced both
  recorded signatures: nine "this test timed out" with "killed 1 dangling
  process", and seven "# Unhandled error between tests". The five-second
  deadline itself was not reached on Linux.
- **Verification:** six runs of `mise run test:logged -- --name
  env-fsmonitor-runN -- bun --cwd=apps/backend test
  ./src/core/git/fsmonitor.test.ts ./src/core/commands/files-local-scan.test.ts
  --parallel=2`: all PASS. `--rerun-each` cannot stress this owner: on the
  second and later iterations `fixture repositories inherit fsmonitor off from
  the test preload` fails, and it fails identically on the unchanged file
  (`--rerun-each=2`: 49 pass, 1 fail). It is a rerun artifact of preload
  state, not this flake.

## Launch-override marker review repair recurrence — 2026-11-11

Reopened: `mise run flaky:recurrence 1253 --base 498b68766f5c9f357a3a86782406d1e9e0977559`
reported the base contains the 2026-11-06 fix (`cddc3e004`), so this is a real
recurrence.

- **Branch / base:** `launch-override-marker-043a84998c41-r1` at `3fadd7c66`,
  merge base `498b68766f5c9f357a3a86782406d1e9e0977559`. The branch does not
  change the owner, `git-fsmonitor.ts` or `ProjectGitService`.
- **Command:** `ORKESTRATOR_TEST_SKIP_GUARDS=1 mise run test:logged -- --name
  review-default-tests-rerun -- mise run test` (default concurrent groups; the
  guard stage was skipped because it fails on an unrelated finding already on
  the base, and was run separately).
- **Failure:** `git fsmonitor > project-home status auto-starts and preserves
  the configured daemon` failed at 11,422.97 ms, not at a deadline: after
  `ProjectGitService.status` returned, `git fsmonitor--daemon status` rejected
  where the test expected it to resolve containing "is watching"
  (`git-fsmonitor.test.ts:281`). So the daemon was not (yet) watching when
  status returned on a loaded host. That is a different signature from the
  earlier deadline timeouts and the 30 s file budget does not cover it.
- **Suite counts:** backend 18,325 pass, 200 skip, 1 fail across 1,276 files
  (339.66 s); every other group passed.
- **Isolated rerun:** the runner's own one-file rerun of
  `apps/backend/src/core/git/fsmonitor.test.ts` passed (25 pass, 0 fail, 4.6 s).
- **Hypothesis (unconfirmed):** the daemon auto-start is asynchronous, and under
  load `git fsmonitor--daemon status` can run before the daemon reports
  watching. Not investigated further in this change.

## Flaky-test fixes review preparation recurrence — 2026-11-11

`mise run flaky:recurrence 1253 --base acc3d6834cafd02e76729958b25078c7337253b0`
reported `open`: record it as a recurrence.

- **Branch / base:** `fix-flaky-tests-400972eda2c6-r1` at `e758b359b`, merge
  base `acc3d6834cafd02e76729958b25078c7337253b0`. The branch changes web
  transcript code, e2e specs, CLI and backend tests, and one backend test
  helper (`agent-mail-world-test-support.ts`, imported only by tests). It does
  not change the owner, `git-fsmonitor.ts`, `ProjectGitService` or any module
  the owner imports.
- **Command:** `mise run test:logged -- --name review-default-tests -- mise run
  test` (review preparation; default concurrent groups).
- **Failure:** the same signature as the launch-override recurrence above:
  `git fsmonitor > project-home status auto-starts and preserves the
  configured daemon` failed at 11,313.37 ms because `git fsmonitor--daemon
  status` rejected at `git-fsmonitor.test.ts:281` after `status` returned.
- **Suite counts:** backend 18,016 pass, 200 skip, 1 fail across 1,272 files
  (173.57 s).
- **Isolated rerun:** the runner's one-file rerun of
  `apps/backend/src/core/git/fsmonitor.test.ts` passed alone (3.5 s).

## Codex read-only container fallback review recurrence — 2026-11-12

`mise run flaky:recurrence 1253 --base dc8803a8c` reported `open`: record it
as a recurrence.

- **Branch / base:** `sandbox-read-failure-fc374b934b86-r1` at `118897004`,
  merge base `dc8803a8c08c5cd3e539828dfedb2bdf0fd0ca68`. The branch changes
  the Codex bridge and adds one event name to
  `packages/protocol/src/log-vocabulary/bridge.ts`, which the failure triage
  found four imports away from the owner (`reaches-changed-file-indirectly`).
  It does not change the owner, `git-fsmonitor.ts` or `ProjectGitService`.
- **Command:** `mise run test:logged -- --name review-default-tests -- mise run
  test` (review preparation; default concurrent groups).
- **Failure:** the same signature as the two 2026-11-11 recurrences:
  `git fsmonitor > project-home status auto-starts and preserves the
  configured daemon` failed at 11,345.49 ms because `git fsmonitor--daemon
  status` rejected at `git-fsmonitor.test.ts:281` after `status` returned.
- **Suite counts:** backend 18,082 pass, 200 skip, 1 fail across 1,277 files
  (186.72 s); every other group passed.
- **Isolated reruns:** the runner's own one-file rerun, which waited 15 s for
  another worktree's exclusive resource, failed the same assertion alone
  (24 pass, 1 fail, 11,261.61 ms). In the address-findings step, at load
  average about 3, `bun --cwd=apps/backend test src/core/git/fsmonitor.test.ts
  --parallel=1` passed alone three times (5.0 s, 7.2 s, 5.6 s), and a
  `--rerun-each 3` run passed this case all three times (its two failures
  were `fixture repositories inherit fsmonitor off from the test preload` on
  repeats, which `--rerun-each` itself causes).
- **Note:** the failing alone-rerun ran while the host was busy, which fits the
  unconfirmed hypothesis above (the daemon is not yet watching when `status`
  returns under load) rather than a regression in this branch.

## Codex read-only container fallback, round 2 recurrence — 2026-11-12

`mise run flaky:recurrence 1253 --base dc8803a8c` reported `open`: record it
as a recurrence.

- **Branch / base:** `sandbox-read-failure-fc374b934b86-r1` at `ecb55fb46`,
  merge base `dc8803a8c08c5cd3e539828dfedb2bdf0fd0ca68`. Same branch as the
  entry above; between the two runs it changed only the Codex bridge's
  container detection, not the owner, `git-fsmonitor.ts` or
  `ProjectGitService`. Triage again: `undetermined`,
  `reaches-changed-file-indirectly` through
  `packages/protocol/src/log-vocabulary/bridge.ts` (four imports).
- **Command:** `mise run test:logged -- --name review-default-tests -- mise run
  test` (review preparation; default concurrent groups).
- **Failure:** same signature: `git fsmonitor > project-home status
  auto-starts and preserves the configured daemon` failed at 11,322.28 ms,
  `fsmonitor--daemon status` rejecting at `git-fsmonitor.test.ts:281`.
- **Suite counts:** backend 18,082 pass, 200 skip, 1 fail across 1,277 files
  (192.03 s); every other group passed.
- **Isolated reruns:** the runner's own one-file rerun failed alone again
  (14.4 s). In the address-findings step (load average about 7),
  `bun test ./src/core/git/fsmonitor.test.ts` from `apps/backend` passed alone
  twice (25 pass, 7.2 s; and 4.7 s through `test:logged`), and the exact
  recorded command then passed (212.3 s).
- **Note:** a second alone failure straight after a loaded aggregate, then
  passes once the host settled, again fits the load hypothesis above.

## Skill-staging review preparation recurrence — 2026-11-12

`mise run flaky:recurrence 1253 --base b257a8c32fe79a9ebb41f13dc0fbc01c425ed3fa`
reported `open`: record it as a recurrence.

- **Branch / base:** `skill-injection-status-22f14b7e79fa-r1` at `c4ef848a0`,
  merge base `b257a8c32fe79a9ebb41f13dc0fbc01c425ed3fa`. The branch changes
  container input staging (`portable-inputs.ts`), its tests and
  `container-lifecycle.md`. The failure triage reached `portable-inputs.ts`
  only indirectly (three import hops, verdict `undetermined`); the owner,
  `git-fsmonitor.ts` and `ProjectGitService` are unchanged, and the failing
  case does not stage inputs.
- **Command:** `mise run test:logged -- --name review-default-tests -- mise run
  test` (review preparation; default concurrent groups).
- **Failure:** the same signature as the two 2026-11-11 recurrences: `git
  fsmonitor > project-home status auto-starts and preserves the configured
  daemon` failed at 11,345.24 ms because `git fsmonitor--daemon status`
  rejected at `git-fsmonitor.test.ts:281` after `status` returned.
- **Suite counts:** backend 18,089 pass, 200 skip, 1 fail across 1,278 files
  (175.12 s); web 14,732 tests across 1,015 files passed.
- **Isolated reruns:** unlike the earlier recurrences, the runner's own
  one-file rerun also failed (13.8 s), so the failure was not confined to the
  aggregate. On the same host after the preparation load had gone, the
  address-findings stage reran the unchanged owner alone on the fix commit
  `045dfa433` (`bun --cwd=apps/backend test ./src/core/git/fsmonitor.test.ts
  --parallel=1`) and it passed (6.5 s).
- **Hypothesis (unconfirmed):** as above, the asynchronous daemon start can
  lose the race with the follow-up `status` call when the host is loaded; a
  one-file rerun straight after a loaded aggregate is not free of that load.

## Recurring-work 0048 review preparation recurrence — 2026-11-13

`mise run flaky:recurrence 1253 --base 17d28238c098b4443d1289df5c4ed75e7cc2802e`
reported `open`: record it as a recurrence.

- **Branch / base:** `ios-simulator-reconnect-a7cc6ab8b418-r1` at `f6ddfe0a1`,
  merge base `17d28238c098b4443d1289df5c4ed75e7cc2802e`. The branch removes
  `ORKESTRATOR_NATIVE_OBSERVATION_SHARING` and adds an opt-in browser spec.
  The failure triage reached `native-agent-service-shared.ts` only
  indirectly (11 import hops, verdict `undetermined`); the owner,
  `git-fsmonitor.ts` and `ProjectGitService` are unchanged.
- **Command:** `mise run test:logged -- --name review-default-tests -- mise run
  test` (review preparation; default concurrent groups).
- **Failure:** the same signature: `git fsmonitor > project-home status
  auto-starts and preserves the configured daemon` failed at 11,447.79 ms
  because `git fsmonitor--daemon status` rejected at
  `git-fsmonitor.test.ts:281` after `status` returned.
- **Suite counts:** backend 18,098 pass, 200 skip, 1 fail; web 14,722 pass.
  The runner's one-file rerun never ran: it queued behind another
  worktree's exclusive resource until the 1,800 s group deadline ended the
  run, so the command was recorded as incomplete.
- **Isolated rerun:** the address-findings stage reran the unchanged owner
  alone (`bun --cwd=apps/backend test src/core/git/fsmonitor.test.ts
  --parallel=1`) and it passed (7.8 s).

## Hidden-window Electron specs review preparation recurrence — 2026-11-13

`mise run flaky:recurrence 1253 --base 17d28238c098b4443d1289df5c4ed75e7cc2802e`
reported `open`: record it as a recurrence.

- **Branch / base:** `electron-hidden-window-9b885cf8c702-r1` at `4a9290b53`,
  merge base `17d28238c098b4443d1289df5c4ed75e7cc2802e`. The branch changes
  two Electron Playwright specs, the Electron Playwright config and docs only;
  no backend code. The failure triage named the config as a global change
  (verdict `undetermined`); a backend `bun test` file does not load it.
- **Command:** `mise run test:logged -- --name review-default-tests -- mise run
  test` (review preparation; default concurrent groups).
- **Failure:** the same signature: `git fsmonitor > project-home status
  auto-starts and preserves the configured daemon` failed at 11,400.42 ms,
  `git fsmonitor--daemon status` rejecting at `git-fsmonitor.test.ts:281`.
- **Suite counts:** backend 18,098 pass, 200 skip, 1 fail across 1,279 files
  (274.86 s); web 14,732 tests across 1,015 files passed; the root, bridge and
  protocol-lockfile groups passed.
- **Isolated reruns:** the runner's own one-file rerun never got host capacity
  and ended `INCOMPLETE` after 600 s. In the address-findings stage the
  unchanged owner passed alone on the fix commit `7542820b4`
  (`bun test --preload ../../tests/setup-node.ts ./src/core/git/fsmonitor.test.ts
  --parallel=1` from `apps/backend`, through `test:logged`, 10.8 s).

## macOS diagnostics and lost-child-event review preparation recurrence — 2026-11-13

`mise run flaky:recurrence 1253 --base 17d28238c098b4443d1289df5c4ed75e7cc2802e`
reported `open`: record it as a recurrence.

- **Branch / base:** `macos-bun-diagnostics-6631cdfc10e4-r1` at `068e81e88`,
  merge base `17d28238c098b4443d1289df5c4ed75e7cc2802e`. The branch changes
  docs, e2e specs and configs, `scripts/lost-child-event/` and the source-guard
  baseline; nothing under `apps/backend`. The failure triage gave
  `undetermined` with reason `global-change` (the changed path it named was
  `e2e/agent-testing/playwright.diagnostics-across-nodes.config.ts`); the owner,
  `git-fsmonitor.ts` and `ProjectGitService` are unchanged.
- **Command:** `mise run test:logged -- --name review-default-tests -- mise run
  test` (review preparation; default concurrent groups; 231.2 s).
- **Failure:** the same signature as the 2026-11-11 and 2026-11-12
  recurrences: `git fsmonitor > project-home status auto-starts and preserves
  the configured daemon` failed at 11,299.27 ms because `git fsmonitor--daemon
  status` rejected at `git-fsmonitor.test.ts:281` after `status` returned.
- **Suite counts:** backend 18,299 tests across 1,279 files (180.65 s), 1
  fail; web 14,732 tests across 1,015 files, 14,722 pass; cli 535 tests across
  40 files; root, bridges and the Codex protocol lockfile groups passed.
- **Isolated reruns:** the runner's own one-file rerun straight after the
  aggregate also failed (16.8 s). On the same host at load average about 3, the
  address-findings stage ran the unchanged owner alone twice on `857cc2a7b`
  (`mise run test:logged -- --name fsmonitor-alone-N -- bun --cwd=apps/backend
  test src/core/git/fsmonitor.test.ts --parallel=1`): both passed (9.3 s and
  12.5 s).
- **Hypothesis (unconfirmed):** as above, the asynchronous daemon start loses
  the race with the follow-up `status` call on a loaded host.

## Resolution (2026-11-15)

- **Root cause:** The fsmonitor scans run real Git (and on macOS a daemon); they exceeded Bun's 5 s default under load.
- **Fix:** `tests/default-test-timeout.ts`, imported by both shared preloads (`tests/setup-node.ts`, `tests/setup.ts`), makes 60 s the default per-test and hook budget, a hang watchdog only. The file's own `setDefaultTimeout(30_000)`, which undercut the preload, now sets `DEFAULT_TEST_TIMEOUT_MS` (60 s) explicitly, because in a run without `--parallel`/`--isolate` Bun applies a preload's `setDefaultTimeout` to the first test file only. The product Git commands keep their own 10–30 s timeouts, unchanged.
- **Reproduced:** no — the recorded deadline was Bun's default budget on a loaded host; the failing body is fast alone, and a 5 s exhaustion was not re-created per case here.
- **Stress:** `mise run test:logged -- --name ec-stress-b -- bash -c 'cd apps/backend && bun ../../scripts/test-under-contention.ts --core 13 --burners 6 -- bun test --preload ../../tests/setup-node.ts <seventeen container, pipeline, move, worktree and native-agent owners, this one included> --rerun-each=2 --parallel=1'` at host load about 80: 1,139 passed, 1 failed — `git fsmonitor > fixture repositories inherit fsmonitor off from the test preload` on its second rerun, which fails the same way without contention and with the unchanged file (`git-fsmonitor.test.ts` is not rerun-safe). Fresh processes instead: `mise run test:logged -- --name ec-fsmon-stress -- bash -c 'cd apps/backend && for i in 1 2 3; do bun ../../scripts/test-under-contention.ts --core 13 --burners 6 -- bun test --preload ../../tests/setup-node.ts ./src/core/git/fsmonitor.test.ts --parallel=1 || exit 1; done'` passed 3 of 3.

## Earlier fsmonitor measurements and verification base

The original fsmonitor change (`cddc3e004`) measured the per-command cost noted above.

The stress run used base `a8b89f154` (working tree; flake sweep of 2026-11-15).

## CI repair review preparation recurrence — 2026-11-17

`mise run flaky:recurrence 1253 --base b5af3c2b55ec75b56436746511ce3ca7d4a6c7cb`
confirmed that the base contains the recorded fix: reopen this case. This
observation uses preparation's existing artifacts; no fsmonitor test was rerun
in the address-findings stage.

- **Branch / base:** `fix-ci-failures-1ff35fad9dfc-r1`, validated commit
  `81d21e4f85b8c359d216d75fdc1eb5e8c9cc1397`, merge base
  `b5af3c2b55ec75b56436746511ce3ca7d4a6c7cb`.
- **Command:** `mise run test:logged -- --name review-default-tests -- mise run test`.
  Default concurrent groups; backend used four Bun workers.
- **Failure:** `git fsmonitor > project-home status auto-starts and preserves
  the configured daemon`, 11,862.50 ms. The `git fsmonitor--daemon status`
  promise rejected at `git-fsmonitor.test.ts:286`; this was not Bun's test
  deadline. Backend totals: 18,698 pass, 206 skip, 5 fail across 1,339 files
  (660.51 s). The other four failures are not fsmonitor failures.
- **Isolated rerun:** preparation's automatic one-worker rerun of the unchanged
  owner passed: 25 pass, 0 fail, 65 assertions (11.56 s; runner wall time
  11.729 s). It used `bun test ./src/core/git/fsmonitor.test.ts --preload
  ../../tests/setup-node.ts --only-failures --parallel=1` from `apps/backend`.
- **Evidence:** `validation-04.stderr.txt` under
  `.orkestrator/review-artifacts/review-validation-18e46bcf-68f8-4afa-bb15-44eaa0371d75/`;
  detailed aggregate and isolated logs are
  `workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
  and `rerun-apps-backend-src-core-git-fsmonitor-test-ts.log.gz` under
  `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.jYuj30/`.
- **Hypothesis (unconfirmed):** the daemon readiness race described in the
  November recurrences remains possible. Increasing Bun's deadline did not
  prevent this rejection. No fsmonitor implementation, assertion, timeout or
  skip changed; the default suite remains failed.

## Stage activity review preparation recurrence — 2026-12-07

`mise run flaky:recurrence 1253 --base 8ea4e42d2bce433637f6318d9e990fc11b36e450`
returned `open`.

- **Branch and base:** `investigate-background-task-d00378c23810-r1`,
  validated commit `5a5a042204f7cfca663b5bef4aaa805582024697`, merge base
  `8ea4e42d2bce433637f6318d9e990fc11b36e450`.
- **Command:** `mise run test:logged -- --name review-default-tests -- mise run test`.
  The run reported 59,631 passes and 5 failures across the groups.
- **Failure:** `git fsmonitor > project-home status auto-starts and preserves the configured daemon`
  failed at 11,403.68 ms when `git fsmonitor--daemon status` rejected after the
  service status returned. The preparation runner's one-worker retry of the
  owner had 24 passes and one failure with the same signature at 11,362.44 ms.
  The validation package recorded a named pass on the merge base.
- **Isolated rerun:** `mise run test:logged -- --name address-findings-fsmonitor-diagnosis -- mise run test:files -- apps/backend/src/core/git/fsmonitor.test.ts`
  passed in 3.5 s with the Git implementation and test unchanged.
- **Evidence:** `validation-05.stderr.txt` in the round's review artifacts and
  the preparation runner's `rerun-apps-backend-src-core-git-fsmonitor-test-ts.log.gz`.
  The two-hop import through the pipeline protocol led to the automated
  attribution. The changed code records stage activity and does not alter
  the Git subprocess or its configuration. The daemon rejection's cause
  remains unconfirmed.

## Validation test tree review preparation recurrence (2026-12-08)

- **Branch and base**. `test-failure-details-b98a6d999980-r1`, validated commit
  `34e54914d520578685a33a7569075cb369e7621b`, base
  `5e0023186b520ba842cd39b9e884014b8a501fd7`. The recurrence check returned
  `open`.
- **Command**. `mise run test:logged -- --name review-default-tests -- mise run test`.
  The workspace group reported 47,282 passes, 246 skips and one failure.
- **Failure**. `git fsmonitor > project-home status auto-starts and preserves the configured daemon`
  failed at 11,401.27 ms when the daemon status command rejected after
  `ProjectGitService.status` returned.
- **Isolated retry**. Preparation's automatic one-worker run of
  `bun test ./src/core/git/fsmonitor.test.ts --preload ../../tests/setup-node.ts --only-failures --parallel=1`
  from `apps/backend` passed in 5.5 s. The sealed package traced an import
  to the validation service and recorded a named pass on the merge base.
  The changes are to test evidence collection and the review UI. The
  daemon rejection's cause remains unconfirmed.
- **Evidence**. `validation-02.stderr.txt` under
  `.orkestrator/review-artifacts/review-validation-e58462c3-0bb4-4474-b5f0-072a043dcd46/`.

## Flaky sweep — 2026-12-08 (stays open; diagnostic added)

- **Base:** `922113751` (`main`), branch `flaky-sweep-49c7c3bae8fc-r1`; Linux host A, Linux x86_64, 16 cores, rootless Docker 29.9.2, git 2.56.0, Bun 1.4.5.
- **Finding:** every recorded failure of
  `project-home status auto-starts and preserves the configured daemon` took
  11.3–11.9 s. `ProjectGitService.status` reads with
  `runGitWithFsmonitorFallback` under a 10 s deadline. When that read times
  out, `retryGitWithoutFsmonitorOnTimeout` reads again with fsmonitor off, which
  starts no daemon. `status()` then answers normally, and the following
  `git fsmonitor--daemon status` rejects. That matches the recorded
  signature: the rejection comes after the service status returned, and it
  is not Bun's deadline. When the first read runs out of time, the
  `git fsmonitor--daemon start` it spawned can be killed with the read's
  process group before the daemon detaches.
- **Not reproduced on Linux:** the daemon starts well inside the deadline
  here. Fresh processes of the single test under
  `mise run test:contention -- --burners 8` passed 6 of 6 (22–26 s each,
  including startup), and under `--burners 24` passed 4 of 4 (68–73 s each).
  All recurrences were on the macOS hosts (`/var/folders/…` evidence paths).
  There the daemon registers an FSEvents stream, and the same host's
  `fseventsd` was saturated in [5061](5061-real-git-owner-saturated-fseventsd.md),
  [6613](6613-worktree-watcher-real-control-delivery-deadline.md) and
  [9821](9821-worktree-watcher-real-in-process-watch-saturated-fseventsd.md).
- **Change:** the daemon assertion includes the deadline if the initial
  porcelain status read timed out and retried with fsmonitor off. Auxiliary
  Git lookups do not contribute to that diagnostic. During the original sweep,
  forcing a 1 ms deadline on the initial status read exposed the fallback.
  The complete owner passed alone (25 pass) before review.
- **Needed:** on the next macOS recurrence, read that message. If it names a
  timed-out read, the cause is the daemon's startup against the 10 s status
  deadline. The fix is then a product decision: start the daemon outside the
  status read, or give its first start its own budget. If the diagnostic is absent, capture the
  daemon log to see what happened during or after startup.

## Resolution (2026-12-08): the project-home daemon start

This covers the variant every recurrence since 2026-11-11 has shown:
`project-home status auto-starts and preserves the configured daemon`
failing when `git fsmonitor--daemon status` rejects after the service's
status returns. The earlier deadline timeouts were resolved on 2026-11-15.

- **Root cause:** the test assumed git's daemon is already watching when
  `ProjectGitService.status` returns, which holds only when the first
  `git status` finishes. Every recorded failure took 11.3 to 11.9 s: the
  service's 10 s deadline on that first read (`readStatus` in
  `project-git-service.ts`), then a fast retry with `core.fsmonitor=false`
  (`retryGitWithoutFsmonitorOnTimeout`). On a loaded host git's own start of
  the daemon (`fsmonitor--daemon start`, which waits up to git's 60 s start
  timeout for the daemon to listen) outlasted that deadline. The service then
  correctly fell back, and the test checked the daemon at once, while it was
  still starting. The daemon itself is not lost: it detaches into its own
  session, and on Linux (git 2.56.0) a SIGTERM to the timed-out read's process
  group 1 ms or more after `git status` starts left it running and then
  watching (checked here by hand with `setsid git status` and
  `kill -TERM -- -<pgid>`).
- **Fix:** `apps/backend/src/core/git/fsmonitor.test.ts`. The case records
  each working-tree status read the service makes. It asserts that the first
  read consults fsmonitor (`fsmonitorDisabled: false`), which is the product's
  part. It then waits up to 30 s for the daemon to report watching
  (`daemonWatchingWithin`) instead of assuming it already does, and on failure
  prints the status reads and whether each timed out. The service's deadlines
  and the other assertions are unchanged.
- **Merged with main's diagnostic:** merging `origin/main` brought the
  2026-12-08 sweep's porcelain-timeout diagnostic (above) into the same case.
  Both are kept: the wait failure message names whether the initial porcelain
  read timed out and retried with fsmonitor off, followed by the recorded
  status reads.

## Verification (2026-12-08)

- **Reproduced:** yes, by injection on Linux, where the case passes alone and
  under 12-burner single-core contention (11.5 s). A copy whose first status
  read threw a timed-out `CommandFailedError` while the daemon was started
  1 s later failed with the old immediate check, in 120.60 ms with the
  recorded signature (`expect(received).resolves.toContain(expected)` on
  `fsmonitor--daemon status`), and passed with the new wait (4.48 s). The
  recorded failures were all on loaded macOS hosts; no macOS run was made for
  this change.
- **Stress:** `mise run test:logged -- --name fsmonitor-1253-stress -- bash -c 'cd apps/backend && for i in 1 2 3 4 5; do bun ../../scripts/test-under-contention.ts --core 11 --burners 6 -- bun test --preload ../../tests/setup-node.ts ./src/core/git/fsmonitor.test.ts --parallel=1 || exit 1; done'`
  passed 5 of 5 (exit 0, 62.0 s) on Linux host C (x64, 12 cores),
  base `922113751`. Fresh processes, because `--rerun-each` breaks
  `fixture repositories inherit fsmonitor off from the test preload`.
- **If it recurs:** the failure now says whether the first read timed out. A
  daemon that never watches within 30 s after a timed-out read would mean git
  lost the start, which is a different cause.

## Recurrence (2026-12-12): the daemon never reported watching

- **Base:** `ba5c2c8e33d0ecc2ef2c37db644f0805bd488469`. The read-only recurrence check confirmed that this base contains the previous fix (`dd01d1a584`).
- **Aggregate:** `mise run test:logged -- --name review-default-tests -- mise run test` at `ca2e59017`, with two Bun workers for the contention-sensitive backend suite. Its workspace group reported 908 passes, one failure and three skips across 36 files.
- **Failure:** `git fsmonitor > project-home status auto-starts and preserves the configured daemon` failed after 41,296.90 ms. The first porcelain status read timed out at 10 s. The retry with fsmonitor disabled succeeded, then the daemon stayed unavailable throughout the 30 s poll. See `validation-05.stderr.txt` in review package `review-validation-e1a7b1c5-0c3e-492d-94a1-14af6a24f7e5`.
- **Isolated retry:** `mise run test:files -- apps/backend/src/core/git/fsmonitor.test.ts` reported 26 passes and zero failures with one Bun worker in 9.79 s.
- **Triage:** The preparation report traced a two-hop import to command validation and recorded a merge-base pass. The changed Codex catalogue parser is called only from model discovery and seeding. The Git failure matches the daemon startup timeout, and the log cannot establish whether Git's daemon start was terminated or remained stalled.

## Recurrence (2026-12-12): Persistent reasoning branch

- **Base:** `34d3c55b536d3ff4dfc0bae0a4d68db5e35ed178`. `mise run flaky:recurrence -- 1253 --base 34d3c55b5…` reported the case open and asked for this recurrence to be recorded.
- **Aggregate:** `mise run test:logged -- --name review-default-tests -- mise run test` at `606066cfe` (review preparation for the Codex Persistent reasoning branch).
- **Failure:** `git fsmonitor > project-home status auto-starts and preserves the configured daemon` failed after 41,550.11 ms with the same signature: the first porcelain status read timed out at 10 s, the fsmonitor-off retry succeeded, and the daemon was not watching 30 s later. See `validation-02.stderr.txt` in review package `review-validation-e1700a79-157b-4dda-aaa1-bba28d5a218a`. The preparation's own immediate single-file rerun also failed (48.4 s) while the host was still loaded.
- **Isolated retry:** `mise run test:files -- ./apps/backend/src/core/git/fsmonitor.test.ts` on the same branch (after `606f452b8`) reported 26 passes and zero failures.
- **Triage:** Labelled `related` only through a two-hop import of `commands/validation.ts`, where the branch replaced a hard-coded Codex effort list with the shared one. No Git or fsmonitor code changed. No fsmonitor implementation, assertion, timeout or skip changed.

## Recurrence (2026-12-13): Docker validation launch branch

- **Base:** `ea7fb9c71dc489e354d29b02449dc632933d2203`. `mise run flaky:recurrence -- 1253 --base ea7fb9c71…` reported the case open and asked for this recurrence to be recorded.
- **Aggregate:** `mise run test:logged -- --name review-default-tests -- mise run test` at `b1020a589` (review preparation for the branch that streams review validation launches over stdin). The backend workspace group reported 20,878 passes across 1,509 files (543.74 s).
- **Failure:** `git fsmonitor > project-home status auto-starts and preserves the configured daemon` failed after 41,361.19 ms with the same signature: the first porcelain status read timed out at 10 s, the fsmonitor-off retry succeeded, and the daemon was not watching 30 s later. See `validation-05.stderr.txt` in review package `review-validation-96c7ddf7-f2fe-4e52-8e63-f56413bede6d`. The preparation's immediate single-file rerun also failed (47.3 s) while the host was still loaded.
- **Isolated retry:** `mise run test:files -- ./apps/backend/src/core/git/fsmonitor.test.ts` on the same branch, after the review fixes, reported 26 passes and zero failures.
- **Triage:** Labelled `related` only through a two-hop import of `review/validation-service.ts`, whose change is limited to how review validation's control program reaches Bun (stdin instead of arguments). No Git or fsmonitor code changed. No fsmonitor implementation, assertion, timeout or skip changed.

## Attempted fix (2026-12-13), `db415b2c9`

- **Hypothesis:** The test assumed that a timed-out porcelain read had already
  launched a surviving daemon. The read can time out before Git starts one.
  The successful fallback disables fsmonitor for that invocation, and passive
  daemon probes cannot start it.
- **Change:** After the first porcelain timeout, the test asserted the
  fsmonitor-off retry, requested a fresh project status and expected that
  refresh to consult fsmonitor and leave a watching daemon within the same
  30 s window. The case was marked resolved.
- **Reproduced at the time:** on macOS arm64 with Git 2.56.0 and Bun 1.4.4,
  delaying only the first porcelain read by 11 s (`sh -c 'sleep 11 && exec git "$@"' sh`)
  failed the earlier test at 40,355.53 ms and passed this one (12.8 s).

## Recurrence (2026-12-13): the refresh lost the start too

- **Base:** `ea7fb9c71dc489e354d29b02449dc632933d2203`, at `db415b2c9`.
  `mise run flaky:recurrence -- 1253 --base ea7fb9c71` reported the case
  resolved by `db415b2c90`, which is not in that base, so the tool does not
  count this as a recurrence on the base. It is recorded here because it
  failed the fix itself on the branch that carries it, and the case is
  reopened.
- **Commands:** review preparation's focused
  `mise run test:files -- … ./apps/backend/src/core/git/fsmonitor.test.ts …`
  (`validation-01`) and `mise run test:logged -- --name review-default-tests -- mise run test`
  (`validation-05`), review package `review-validation-6cbe5605-abdf-4e0a-88f3-8ee472a23632`.
- **Failure:** `git fsmonitor > project-home status auto-starts and preserves the configured daemon`
  failed after 41,368.88 ms (focused) and 41,376.95 ms (aggregate). Status
  reads: `[{fsmonitorDisabled:false,timedOut:true},{fsmonitorDisabled:true,timedOut:false},{fsmonitorDisabled:false,timedOut:true},{fsmonitorDisabled:true,timedOut:false}]`:
  the refresh consulted fsmonitor as expected, but on that loaded host it
  also hit the service's 10 s deadline and fell back, so no daemon survived.
  The aggregate's single-file rerun also failed (`FAILED ALONE`, 47.8 s).
- **Cause:** The service's part (the fallback, and restoring fsmonitor on the
  next read) worked both times. The test still required a daemon that only an
  enabled read outliving the service deadline can start, and every such read
  on that host was killed at 10 s.

## Second fix (2026-12-13)

- **Change:** `apps/backend/src/core/git/fsmonitor.test.ts` separates the two
  concerns. The real-daemon test, after a confirmed first-read timeout,
  asserts the fsmonitor-off fallback and then gives Git one enabled
  `git status --porcelain=v2` without the service deadline, bounded by the
  test's existing 30 s window, before requiring a watching daemon and the
  preserved `core.fsmonitor=true`. Its failure message now says whether that
  read completed or timed out. The deterministic toolbar test forces two
  enabled timeouts in a row and checks that each falls back with fresh
  results and that the third refresh consults fsmonitor again and succeeds.
  No service code, service deadline or test budget changed.
- **Reproduced:** with every enabled service porcelain read (10 s deadline)
  delayed by 11 s through the same `sh -c 'sleep 11 && exec git "$@"' sh`
  shim, the revised test passed (21.0 s logged run) with reads
  `[{false,timedOut:true},{true,false}]`, then the unbounded enabled read
  completed and the daemon reported watching. The shim was removed before
  committing.
- **Status:** left `open` until the aggregate passes on a loaded host with
  this change. Stress results are recorded below.
- **Stress:** `mise run test:logged -- --name fsmonitor-1253-stress -- bun scripts/test-under-contention.ts --burners 6 -- bash -c 'for i in 1 2 3 4 5; do bun test --cwd apps/backend ./src/core/git/fsmonitor.test.ts --parallel=1 --only-failures || exit 1; done'`
  passed 5 of 5 fresh processes (28.9 s, unpinned burners on macOS). Six
  burners did not reproduce the original lost start on this host, so this
  run shows the file stays green under contention, not that the loaded
  aggregate path is fixed; the shim run above covers that path.

## Recurrence after the second fix (2026-12-14): maintenance summary test branch

- **Base:** `f28007861fe5367255b93385151b6bc28e7f0b17`, which contains the
  second fix (`b509c4a92`); `mise run flaky:recurrence -- 1253 --base f28007861fe5367255b93385151b6bc28e7f0b17`
  reported the case open and asked for this entry.
- **Command:** review preparation's
  `mise run test:logged -- --name review-default-tests -- mise run test` at
  `60e9066df`, review package `review-validation-b51c2c83-b808-4c58-b9da-00d6e88dc879`
  (`validation-05.stderr.txt`). The branch changed one web test only.
- **Failure:** `git fsmonitor > project-home status auto-starts and preserves the configured daemon`
  failed after 41,369 ms with `fsmonitor daemon not watching 30 s after status;
  Initial porcelain status timed out after 10000 ms and retried with fsmonitor off;
  an enabled read without the service deadline then failed (timed out)`.
  Status reads: `[{false,timedOut:true},{true,false},{false,timedOut:true}]`.
  The aggregate's single-file rerun also failed (`FAILED ALONE`, 44.1 s), so
  the second fix's unbounded enabled read itself outlived the test's 30 s
  window on that loaded host.
- **Isolated rerun:** later in the same worktree (external APFS volume; the
  test's repository is under `os.tmpdir()`), the unchanged complete owner
  passed alone (exit 0, 9.0 s):
  `mise run test:logged -- --name fsmonitor -- mise run test:files -- ./apps/backend/src/core/git/fsmonitor.test.ts`.
- **Status:** stays `open`. The service fallback behaved as designed; what the
  test still needs is Git finishing one enabled `status` within 30 s, which
  this host did not do under load. No fsmonitor code, test or budget changed.

## Recurrence (2026-12-16): PR prompt staging branch

- **Base:** `40cc2609cdb139d82f22ff67e1886b02716354cd`, which contains the
  second fix (`b509c4a92`); `mise run flaky:recurrence -- 1253 --base 40cc2609cdb139d82f22ff67e1886b02716354cd`
  reported the case open and asked for this entry.
- **Command:** review preparation's
  `mise run test:logged -- --name review-default-tests -- mise run test` at
  `a4712556c`, review package `review-validation-1fc95836-6a72-4a3e-9565-3cdbb0e34cd4`
  (`validation-02.stderr.txt`), contention-sensitive workspace group. The
  branch changed the PR prompt string only; triage marked the test
  `undetermined` (reaches the changed file through 5 imports, passed on the
  merge base).
- **Failure:** `git fsmonitor > project-home status auto-starts and preserves the configured daemon`
  failed after 41,651.68 ms with the same message as the 2026-12-14
  recurrence: the initial status read timed out after 10 s, fell back with
  fsmonitor off, the enabled read without the service deadline also timed
  out, and the daemon was not watching 30 s after status. The aggregate's
  single-file rerun also failed (`FAILED ALONE`, 50.0 s).
- **Isolated rerun:** later in the same worktree, the complete owner passed
  alone (26 of 26):
  `mise run test:files -- apps/backend/src/core/git/fsmonitor.test.ts`.
- **Status:** stays `open`; no fsmonitor code, test or budget changed.

## Recurrence (2026-12-16): loading-indicator review preparation

- **Base:** `40cc2609cdb139d82f22ff67e1886b02716354cd`, which contains the
  second fix; `mise run flaky:recurrence -- 1253 --base 40cc2609cdb139d82f22ff67e1886b02716354cd`
  reported the case open and asked for this entry.
- **Command:** review preparation's `mise run test` at `5e01ec423` (review
  package `review-validation-1bb4b2b3-e018-4664-a84f-9fccd9832986`,
  `validation-05.stdout.txt`). The branch changed the native agent tab's
  loading state and one native-agent backend file; nothing under `core/git/`.
- **Failure:** `git fsmonitor > project-home status auto-starts and preserves the configured daemon`
  failed after 41,528 ms with the same message as the 2026-12-14 entry and the
  same status reads (`[{false,timedOut:true},{true,false},{false,timedOut:true}]`).
- **Isolated rerun:** the aggregate's single-file rerun passed
  (`PASSED ALONE`, 7.3 s); the backend's merge-base rerun of the file also
  passed (`passed-on-merge-base` in the package's failure triage).
- **Status:** stays `open`. No fsmonitor code, test or budget changed.

## Investigation (2026-12-16)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4, Git 2.55.0. The recurrence check against
`origin/main` reported open. CPU burners on this host run unpinned.

## Resolution (2026-12-16)

- **Root cause:** When the extra porcelain read timed out it had used all 30 seconds.
  `daemonWatchingWithin` then returned false before its first probe, even if Git had
  successfully started the daemon. The recorded timeout cannot by itself establish
  whether a daemon was alive on the original host.
- **Fix:** In `fsmonitor.test.ts`, observe the daemon during the enabled read and await
  both before cleanup. The test still requires a live daemon, the preserved setting and
  the correct fallback. Both deadlines are unchanged. A daemon that genuinely fails to
  start will still fail the test.
- **Reproduced:** yes — a temporary Git wrapper ran the real command, then slept 32 s
  after each successful fsmonitor-enabled porcelain status. Both reads reached the
  sleep. With that wrapper first on PATH,
  `mise run test:logged -- --name daemon-before --show-output -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts --parallel=1 --only-failures ./src/core/git/fsmonitor.test.ts -t 'project-home status auto-starts'`
  failed 1/1 before (40.48 s, both timeouts and the recorded diagnostic).
  The same delay passed 1/1 under two burners after the change (41.81 s).
- **Stress:**
  `mise run test:logged -- --name fsmonitor-stress --show-output -- bun scripts/test-under-contention.ts --burners 3 -- bash -ec 'for i in {1..10}; do bun test --cwd apps/backend --preload ../../tests/setup-node.ts --parallel=1 --only-failures ./src/core/git/fsmonitor.test.ts; done'`
  passed 10/10 complete owners, 260/260 tests. The initial four-run in-process
  experiment passed both target scenarios every time but failed the unrelated preload
  assertion on runs 2–4 (101 pass, 3 fail). The preload removes its private Git config
  after the first run. Fresh processes preserve the isolation contract.
