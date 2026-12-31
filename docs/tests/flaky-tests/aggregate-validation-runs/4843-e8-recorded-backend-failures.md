# E8 recorded backend failures

- **ID:** 4843
- **Status:** resolved
- **Observed:** 2026-11-05

Preparation's `mise run test` at cd5b0142 reported:

- `runCommand > preserves timeout and termination signal as structured failure metadata` (`apps/backend/tests/shell.test.ts`): expected SIGTERM, got null, 142.60 ms.
- `Electron backend command registry > gives an image without the helper the token-bearing rewrite, idempotently` (`apps/backend/tests/commands-container-exec.test.ts`): exceeded 5000 ms, 5005.07 ms.
- `LoopbackListenerOwnership on this host > attributes a real 127.0.0.1 listener and refuses another environment` (`apps/backend/src/core/previews/listener-ownership.test.ts`): expected true, got false, 5496.98 ms.

The complete owners passed with one worker (each file isolated by Bun):

```sh
mise run test:logged -- --name recorded-backend-failures -- bun --cwd=apps/backend test tests/shell.test.ts tests/claude-state-signal-integration.test.ts tests/commands-container-exec.test.ts src/core/previews/listener-ownership.test.ts --parallel=1 --only-failures
```

Result: pass, 6.1 seconds. The fourth file's recurrence is recorded in case 1102. Passing output was removed by the logged runner; it reported 1379 output bytes without test totals. The original aggregate has ten named failures plus between-test errors, with no reliable combined total. Original diagnostics are preserved at `.orkestrator/review-artifacts/review-validation-6e251f8d-c76b-469b-b389-d7b80e76ea49/validation-04.stdout.txt`. Worker counts were selected by the aggregate scheduler. No assertions, deadlines or skips changed. Load sensitivity is plausible, but no root cause is established.

## 2026-11-06 recurrence: credential helper after setup

Preparation at c8d754a1941b0e9162020adbadd370f03165462a ran
`mise run test:logged -- --name review-default-tests -- mise run test` with
scheduler-selected workers. `Electron backend command registry > GitHub
credential helper > keeps working after setup clears credential.helper, on
either order` exceeded 5000 ms (5021.72 ms); its synchronous Bash child returned
null status. Diagnostics are preserved in
`.orkestrator/review-artifacts/review-validation-c3a6efad-888c-4081-b04f-447d7bee2f9c/validation-04.stderr.txt`,
lines 136–158. The aggregate has no reliable complete summary and reports
between-test errors.

The complete owner passed in isolation:
`mise run test:logged -- --name recorded-container-exec -- bun test --cwd apps/backend ./tests/commands-container-exec.test.ts --parallel=1 --only-failures`
(exit 0, 3.0 s, 807 output bytes; passing output removed by the logged runner).
The credential helper and owning test have no branch diff against origin/main;
the triage's related classification comes through the command registry's import
of environment-cleanup-reconciler.ts, not the helper exercised by this test.
No assertion or deadline changed. The cause remains unestablished; this is
recorded as a recurrence, not an implementation fix or a green aggregate.

## 2026-11-06 main and branch comparison: credential helper

Verify for the environment-deletion branch blocked on the recurrence above, so
the case was run alone on a detached worktree of `origin/main` at `9f94b1142`
and on the branch at `aeb6617ed`, three times each, one worker. Host: 18
logical CPUs; 1-, 5- and 15-minute load averages taken just before each run.

```sh
mise run test:logged -- --name cred-<side>-<n> -- bun test --cwd apps/backend ./tests/commands-container-exec.test.ts --parallel=1 -t "credential helper"
```

The filter selects the eight GitHub credential helper tests, including
`keeps working after setup clears credential.helper, on either order`
(8 pass, 0 fail when run without the logged runner).

| Side | Run | Load (1/5/15 min) | Result |
| --- | --- | --- | --- |
| main | 1 | 18.95 / 12.50 / 10.68 | pass, 2.3 s |
| main | 2 | 18.95 / 12.50 / 10.68 | pass, 2.1 s |
| main | 3 | 17.68 / 12.34 / 10.63 | pass, 2.2 s |
| branch | 1 | 17.68 / 12.34 / 10.63 | pass, 2.5 s |
| branch | 2 | 17.38 / 12.36 / 10.65 | pass, 2.1 s |
| branch | 3 | 17.38 / 12.36 / 10.65 | pass, 2.1 s |

The complete owner also passed once on each side: main 15 pass in 3.98 s (load
13.78), branch 14 pass in 3.39 s (load 13.24). Main's extra test arrived with
`8ddd9ef56` after the branch's merge base. The branch has no diff against
`origin/main` in the owning test, `github-git-credentials.ts` or the Docker
credential scripts. The test spawns `bash` synchronously with a fake
`secret-token`, so the 5000 ms timeout comes from the synchronous child under
aggregate load, not from the branch's `environment-cleanup-reconciler.ts`
import. Verdict: not caused by the branch; still open with no root cause.

## Environment-deletion main merge — 2026-11-06

`mise run test:logged -- --name merge-default -- mise run test` repeated
`Electron backend command registry > GitHub credential helper > keeps working after setup clears credential.helper, on either order`
at 5003.52 ms (Bash status null and a between-test error). The backend group
used four isolated workers. Evidence is
`/var/folders/y3/xxg06qlx09d2x3mjf0cv3wjc0000gn/T/orkestrator-test-run.HtWRHT/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.
The complete unchanged owner passed in 22.2 s, exit 0:
`mise run test:logged -- --name merge-backend-credential-alone -- bun test --cwd apps/backend ./tests/commands-container-exec.test.ts --parallel=1 --only-failures`.
No assertion, timeout, skip or implementation changed.

## Environment-deletion follow-ups — 2026-11-06

At `b32cfe416` the complete owner failed alone:
`mise run test:logged -- --name recorded-listeners-alone -- bun test --cwd
apps/backend ./src/core/previews/listener-ownership.test.ts --parallel=1
--only-failures` (21 pass, two fail, 15.5 s). `attributes a real 127.0.0.1
listener and refuses another environment` expected `none` for a free port and
`same-port listeners on loopback and a different interface keep distinct
owners` expected `this-environment`; both received `unchecked`. Evidence:
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.MsRuJO/recorded-listeners-alone.log.gz`.
`unchecked` is what the checker returns when its `lsof` (2 s `timeoutMs`)
fails or times out.

At `3bc01ae0b`, on 18 CPUs at load 36.9–41.4, the same owner passed alone
three times in a row (9.2 s, 5.8 s, 6.7 s) with
`mise run test:logged -- --name listeners-alone-N -- bun test --cwd apps/backend
./src/core/previews/listener-ownership.test.ts --parallel=1`, and again in a
nine-owner run with the deletion and readiness owners (36.7 s).

The branch does not change `preview-listener-ownership.ts` or its test. It does
change `command-capture.ts`, which runs `lsof`, but only for callers that pass
`waitForTermination`; the checker does not, and its timeout and lost-exit
handling are the same as before (the lost-exit watcher now also records an exit
after a timeout, which `settleOnExit` ignores because `timedOut` is set). No
assertion, timeout, skip or implementation changed.

## Watcher review round 1 — 2026-11-11

Base `498b68766`; branch `macos-watch-churn-47b622d64a81-r1` at `ea553276d`,
which changes the worktree watcher and neither `preview-listener-ownership.ts`
nor its test. In `ORKESTRATOR_TEST_SKIP_GUARDS=1 mise run test:logged -- --name
default-tests-skip-guards -- mise run test` on macOS, with other worktrees'
aggregate runs holding the host, `LoopbackListenerOwnership on this host >
attributes a real :: listener and refuses another environment` expected
`this-environment` and received `unattributed` (142.67 ms). The complete owner
passed alone with `--parallel=1` in a five-owner rerun
(`orkestrator-test-run.WIUK3M`, whose only failure was flake 9936). Evidence:
`orkestrator-test-run.tOQhj5` under the host temporary directory. No
assertion, timeout, skip or implementation changed.

## Recurrence — 2026-11-11 (SQLite activity metrics branch)

Base `498b68766f5c9f357a3a86782406d1e9e0977559`, head `9530616a0`
(`sqlite-storage-tuning-d0d420a0c5e2-r1`), which does not change
`preview-listener-ownership.ts`, its test or `command-capture.ts`.
`mise run flaky:recurrence -- 4843 --base 498b68766` answered `open`. In
`ORKESTRATOR_TEST_SKIP_GUARDS=1 mise run test:logged -- --name
default-tests-skip-guards -- mise run test` (macOS, 18 CPUs, load average
about 34–39) three listener cases failed: `attributes a real 127.0.0.1
listener and refuses another environment` (3780 ms; expected `unattributed`,
received `unchecked` at `preview-listener-ownership.test.ts:454`),
`attributes a real :: listener and refuses another environment` (2130 ms) and
`same-port listeners on loopback and a different interface keep distinct
owners` (3572 ms). The runner's one-file rerun of the complete owner passed
(8.3 s). Same symptom as the 2026-11-06 follow-up: the checker's `lsof` (2 s
`timeoutMs`) did not finish under load. Evidence:
`orkestrator-test-run.tVTJUs/` under the host temporary directory.

## Recurrence — 2026-11-13 (macOS cleanup evidence branch)

Base `17d28238c098b4443d1289df5c4ed75e7cc2802e`, head `af012d9dd`
(`macos-cleanup-evidence-125021e7b566-r1`), which changes only
`apps/desktop/scripts/dev/profile-cleanup.ts`, its test and documentation,
not `preview-listener-ownership.ts`, its test or `command-capture.ts`.
`mise run flaky:recurrence -- 4843 --base 17d28238c` answered `open`. In
`mise run test:logged -- --name address-default-tests -- mise run test`
(macOS 27.2, 18 CPUs, other worktrees' aggregate runs holding the host's
exclusive resource) `LoopbackListenerOwnership on this host > attributes a
real :: listener and refuses another environment` expected
`this-environment` and received `unattributed` (192.57 ms) at
`preview-listener-ownership.test.ts:451`; it was the run's only failure. The
runner's own one-file rerun waited on host capacity and hit its 600 s budget
with no verdict. The complete owner then passed alone in 1.1 s with
`mise run test:logged -- --name preview-listener-ownership -- mise exec --
bun --cwd=apps/backend test src/core/previews/listener-ownership.test.ts
--parallel=1 --only-failures`. Evidence: `orkestrator-test-run.vVypqX/`
under the host temporary directory. No assertion, timeout, skip or
implementation changed.

## Frame download review preparation — 2026-11-17

Base `fb545b2c486f872806cc6a795885fa38dac3c5f1`; reviewed head `8c922dbc19f1b1307735d01c218f2cff0f368cc1`,
which changes design-download renderer code and neither affected owner.
`mise run flaky:recurrence -- 4843 --base fb545b2c486f872806cc6a795885fa38dac3c5f1` answered `open`.

The captured preparation command `mise run test:logged -- --name review-default-tests -- mise run test`
failed in `apps/backend/src/core/previews/listener-ownership.test.ts` on both
`LoopbackListenerOwnership on this host > attributes a real 127.0.0.1 listener and refuses another environment`
(4,486.73 ms: expected `none`, received `unchecked`, line 455) and the `::` variant
(3,838.50 ms: expected `other-environment`, received `unchecked`, line 452).
The runner's complete-owner isolated retry passed in 2.0 s (23 passed, zero failed).
This records existing evidence, not a new execution. Backend totals were
not retained in this note; the workspace group failed and the overall run used
bounded concurrent workspace/root/bridge pools.

Evidence: `orkestrator-test-run.GH3c7x/{workspace-web-backend-desktop-web-public-cli-protocol-toolchain,rerun-apps-backend-src-core-previews-listener-ownership-test-ts}.log.gz`
under the host temporary root. No implementation, assertion, timeout or skip changed.
The retry proves intermittence, not a cause or repair.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - `Electron backend command registry > gives an image without the helper
    the token-bearing rewrite, idempotently` and `Electron backend command
    registry > GitHub credential helper > keeps working after setup clears
    credential.helper, on either order`
    (`apps/backend/tests/commands-container-exec.test.ts`): fixed by
    `6302f96c6` (Bun's 5 s default, 5,003 to 5,022 ms, all before
    2026-11-16).
- **Still uncovered:**
  - `LoopbackListenerOwnership on this host > attributes a real :: listener
    and refuses another environment` returned `unattributed` for a running
    listener on 2026-11-11 and `unchecked` under load on 2026-11-17. Both
    symptoms remain open. Case 1410 tracks an `EADDRINUSE` before attribution.
  - `LoopbackListenerOwnership on this host > attributes a real 127.0.0.1
    listener and refuses another environment` and `same-port listeners on
    loopback and a different interface keep distinct owners`
    (`apps/backend/src/core/previews/listener-ownership.test.ts`) - last
    observed 2026-11-17, the checker returned `unchecked` when its `lsof`
    (2 s `timeoutMs`) did not finish; no owning case.
  - `runCommand > preserves timeout and termination signal as structured
    failure metadata` (`apps/backend/tests/shell.test.ts`) - last observed
    2026-11-05, expected `SIGTERM`, received `null` (142.60 ms); no owning
    case (4471 and 7341 own other tests in the file).
- **Tried:** searched every group index for `listener-ownership`,
  `LoopbackListenerOwnership`, `shell.test` and the test names. Reran
  `mise run test:files -- apps/backend/src/core/previews/listener-ownership.test.ts`
  alone on `922113751`: 25 pass, 0 fail (0.3 s).
- **Needed:** owning cases in previews-annotations-and-gateway (the running-listener mismatch and the `lsof`
  deadline under load) and environments-and-containers
  (the `runCommand` termination signal), or a fix for the checker's fixed
  2 s `lsof` deadline in tests.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. Listener ownership passed in the three-worker backend
batch. It already runs in the sensitive group. Need macOS listener enumeration
duration and exit status for the unchecked and unattributed results plus the
signal observed by the shell fixture.

## 2026-12-16 · Beta 2.41.6 validation on macOS arm64

On `release/v2.41.6-beta` at `89f791e6a` (base `d25af9262`),
`mise run test:logged -- --name all-2416 -- mise run test:all` failed in
one of nine groups. The contention-sensitive workspace group had four
worker slots. Its backend task ran Bun 1.4.4 with two workers and reported
4,619 passed, 195 skipped and one failure across 291 files in 607.33 s.
The runner stopped before iOS.

`LoopbackListenerOwnership on this host > attributes a real :: listener and refuses another environment`
in `apps/backend/src/core/previews/listener-ownership.test.ts:509` received
`unattributed` where it expected `this-environment` after 93.91 ms.
The child had bound a port and accepted the IPv4 connection. The failure
occurred during attribution. The log did not capture the listener enumeration
duration or exit status, so the cause remains open.

The runner's one-worker retry passed all 26 tests in 839 ms.
An independent `mise run test:logged -- --name listener-2416 --show-output -- bun --cwd=apps/backend test ./src/core/previews/listener-ownership.test.ts --parallel=1 --only-failures`
also passed all 26 tests with 83 assertions in 891 ms.
`mise run flaky:recurrence -- 4843 --base d25af9262 --registry-ref origin/main`
confirmed the case is open.

## 2026-12-19 · Bun 1.5.0 upgrade review on macOS arm64

On `upgrade-bun-version-6d1df970162d-r1` at `45cd4cd79` (base `e451e8e1e`),
running Bun 1.5.0,
`mise run test:logged -- --name final-default-tests -- mise run test` failed
in one of nine groups. The contention-sensitive workspace group had four
worker slots and reported 970 passed, one failed and three skipped across
37 files in 36.2 s. The backend task within it reported 783 passed, one
failed and three skipped. All other groups passed, including the main
workspace group (49,243 passed).

`LoopbackListenerOwnership on this host > attributes a real :: listener and refuses another environment`
in `apps/backend/src/core/previews/listener-ownership.test.ts:509` received
`unattributed` where it expected `this-environment` after 121.23 ms. This is
the same assertion and the same result as the 2026-12-16 observation, now on
Bun 1.5.0. The log again did not capture the listener enumeration duration or
its exit status.

The runner's one-worker retry of the owning file passed in 1.1 s.
`mise run flaky:recurrence -- 4843 --base e451e8e1e` reported the case open.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| The three `LoopbackListenerOwnership on this host` cases (`::`, `127.0.0.1`, same port) | `apps/backend/src/core/previews/listener-ownership.test.ts` | Own case, open: [10892](../previews-annotations-and-gateway/10892-listener-ownership-macos-attribution.md) |
| `preserves timeout and termination signal as structured failure metadata` | `apps/backend/tests/shell.test.ts` | Passed 5 of 5 under load. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

The other 2 unit test files named here that still exist also ran under load; all
passed every run.

Closed: nothing in this file is left without an owner.
