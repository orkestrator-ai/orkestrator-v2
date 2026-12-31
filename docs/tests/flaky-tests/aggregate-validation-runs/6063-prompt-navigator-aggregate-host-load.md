# Prompt navigator aggregate run: git and timing tests under host load

- **ID:** 6063
- **Status:** resolved
- **Date observed:** 2026-11-05

The default suite on the prompt navigator branch (based on `69a3b4ca5`, a change
confined to `apps/web` and one document) failed tests in three groups after
793.6 seconds. No failing test is in `apps/web` (`@orkestrator/web` reported 0
failures) and none imports the changed files. Each owning file below then passed
rerun alone with one worker.

Original command: `mise run test` (default worker plan).

| Test | File | Aggregate duration | Isolated rerun |
| --- | --- | --- | --- |
| `concurrent create checks the joining policy` | bridges/acp-bridge/src/acp-policy-narrowing.test.ts | 565 ms (expected 201, received 409) | passed, 1.9 s |
| `readiness timeout reaps the child and removes copied credentials` | tests/unit/activity-sweep-bridge.test.ts | 152 ms | passed, 0.4 s |
| `a mirror behind the remote costs only the commits it lacks` | tests/unit/workspace-setup-git-mirror.test.ts | 7.9 s | passed, 11.1 s (file) |
| `an object lost from deep in the history, which only the clone can find` | tests/unit/workspace-setup-git-mirror.test.ts | 7.5 s | passed, as above |
| `the script declares the capability the backend gates the mount on` | tests/unit/workspace-setup-git-mirror.test.ts | 5.2 s | passed, as above |
| `remote admission uses completed sync and leaf copy despite unrelated behind status` | apps/backend/src/core/coordinator/node-tickets.test.ts | 5.4 s | passed, 1.3 s |
| `a downgraded command node hands back deferred notices` | apps/backend/src/core/coordinator/notice-hierarchy.test.ts | 5.4 s | passed, 14.4 s |
| `a restarted follow delivers a distinct second failure and retry/reconciliation do not duplicate it` | apps/backend/src/core/coordinator/pipeline-step-actions.test.ts | 6.4 s | passed, 2.3 s |
| `a branch that took in newer target history is measured from where it now leaves it` | apps/backend/src/core/diff-baseline.test.ts | 5.0 s | passed, 2.4 s (file) |
| `a worker reset or fast-forwarded to a newer target has no changes of its own` | apps/backend/src/core/diff-baseline.test.ts | 5.0 s | passed, as above |

Isolated command form:
`mise run test:logged -- --name <name> -- bun --cwd=<package> test <file> --parallel=1 --only-failures`
(`bun test ./tests/unit/<file>` for root tests).

Hypothesis: contention. Eight of the ten ran for 5 seconds or more against the runner's
5-second default, and these files spawn real Git or child processes. Host load
during the run was
not measured and no stress run was made, so this is unconfirmed.

## Not flakes: failing alone on the same base

These fail in the aggregate run, alone, and on an untouched checkout of
`69a3b4ca5`, so they are not recorded as flakes here and were not caused by this
change:

- `tests/unit/flaky-tests-index.test.ts`: the
  native-agents-and-transcripts index has 58 well-formed rows for 59 case files.
- `tests/claude-state-signal-integration.test.ts`: exits 1 (`hook writers
  serialize counters...` in the aggregate run; already registered).
- `apps/backend/src/core/coordinator/node-coordinator-mail.test.ts`: `falls back
  to the leaf's coordinator when the command node has none for the repository`.
- `packages/protocol/src/node/standalone-service-install.test.ts`: `a release
  without a published lockfile still installs, resolving afresh` (ENOENT on
  `node_modules/leaf/package.json`).

## Flow viewport review validation recurrence — 2026-11-06

Observed on `d81fd21ed` in
`mise run test:logged -- --name review-default-tests -- mise run test`.
This branch changes the shared flow viewport and its renderer tests, plus
qualification documentation; it changes none of this owner's implementation.
The aggregate finished in 1615.7 s. Backend used four isolated workers
(16,358 pass, 134 skip, three failures); root used one worker
(3,674 pass, three failures). Web passed with 13,101 pass and ten skips.
Original evidence is under
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.fvkr6h/`;
the outer wrapper is `orkestrator-test-run.OXNmsh` under the same temporary root.

`activity sweep bridge ownership > readiness timeout reaps the child and removes
copied credentials (ignores TERM: %s)` failed at 132.71 ms: cleanup raised
`kill() failed: EPERM` at line 111. Evidence: `root-and-agent-support-tests.log.gz`.

Unchanged complete owner rerun:

```sh
mise run test:logged -- --name activity-sweep-isolated -- bun test tests/unit/activity-sweep-bridge.test.ts --parallel=1 --only-failures
```

Passed with exit 0 in 0.4 s. Passing output was deleted by the logged
runner, so isolated totals are not inferred. The isolated pass establishes
intermittence, not a cause or a repair. No assertion, timeout or skip changed.

## Legacy host-mount coverage review — 2026-11-06

- **Commit:** `b8ff1848b` (coverage repair `5279014f9`).
- **Original command:** `mise run test:logged -- --name review-default-tests -- mise run test`.
  The backend workspace group used four isolated workers alongside the other
  packages. `a worker reset or fast-forwarded to a newer target has no changes of its own`
  in `apps/backend/src/core/diff-baseline.test.ts` timed out at 5,032.69 ms
  (5,000 ms limit), interrupting a fixture `git fetch origin` with SIGTERM.
- **Aggregate result:** exit 1 after 1,708.7 s. Backend totals are unavailable:
  its group was terminated after 300,000 ms without output. Root reported
  3,746 passed and four failed; desktop reported 1,868 passed, 16 skipped and
  one failed. The backend also reported two other test timeouts.
- **Complete unchanged owner:** `mise run test:logged -- --name review-diff-baseline-owner -- bun test --cwd apps/backend ./src/core/diff-baseline.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures`
  passed with exit 0 in 10.1 s. Passing output was removed, so isolated counts
  are not inferred.
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.YdSBOn/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`;
  outer wrapper: `orkestrator-test-run.GlSHmN/review-default-tests.log.gz`
  under the same temporary root.
- **Disposition:** open recurrence; cause unconfirmed. Neither this owner nor
  its implementation changed in the branch. No assertion, timeout or skip changed.

## Bridge authority review repairs — 2026-11-06

At `451fccdf1`, `mise run test:logged -- --name repair-default -- mise run test`
reported `activity sweep bridge ownership > readiness timeout reaps the child
and removes copied credentials (ignores TERM: %s)` failing after 135.78 ms:
cleanup's process-group signal at line 111 returned `EPERM`. The root group
used one Bun worker. The outer run ended at its 30-minute deadline after an
approximately 23-minute host-lease wait, so final aggregate totals are unknown.

The complete unchanged owner passed alone (exit 0, 1.1 s):

```sh
mise run test:logged -- --name isolate-activity-bridge -- bun test ./tests/unit/activity-sweep-bridge.test.ts --parallel=1 --only-failures
```

Evidence: host temporary artifacts `orkestrator-test-run.HNKlxf/root-and-agent-support-tests.log`
and `orkestrator-test-run.Iu6GYp/repair-default.log.gz`. This confirms
intermittence; the cause remains unconfirmed. No assertion, timeout or skip
changed.

## Environment-deletion follow-up review recurrence — 2026-11-06

Preparation at `228561646` ran `mise run test:logged -- --name
review-default-tests -- mise run test`, with four isolated backend workers.
Both `diff-baseline.test.ts` cases listed above timed out near 5 s
(5,020.67 ms for the first); late Git failures were also reported between tests.
The workspace group ended at its no-progress watchdog, so its complete totals
are unavailable. Original evidence remains in
`.orkestrator/review-artifacts/review-validation-dd80c812-46c6-4f02-b538-897dbf04bdfd/validation-04.stderr.txt`.

At repair commit `b32cfe416`, the unchanged complete owner passed alone:
`mise run test:logged -- --name recorded-baseline-alone -- bun test --cwd
apps/backend ./src/core/diff-baseline.test.ts --parallel=1 --only-failures`
(exit 0, 13.3 s). Passing raw output was deleted; totals are not inferred.
The repair changes deletion-command termination waiting, not baseline selection
or the Git fixture. This establishes intermittence, not an environmental cause
or a fix for the incomplete aggregate. No assertions, skips or timeouts changed.

## Cold realm boot review recurrence — 2026-11-06

Preparation at `04849e759` ran `mise run test:logged -- --name
review-default-tests -- mise run test`. With two workspace workers, `a rebase
excludes imported history and retains the rebased worker commits` in
`apps/backend/src/core/diff-baseline.test.ts` timed out after 5,024.52 ms;
a late `git fetch origin` rejection was reported between tests. The workspace
group then hit its 300,000 ms no-progress watchdog, so complete totals are
unknown. Original evidence remains in
`.orkestrator/review-artifacts/review-validation-13d4da17-25c8-45e9-a2c8-ab247f6cdc2b/validation-04.stderr.txt`
and the original aggregate's compressed workspace log at
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.PzMZwl/`.

The complete unchanged owner passed alone with
`mise run test:logged -- --name address-backend-failure-owner -- bun test --cwd
apps/backend ./src/core/diff-baseline.test.ts --parallel=1 --only-failures`
(exit 0, 2.4 s). Passing raw output was removed. This establishes intermittence,
not the cause of the incomplete aggregate. No assertion, skip or timeout changed.

## CI repair review recurrence — 2026-11-16

Preparation at `79dbb417884a2246ecae665bde6f9a68363abdcb`, based on
`c1fcc573bc079b4d856d53e31c45d5ebf2485d11`, ran
`mise run test:logged -- --name review-default-tests -- mise run test` with
the default worker plan. `activity sweep bridge ownership > readiness timeout
reaps the child and removes copied credentials (ignores TERM: %s)` failed after
141.30 ms when cleanup's process-group signal at line 111 returned `EPERM`.
The root group reported 4,903 passes, 18 failures and 29 skips; workspace
failures were also recorded. The aggregate exited 1 after 579.173 s.

The runner's existing one-worker retry of the complete unchanged owner passed
(exit 0, 255 ms; command form `bun test ./tests/unit/activity-sweep-bridge.test.ts
--parallel=1 --only-failures`). Evidence is retained in
`.orkestrator/review-artifacts/review-validation-c7220a81-1f43-43da-bf9b-cc30bd83501d/validation-04.stderr.txt`
and `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.y1VCrc/rerun-tests-unit-activity-sweep-bridge-test-ts.log.gz`.

`mise run flaky:recurrence -- 6063 --base c1fcc573bc079b4d856d53e31c45d5ebf2485d11`
confirmed the case is open. The recorded failure triage remains `undetermined`
(`dependency-graph-incomplete`): passing alone confirms intermittence, not an
environmental cause or a repair. No assertion, timeout or skip changed.

## Fork-card review repair recurrence — 2026-11-16

Observed on the branch based on `c1fcc573bc079b4d856d53e31c45d5ebf2485d11`,
with repair commit `0967f5b2e`. `mise run flaky:recurrence -- 6063 --base
c1fcc573bc079b4d856d53e31c45d5ebf2485d11` reported this case open and instructed
recording a recurrence. The branch changes Claude fork rehydration and renderer
card lifecycle; neither this test nor `scripts/activity-sweep-bridge.ts` changes.

Command: `ORKESTRATOR_TEST_SKIP_GUARDS=1 mise run test:logged -- --name
fix-default-runtime -- mise run test`. Guards were run separately by the exact
recorded default command, which stopped on the unchanged watcher-test source
guard. Runtime groups were then allowed to execute without that guard.
The root/support group used one worker alongside workspace (six slots), bridges
(two slots), and Codex protocol (one slot).

`activity sweep bridge ownership > readiness timeout reaps the child and removes
copied credentials (ignores TERM: %s)` failed after 183.18 ms: process-group
cleanup at `tests/unit/activity-sweep-bridge.test.ts:111` raised `kill() failed:
EPERM`. Root/support totals: 5,003 passed, 29 skipped, eight failed in 392.21 s;
seven other failures were installer-plan tests returning status 6. Their fixed
script PATH cannot find this Mac's `/opt/homebrew/bin/flock`, so those seven
are not counted as flakes.

The complete unchanged activity-sweep owner then passed alone:
`mise run test:logged -- --name fix-activity-owner -- bun test
./tests/unit/activity-sweep-bridge.test.ts --parallel=1 --only-failures`
(exit 0, 0.6 s). Passing output was deleted; test counts are not inferred.
Evidence directory:
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.0s0ejx/`
(root/support log). This establishes intermittence, not its cause or a repair.
No assertion, skip or timeout changed.

The same runtime aggregate also timed out in the unchanged CLI owner:
`process start reader > reads a real child's start time on this host`,
`packages/cli/tests/client-descriptor-process.test.ts:191`, after 60,002.13 ms
(60,000 ms budget). CLI totals: 546 passed, two skipped, one failed across
42 files in 69.06 s. The workspace ran at concurrency two, with the CLI's
package tests using the runner's isolated worker pool. The full unchanged owner
then passed alone in 0.6 s (exit 0):
`mise run test:logged -- --name fix-cli-process-owner -- bun test --cwd
packages/cli ./tests/client-descriptor-process.test.ts --parallel=1 --only-failures`.
Its aggregate evidence is the workspace log in the same `0s0ejx` directory.
The CLI process reader and test are outside this branch's diff. This is another
intermittent owner in this aggregate observation, with no confirmed cause;
no timeout, skip or assertion changed.

Final runtime result: exit 1 in 1,019.7 s. Web passed 14,952 tests (ten skipped,
zero failed); backend passed 18,577 (206 skipped, one failed). The backend
failure was `LoopbackListenerOwnership on this host > attributes a real
127.0.0.1 listener and refuses another environment` at
`apps/backend/src/core/preview-listener-ownership.test.ts:452`: expected
`other-environment`, received `unchecked` (3,019.68 ms). A manual complete-owner
rerun with one worker also failed, this time on the `::` variant with the same
unchecked attribution (22 passed, one failed, 9.71 s):
`mise run test:logged -- --name fix-listener-owner -- bun test --cwd
apps/backend ./src/core/preview-listener-ownership.test.ts --parallel=1 --only-failures`.
That manual failure is preserved in `orkestrator-test-run.f80QKM` under the
same host temporary root.

The aggregate runner then retried every failed owner by itself. The listener
owner passed in 4.0 s; CLI passed in 1.1 s; activity sweep passed in 939 ms.
Installer-plan still failed in 5.3 s. These retries establish intermittence for
the listener, CLI and activity-sweep owners, without establishing a cause.
The listener test and implementation are unchanged on this branch.
The CLI package used two isolated workers in the original workspace run.

All group evidence is now compressed under `orkestrator-test-run.0s0ejx`:
`workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`,
`root-and-agent-support-tests.log.gz`, and each `rerun-*.log.gz`.
The outer command's failure log is
`orkestrator-test-run.v2cwL4/fix-default-runtime.log.gz`.

## Frame download review preparation — 2026-11-17

Base `fb545b2c486f872806cc6a795885fa38dac3c5f1`; reviewed head `8c922dbc19f1b1307735d01c218f2cff0f368cc1`,
which changes design-download renderer code and neither affected owner.
`mise run flaky:recurrence -- 6063 --base fb545b2c486f872806cc6a795885fa38dac3c5f1` answered `open`.

The captured preparation command `mise run test:logged -- --name review-default-tests -- mise run test`
failed on `activity sweep bridge ownership > readiness timeout reaps the child and removes copied
credentials (ignores TERM: %s)` in `tests/unit/activity-sweep-bridge.test.ts:111`:
cleanup raised `kill() failed: EPERM` after 207.80 ms. Root/support totals were
4,890 passed, 29 skipped and 18 failed across 288 files (348.71 s).
The runner's complete-owner isolated retry passed in 813 ms; its log reports
five passed, zero failed (486 ms of test execution). This records existing evidence, not a new execution.

Evidence: the pinned review package's `validation-04.stderr.txt`, and
`orkestrator-test-run.GH3c7x/{root-and-agent-support-tests,rerun-tests-unit-activity-sweep-bridge-test-ts}.log.gz`
under the host temporary root. No implementation, assertion, timeout or skip changed.
Attribution remains undetermined; the retry proves intermittence, not a fix.

## American English merge validation — 2026-11-18

Observed while merging `0c01e1f008bbdbee8d1c35b007165d4213186cbe` with target
`583da944e454bfd514e7e459f102ff3df67f9b6a`. The recurrence check for that
target classified case 6063 as open. The original command was
`mise run test:logged -- --name merge-default -- mise run test`; the root
group had one worker slot and the workspace group had five.

- `activity sweep bridge ownership > readiness timeout reaps the child and removes copied credentials (ignores TERM: %s)` failed in
  `tests/unit/activity-sweep-bridge.test.ts:111` after 216.73 ms with
  `kill() failed: EPERM`. The root group finished with 4,899 passes, 29
  skips, and 11 failures across 288 files in 707.32 s. The complete file
  passed alone in 0.4 s.
- The same aggregate run observed a separate failure in
  `apps/web/src/components/linear/LinearTicketsView.test.tsx:1919`.
  `LinearTicketsView > board view > a failed move after a successful one puts the card back where the first left it`
  received `undefined` for the card's lane instead of `In Review lane`
  after 842.33 ms. The complete file passed alone in 3.0 s and also passed
  in the focused checks on the incoming target. The cause is unconfirmed.

```sh
mise run test:logged -- --name merge-1d1931cf-activity-alone -- \
  bun test ./tests/unit/activity-sweep-bridge.test.ts --parallel=1 --only-failures
mise run test:logged -- --name merge-1d1931cf-linear-alone -- \
  bun --cwd=apps/web test src/components/linear/LinearTicketsView.test.tsx --parallel=1 --only-failures
```

## Build-pipeline folder move review preparation — 2026-11-20

Preparation at `7540947220583f6d58a0987a021b240e002fae06`, based on
`11fca66ca0e11706aee69cc7ebd848ec10db5755`, ran
`mise run test:logged -- --name review-default-tests -- mise run test`.
The root group used one isolated Bun worker and reported 4,934 passes, 29
skips and 18 failures across 290 files.

`activity sweep bridge ownership > readiness timeout reaps the child and
removes copied credentials (ignores TERM: %s)` failed in
`tests/unit/activity-sweep-bridge.test.ts:111` after 155.35 ms when a
process-group signal returned `EPERM`. The aggregate runner retried the
complete file with one worker (`bun test ./tests/unit/activity-sweep-bridge.test.ts
--parallel=1 --only-failures`), and it passed in 266 ms with five passes.
The root group and isolated retry logs are in
`orkestrator-test-run.fnD5yk` under the host temporary directory.

`mise run flaky:recurrence -- 6063 --base 11fca66ca0e11706aee69cc7ebd848ec10db5755 --registry-ref origin/main`
confirmed the case is open. Preparation triage reported
`undetermined` (`dependency-graph-incomplete`). The cause remains open.

Aggregate group logs are under `orkestrator-test-run.9scwJV` in the host
temporary directory. The observations did not require changes to the
implementation or assertions of either test.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - `a mirror behind the remote costs only the commits it lacks`, `an object
    lost from deep in the history, which only the clone can find`, `the
    script declares the capability the backend gates the mount on`
    (`tests/unit/workspace-setup-git-mirror.test.ts`): fixed by `6302f96c6`
    (#2306) (5.2 to 7.9 s against Bun's 5 s default, no explicit budget,
    2026-11-05); the file's hook timeouts are
    [6081](../environments-and-containers/6081-workspace-git-mirror-setup-deadline.md)
    (resolved).
  - `remote admission uses completed sync and leaf copy despite unrelated
    behind status` (`apps/backend/src/core/coordinator/node-tickets.test.ts`),
    `a downgraded command node hands back deferred notices`
    (`apps/backend/src/core/coordinator/notice-hierarchy.test.ts`) and `a
    restarted follow delivers a distinct second failure and
    retry/reconciliation do not duplicate it`
    (`apps/backend/src/core/coordinator/pipeline-step-actions.test.ts`):
    fixed by `6302f96c6` (5.4 to 6.4 s against the 5 s default, no explicit
    budget, 2026-11-05).
  - `a branch that took in newer target history is measured from where it
    now leaves it`, `a worker reset or fast-forwarded to a newer target has
    no changes of its own` and `a rebase excludes imported history and
    retains the rebased worker commits` (`apps/backend/src/core/diff-baseline.test.ts`):
    fixed by `6302f96c6` (5.0 s against the 5 s default, no explicit budget,
    last observed 2026-11-06); the same commit's progress dots cover the
    backend group's 300 s no-output watchdog kills that followed.
  - Not a flake (failing alone on the same base, or host setup, as the case
    records): `tests/unit/flaky-tests-index.test.ts`,
    `tests/claude-state-signal-integration.test.ts` (also
    [1102](../native-agents-and-transcripts/1102-claude-hook-concurrent-counter-snapshot.md),
    resolved), `node-coordinator-mail.test.ts`,
    `standalone-service-install.test.ts`, and the seven installer-plan tests
    that could not find `/opt/homebrew/bin/flock`.
- **Still uncovered:**
  - `LoopbackListenerOwnership on this host` IPv4 attribution returned
    `unchecked` in the aggregate, and the IPv6 variant returned
    `unchecked` in the manual owner rerun
    (`apps/backend/src/core/previews/listener-ownership.test.ts`). The isolated retry
    passed in 4.0 s. Track running-listener attribution in
    [4843](4843-e8-recorded-backend-failures.md).
  - `activity sweep bridge ownership > readiness timeout reaps the child and
    removes copied credentials (ignores TERM: %s)`
    (`tests/unit/activity-sweep-bridge.test.ts:111`) - last observed
    2026-11-20, process-group cleanup `kill() failed: EPERM` after 132 to 217
    ms (macOS), owner passing alone each time; no owning case.
  - `concurrent create checks the joining policy`
    (`bridges/acp-bridge/src/acp-policy-narrowing.test.ts`) - last observed
    2026-11-05, expected 201 and received 409 (565 ms); no owning case.
  - `process start reader > reads a real child's start time on this host`
    (`packages/cli/tests/client-descriptor-process.test.ts:191`) - last
    observed 2026-11-16, 60,002.13 ms against a 60 s budget; no owning case.
  - `LinearTicketsView > board view > a failed move after a successful one
    puts the card back where the first left it`
    (`apps/web/src/components/linear/LinearTicketsView.test.tsx:1919`) - last
    observed 2026-11-18, card lane `undefined` instead of `In Review lane`
    (842.33 ms); no owning case.
- **Tried:** searched every group index for `activity-sweep-bridge`,
  `acp-policy-narrowing`, `client-descriptor-process`, `LinearTicketsView`,
  `node-tickets`, `notice-hierarchy`, `pipeline-step-actions` and
  `diff-baseline` (no owning row for any). Checked the coordinator,
  diff-baseline and Git mirror owners for explicit budgets at 2026-11-05
  (none). No rerun: the activity-sweep EPERM is a macOS process-group
  result and this host is Linux.
- **Needed:** a listener-attribution owner or fix shared with 4843, and
  owning cases for the activity-sweep EPERM (native-agents-and-transcripts
  or backend-services-and-tooling), ACP
  policy narrowing (agent-bridges), the CLI process-start reader
  (backend-services-and-tooling) and the Linear card rollback (web-ui).
  Then this record can be resolved.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. Listener ownership and Linear rollback passed in
three-worker batches. The CLI child-start selection had no failures. Need macOS
process-group ownership at EPERM and the ACP conflict and rollback event order.
The Linux runs cannot attribute the cleanup denial. ACP transcript and policy
narrowing passed 72/72 at two workers.

## Recurrence (2026-12-19): PR target change review fixes

- **Base:** `e451e8e1ec27002aface14cf3c803503f65e5521`;
  `mise run flaky:recurrence -- 6063 --base e451e8e1ec27002aface14cf3c803503f65e5521`
  reported the case open and asked for this entry.
- **Command:** `mise run test:logged -- --name review-default-tests-rerun -- mise run test`
  at `713d68e82` on macOS, default workers, while a single Playwright spec
  also ran on the host. Every other group passed; the workspace group ran
  569 CLI tests across 50 files.
- **Failure:** `process start reader > reads a real child's start time on this host`
  (`packages/cli/tests/client-descriptor-process.test.ts`) timed out at
  60,001.53 ms; the runner then reported `killed 1 dangling process`.
- **Rerun:** the runner's complete-owner retry passed alone in 213 ms.
- **Status:** stays `open`; the branch changed only pull request viewer
  code, and no CLI code or test changed.

## Recurrence (2026-12-21): More actions menu review fixes

- **Base:** `a9a1a2851e6613c70f0ab706254082b27a2905c5`;
  `mise run flaky:recurrence -- 6063 --base a9a1a2851e6613c70f0ab706254082b27a2905c5`
  reported the case open and asked for this entry.
- **Command:** `mise run test:logged -- --name review-default-tests -- mise run test`
  at `2d5fffb61` on macOS, default workers. Every other group passed; the
  contention-sensitive root node-only group reported 111 passes and 1 failure
  across 5 files.
- **Failure:** `activity sweep bridge ownership > readiness timeout reaps the
  child and removes copied credentials (ignores TERM: true)`
  (`tests/unit/activity-sweep-bridge.test.ts:111`) failed at 130.33 ms when
  `process.kill(-child.pid, "SIGKILL")` returned `EPERM`.
- **Rerun:** the runner's complete-owner retry passed alone with five passes
  in 102 ms. Logs are under `orkestrator-test-run.2T5QZ1` in the host
  temporary directory.
- **Status:** stays `open`; the branch changed only the pull request header
  menu and its browser test, and no activity-sweep code or test changed.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `attributes a real … listener and refuses another environment` | `apps/backend/src/core/previews/listener-ownership.test.ts` | Own case, open: [10892](../previews-annotations-and-gateway/10892-listener-ownership-macos-attribution.md) |
| `readiness timeout reaps the child and removes copied credentials…` | `tests/unit/activity-sweep-bridge.test.ts` | Fixed: [10881](../agent-bridges/10881-activity-sweep-signal-code-before-exit.md) |
| `concurrent create checks the joining policy` | `bridges/acp-bridge/src/acp-policy-narrowing.test.ts` | Passed 4 of 4 under load. |
| `reads a real child's start time on this host` | `packages/cli/tests/client-descriptor-process.test.ts` | Own case, open: [10900](../backend-services-and-tooling/10900-cli-child-start-time-macos-60-seconds.md) |
| `a failed move after a successful one puts the card back where the first left it` | `apps/web/src/components/linear/LinearTicketsView.test.tsx` | Passed 5 of 5 under load. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

The other 10 unit test files named here that still exist also ran under load;
all passed every run.

Closed: nothing in this file is left without an owner.
