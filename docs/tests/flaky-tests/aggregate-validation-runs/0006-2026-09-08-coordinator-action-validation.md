# 2026-09-08 coordinator action validation

- **ID:** 0006
- **Status:** resolved
- **Original command:** `bun run test:logged -- --name composite-full-suite -- bun run test`
  with the default eight-worker aggregate budget (four root workers, two bridge
  workers, two workspace workers). The root group reported 4068 pass, 3 skip,
  5 fail in 127.37s. Two failures were a new import cycle corrected in this
  change; one was a pre-existing unbounded DOM assertion corrected in this
  change. Those three are deterministic defects, not flakes.
- **`Electron backend command registry > rejects a local HEAD that git did not
  report as a commit sha`**, `apps/backend/tests/commands-environment.test.ts`:
  fixture `git commit -m base` exited with `signal: SIGKILL`, no output, with
  the case reported at 77.46ms. No cause established; this is not evidence that
  the command's Git validation failed.
- **`remote gateway > closes an established event stream when its agent-test
  session expires`**, `apps/backend/tests/gateway-auth.test.ts`: the harness
  received the connected frame but could no longer find its registered client
  (`Gateway did not register the event-stream client`, 48.73ms). Early session
  expiry under aggregate scheduling is a hypothesis, not a confirmed cause.
- **Isolated reruns:** both passed with exit 0 using
  `bun run test:logged -- --name composite-root-git-isolated -- bun test ./apps/backend/tests/commands-environment.test.ts --parallel=2 --only-failures`
  (1.1s) and
  `bun run test:logged -- --name composite-root-gateway-isolated -- bun test ./apps/backend/tests/gateway-auth.test.ts --parallel=2 --only-failures`
  (0.8s).
- **Failure evidence:** `/tmp/orkestrator-test-run.p4oV62/summary.json` and
  `/tmp/orkestrator-test-run.p4oV62/root-and-agent-support-tests.log.gz`.
- **2026-09-21 fixture correction:** the event-stream case now establishes the
  real loopback connection while the session has its normal lifetime, captures
  the production expiry callback, then expires the credential and invokes that
  callback. This removes the 40 ms connection/expiry race while retaining the
  client-abort and server-client-map assertions. The broader case remains open
  until the registry's normal aggregate recurrence criteria are satisfied.

### Subsequent aggregate timeout cluster

- **Status:** open; all owning files passed when run serially in isolation.
- **Original command:** `bun run test:logged -- --name composite-full-suite-final -- bun run test`,
  same default eight-worker configuration. Root: 4068 pass / 3 skip / 5 fail
  (293.64s); backend: 2751 pass / 3 fail (335.43s); bridges: 3423 pass /
  16 skip / 1 fail (298.31s). Protocol passed; Turbo stopped before finishing
  the remaining workspace tasks after the backend failure.
- **Failures:**

| Owning file | Exact test name | Failure / duration |
| --- | --- | --- |
| `tests/unit/pi-bridge-vendor.test.ts` | Pi bridge runtime vendoring > loads Pi's undeclared server import from the staged runtime closure | 30,000ms timeout / 30,004.20ms |
| `apps/backend/tests/commands-integration.test.ts` | Electron backend command registry > persists safe cleanup failure details and permits a backend deletion retry | 5,000ms timeout / 6,722.09ms |
| `apps/backend/tests/commands-registry-pr.test.ts` | Electron backend command registry > persists merge cleanup intent before dispatch and completes local cleanup in the backend | 5,000ms timeout / 7,295.39ms |
| `apps/backend/tests/commands-registry-pr.test.ts` | Electron backend command registry > continues confirmed cleanup when persisting merged PR state fails once | 5,000ms timeout / 6,423.57ms |
| `apps/backend/tests/commands-io-coverage.test.ts` | backend command I/O coverage > reports the HEAD and uncommitted paths of a local environment worktree | 5,000ms timeout / 5,001.20ms |
| `apps/backend/src/core/commands/state-sync.test.ts` | initial prompt attachment command > accepts twenty attachments and rejects the twenty-first | 5,000ms timeout / 5,002.65ms |
| `apps/backend/src/core/commands/state-sync.test.ts` | initial prompt attachment command > allocates a safe unique name for every hostile or colliding attachment name | 5,000ms timeout / 5,003.55ms |
| `apps/backend/src/core/coordinator/service.test.ts` | project coordinator > retention never removes an open conversation | 5,000ms timeout / 5,250.71ms |
| `bridges/acp-bridge/src/acp-http.test.ts` | ACP bridge > reaps a session process when the creating HTTP client disconnects | Timed out waiting for ACP state: empty string / 5,644.46ms |

- **Isolated reruns:** exit 0 for all three logged commands below. Each used
  one worker, so owning files ran separately, with no concurrent file pool:
  - `bun run test:logged -- --name composite-timeout-owners -- bun test ./tests/unit/pi-bridge-vendor.test.ts ./apps/backend/tests/commands-integration.test.ts ./apps/backend/tests/commands-registry-pr.test.ts ./apps/backend/tests/commands-io-coverage.test.ts --parallel=1 --only-failures` (37.8s).
  - `bun run test:logged -- --name composite-backend-timeout-owners -- bun test --cwd apps/backend src/core/commands/state-sync.test.ts src/core/coordinator-service.test.ts --parallel=1 --only-failures` (17.6s).
  - `bun run test:logged -- --name composite-acp-timeout-owner -- bun test ./bridges/acp-bridge/src/acp-http.test.ts --parallel=1 --only-failures` (10.1s).
- **Evidence:** `/tmp/orkestrator-test-run.Cun1t8/summary.json` and its compressed
  group logs. Host contention is a hypothesis supported by broad elapsed-time
  inflation and clean serial reruns, not an established root cause. No budgets
  or assertions were loosened.
- **Recurrence:** `bun run test:logged -- --name composite-complete-suite -- bun run test`
  passed root, bridges and protocol; backend reported 2753 pass / 1 fail /
  1 error (174.48s). The twenty-attachment case timed out at 5,000.22ms; its
  outstanding promise then rejected after fixture cleanup. Evidence:
  `/tmp/orkestrator-test-run.VvdzNy/summary.json`. This is the same timeout,
  not another new product failure.
- **Complete reduced-worker run:**
  `bun run test:logged -- --name composite-suite-four-workers -- bun -e 'await import("./scripts/test-all.ts").then(({ main }) => main({ cores: 4 }))'`
  passed every group (684.1s). This uses the runner's existing four-worker plan:
  one root worker, two bridge workers, one workspace worker, with one workspace
  package at a time. No test exclusion, assertion, or timeout changed. The
  aggregate-only timeout remains open; a green reduced-worker run does not
  establish its root cause.

## Gateway-auth part resolved, 2026-10-25

- **Disposition:** the `remote gateway > closes an established event stream
  when its agent-test session expires` part is resolved by the 2026-09-21
  fixture correction above. It has not recurred since: no registry case names
  it, and none of the 44 failing `main` CI runs from 2026-10-23 to 2026-10-25
  (logs searched for the test name and `did not register the event-stream
  client`) failed it.
- **Stress:** `bun test --preload ../../tests/setup-node.ts ./tests/gateway-auth.test.ts`
  from `apps/backend` passed 10 of 10 runs (35 pass each) at load average
  about 45 on 2026-10-25.
- The rest of this case (the 2026-09-08 aggregate timeout cluster) stays open.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - `remote gateway > closes an established event stream when its agent-test
    session expires` (`apps/backend/tests/gateway-auth.test.ts`): fixed by the
    2026-09-21 fixture correction above, recorded resolved in this case on
    2026-10-25 (`182a40315`, #1265).
  - `Pi bridge runtime vendoring > loads Pi's undeclared server import from
    the staged runtime closure` (`tests/unit/pi-bridge-vendor.test.ts`, now
    `loads Pi's supported SDK from the staged runtime closure`):
    [0178](../agent-bridges/0178-pi-vendor-runtime-aggregate-timeout.md)
    (resolved).
  - `persists safe cleanup failure details and permits a backend deletion
    retry` (`apps/backend/tests/commands-integration.test.ts`):
    [0211](../environments-and-containers/0211-cleanup-retry-aggregate-timeout.md)
    (resolved).
  - `persists merge cleanup intent before dispatch and completes local cleanup
    in the backend` and `continues confirmed cleanup when persisting merged PR
    state fails once` (`apps/backend/tests/commands-registry-pr.test.ts`),
    `reports the HEAD and uncommitted paths of a local environment worktree`
    (`apps/backend/tests/commands-io-coverage.test.ts`) and `allocates a safe unique name
    for every hostile or colliding attachment name`
    (`apps/backend/src/core/commands/state-sync.test.ts`): fixed by
    `6302f96c6` (Bun 5 s default deadlines, all observed before 2026-11-16).
  - `accepts twenty attachments and rejects the twenty-first`
    (`apps/backend/src/core/commands/state-sync.test.ts`): the 2026-09-08
    observation hit the 5 s default. Since `7629a7905` this test uses its
    explicit 10 s budget, as recorded in
    [0005](0005-2026-09-08-review-validation-preparation.md).
  - `project coordinator > retention never removes an open conversation`
    (`apps/backend/src/core/coordinator/service.test.ts`):
    [0266](../coordinator-and-multi-review/0266-coordinator-retention-open-conversation-timeout.md)
    (resolved).
  - `ACP bridge > reaps a session process when the creating HTTP client
    disconnects` (`bridges/acp-bridge/src/acp-http.test.ts`):
    [0034](../agent-bridges/0034-acp-bridge-reaps-a-session-process-when-the-crea.md)
    (resolved).
  - The import-cycle and unbounded DOM assertion failures: not a flake
    (deterministic defects corrected in the 2026-09-08 change).
- **Still uncovered:**
  - `Electron backend command registry > rejects a local HEAD that git did not
    report as a commit sha` (`apps/backend/tests/commands-environment.test.ts`)
    - last observed 2026-09-08, fixture `git commit -m base` killed by SIGKILL
    with no output at 77 ms (not a deadline); no owning case.
- **Tried:** searched every group index for `commands-environment`, the test
  name and `SIGKILL`; no matching case. Reran the owner alone on `922113751`
  with `NODE_ENV=test mise run test:files --
  ./apps/backend/tests/commands-environment.test.ts`: 7 pass, 0 fail.
- **Needed:** an owning case in environments-and-containers for the fixture
  SIGKILL (ideally with the sender identified) when it recurs, or a fix for
  it; this case can then close.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. The commands-environment owner passed in a six-file
backend run with three workers. The original 77 ms Git SIGKILL precedes the
deadline. Identifying the sender needs process or host kill records from a failing
run.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `rejects a local HEAD that git did not report as a commit sha` | `apps/backend/tests/commands-environment.test.ts` | Passed 5 of 5 under load. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

The other 8 unit test files named here that still exist also ran under load; 6
passed every run.

- `state-sync.test.ts`: fixed,
  [10882](../backend-services-and-tooling/10882-fixed-limits-shorter-than-the-work.md).
- `commands-integration.test.ts`: own case, recurred and fixed again,
  [2404](../backend-services-and-tooling/2404-files-panel-scan-under-load.md).

Closed: nothing in this file is left without an owner.
