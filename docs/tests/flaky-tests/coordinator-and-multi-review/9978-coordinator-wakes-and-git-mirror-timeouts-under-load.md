# Coordinator wake and git-mirror tests time out at 5 s under host load

- **ID:** 9978
- **Status:** resolved
- **Date observed:** 2026-11-11
- **Base:** `498b68766f5c9f357a3a86782406d1e9e0977559`.
- **Observed head:** `4d294fd07` on branch
  `preview-service-discovery-6ba3314b7f90-r1`. The branch changes only
  documentation, the headless Electron spec list and its unit test, and
  comments in two preview test files; it touches none of the owning files or
  anything they import.
- **Files and tests (one aggregate run, 11 failures, each at the 5,000 ms
  default timeout):**
  - `apps/backend/src/core/coordinator/pr-remote.test.ts`: `a remote worker's
    conflicts get one Resolve tab, and its PR is followed through the node link`
  - `apps/backend/src/core/coordinator/status-wakes-pr.test.ts`: six cases of
    `pull request status wakes > …`, including `a PR wakes once per state
    change until merge (hidden: %s)` (twice)
  - `apps/backend/src/core/coordinator/worker-outcomes.test.ts`: `worker
    outcome wakes > Merge and Cleanup on a pipeline's worker is one notice
    naming both`, `worker outcome wakes > first observation reports an
    immediate closed outcome`
  - `apps/backend/tests/project-git-mirror-create.test.ts`: `mirror mount
    respects policy 2 port semantics`, `mirror mount respects policy 3 port
    semantics`
- **Original command:**
  `ORKESTRATOR_TEST_SKIP_GUARDS=1 mise run test:logged -- --name review-default-tests-rerun -- mise run test`
  on Linux x86_64 (Bun 1.4.4). The guard stage was skipped because of an
  unrelated baseline finding in `ServiceBrowserTab.test.tsx`. Backend group:
  18,358 pass, 11 fail, 18,519 tests across 1,276 files (187.0 s). Every
  other group passed. Another worktree held an exclusive scheduler resource
  (8/16 slots reserved) during the run, and the runner's own rerun of
  `coordinator-pr-remote.test.ts` waited for capacity and then hit its 600 s
  budget with no verdict.
- **Isolated reruns:**
  `mise run test:logged -- --name rerun-<file> -- bun --cwd=apps/backend test <path> --parallel=1 --only-failures`
  - `coordinator-pr-remote`: passed (2.6 s)
  - `coordinator-worker-outcomes`: passed (5.3 s)
  - `project-git-mirror-create`: passed (4.4 s)
  - `coordinator-status-wakes-pr`: the first solo run failed one case (`a PR
    wakes once per state change until merge (hidden: %s)`, 5,004 ms timeout;
    15 pass, 1 fail, 23.7 s). A second solo run passed all 16 (12.2 s).
- **Evidence:** `orkestrator-test-run.bI5w1R/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
  and `orkestrator-test-run.shMMP5/rerun-coordinator-status-wakes-pr.log.gz`
  under the host temporary directory.

## Observations

The failing solo run of `coordinator-status-wakes-pr` logged
`[coordinator] wake.worker-outcomes-failed` with a `TypeError`:
`this.host.storage.coordinators.updateCoordinatorWorkflowAssociations is not
a function`, from `reconcile` in `coordinator-worker-outcomes.ts:260`. The
aggregate backend log has the same line once. The production storage area
defines the method (`storage-coordinators.ts`), so the host that test builds
appears to hand the reconciler a storage object without it on some path.
Whether that error is what leaves the awaited wake unsent, or just
accompanies a slow run, is not established.

## Hypothesis

These tests await a wake or mount driven by real timers and background
reconcile loops, and the 5 s default leaves little margin on a loaded host.
The `TypeError` above may be a second cause for the status-wakes case: if a
reconcile pass throws on a storage fake missing the method, the wake that pass
would have sent depends on a later pass arriving within the budget. Per the
testing guide, reproduce first (for example by stressing the file with
`--rerun-each` under CPU load, and by checking which storage the test's host
passes to the worker-outcome reconciler) before changing a budget or the
fixture.

## Recurrence — 2026-11-11 (backend domain restructure review repairs)

Observed 2026-11-11 on `backend-domain-restructure-13639d788e59-r1` at
`98f77e1d0`, base `14df965440e658e09a7b3ce03530bc1781ac2b01`
(`mise run flaky:recurrence -- 9978 --base 14df96544` answered "open. Record
the failure as a recurrence"). The branch fixes `scripts/move-backend-modules.ts`
and moves the `core/web-annotation-*` modules into `core/web-annotations/`;
none of the four owning files imports a web-annotation module directly.

- **Command:** `mise run test:logged -- --name review-default-tests-rerun -- mise run test`
  (Linux x86_64, Bun 1.4.4). Another worktree held an exclusive scheduler
  resource and the host reported 14 to 16 of 16 slots reserved; the 15-minute
  load average was about 45 on 16 cores when the run ended.
- **Failure:** 21 backend cases, each at the 5,000 ms default timeout:
  `coordinator-status-wakes-pr.test.ts` 11, `coordinator-worker-outcomes.test.ts` 7,
  `project-git-mirror-create.test.ts` 2 (`mirror mount respects policy 2/3
  port semantics`), `coordinator-pr-remote.test.ts` 1. The
  `updateCoordinatorWorkflowAssociations is not a function` line appeared once
  in the backend log again.
- **Suite counts:** backend 18,552 pass, 153 skip, 21 fail, 2 errors (18,726
  tests across 1,291 files, 404.9 s). The root, bridge and lockfile groups
  passed. The runner's own solo rerun of `coordinator-status-wakes-pr` waited
  435 s for capacity and was cut off by the 1,800 s group deadline.
- **Isolated reruns** (`NODE_ENV=test bun test --preload ../../tests/setup-node.ts <path> --parallel=1`
  from `apps/backend`, through `test:logged`): all four passed
  (`coordinator-pr-remote` 3.4 s, `coordinator-status-wakes-pr` 9.4 s,
  `coordinator-worker-outcomes` 2.9 s, `project-git-mirror-create` 1.0 s).

Status stays open; no assertion, timeout or skip changed.

## Recurrence — 2026-11-11 (terminal visible-text review repairs)

- **Base:** `14df965440e658e09a7b3ce03530bc1781ac2b01`; `mise run flaky:recurrence 9978 --base 14df96544…` answered `open`.
- **Observed head:** `terminal-event-reproduction-58a6a9a0fc85-r1` at
  `e4777ac3a`. The branch changes only documentation, two agent-testing
  Electron specs, the headless Electron spec list and its unit test; it
  touches none of the owning files or anything they import.
- **Command:** `env -u NODE_ENV mise run test:logged -- --name review-default-tests-rerun2 -- mise run test`
  on Linux host B (Linux x86_64, 16 cores), with the browser suite running
  alongside it and a host load average of 35 to 67.
- **Failure:** 21 backend cases in the same four files, among them `pull
  request status wakes > a PR wakes once per state change until merge
  (hidden: %s)` at 5,007 ms, plus `a queued Resolve remains pending beyond the
  start grace` and `released outcome owner does not suppress a returned
  worker's merge notice`. The backend log has the same
  `updateCoordinatorWorkflowAssociations is not a function` reconcile error.
- **Suite counts:** backend 18,552 pass and 21 fail; CLI 516 pass and 1 fail
  ([9982](../backend-services-and-tooling/9982-scenario-provider-homes-mise-warning-under-load.md));
  web 14,569 pass and 10 fail ([9932](../native-agents-and-transcripts/9932-virtuoso-cancellation-fake-clock-timer-count.md)).
  The root, bridge, guard and lockfile groups passed.
- **Isolated rerun:** the runner's own reruns of all four files reported
  `FAILED ALONE` while the host was still loaded. A later
  `bun test --preload ../../tests/setup-node.ts` run of the four files from
  `apps/backend` (`--parallel=2`) passed (7.9 s) at a load average of about 35
  and falling.

## Recurrence — 2026-11-11 (Effect adoption follow-ups review repairs)

Observed 2026-11-11 on `adoption-follow-ups-0b2001052718-r1` at `da475cb5e`,
base commit `14df965440e658e09a7b3ce03530bc1781ac2b01`
(`mise run flaky:recurrence -- 9978 --base 14df96544` answered "open. Record
the failure as a recurrence"). The branch changes only `apps/backend` MCP
evidence, provider-read and transcript-artifact code, their tests and docs;
it does not touch the coordinator wake or git-mirror code.

- **Command:** `mise run test:logged -- --name address-default-tests -- mise run test`
  (default suite at its default worker counts) on Linux x86_64, 16 cores, host
  load average about 60.
- **Suite counts:** backend 18,578 passed and 3 failed (flakes 9963 and 9978);
  web 14,572 passed and 7 failed (flake 9932); protocol, desktop, web-public,
  toolchain, CLI, root, bridge and lockfile groups passed.
- **Failure:** two cases timed out at the 5 s default:
  `pull request status wakes > a PR wakes once per state change until merge (hidden: %s)`
  (5,002 ms, `coordinator-status-wakes-pr.test.ts`) and
  `mirror mount respects policy 2 port semantics` (5,001 ms,
  `tests/project-git-mirror-create.test.ts`).
- **Isolated rerun:** the aggregate runner's rerun of
  `coordinator-status-wakes-pr.test.ts` waited for host capacity and ended
  INCOMPLETE at its 600 s budget with no verdict; `project-git-mirror-create`
  was not rerun. A manual
  `mise run test:logged -- --name rerun-backend-alone -- bun --cwd=apps/backend test ./src/core/coordinator-status-wakes-pr.test.ts ./tests/project-git-mirror-create.test.ts ./tests/container-rootless-host-ports-create.test.ts`
  passed both owners (19.4 s).

Status stays open; no assertion, timeout or skip changed.

## Client-outage restart review — 2026-11-11

Preparation for `linux-host-b-restart-failure-b5978072af7f-r1` (base
`963ffa6ab`, validated at `e7e25352f`) ran
`mise run test:logged -- --name review-default-tests -- mise run test`.

- **Failure:** one backend case, `pull request status wakes > a review joining
  a create_pr follow is found by its own request; one of them reports`, timed
  out at 5,001.53 ms. The log has the same
  `updateCoordinatorWorkflowAssociations is not a function` reconcile error.
  The branch changes no backend code. `mise run flaky:recurrence -- 9978 --base 963ffa6ab`
  answered "open. Record the failure as a recurrence".
- **Evidence:** `validation-04.stderr.txt` under `.orkestrator/review-artifacts/review-validation-63babffd-7be4-45f4-9eba-00d573593669/`.
- **Isolated rerun:** `mise run test:logged -- --name pr-wakes-alone -- bun test --cwd apps/backend src/core/coordinator-status-wakes-pr.test.ts --only-failures`
  passed (7.3 s).

Status stayed open; no assertion, timeout or skip changed. This run predates the resolution below (its base, `963ffa6ab`, lacks the fix).

## Resolution (2026-11-11)

Base commit `51456e887bcbb9b8389b67df257decf1ba13aa2f`.

- **Root cause:** the tests were waiting on GitHub, not on the CPU. Every
  pull-request notice the coordinator sends builds its card through
  `CoordinatorStatusWakes.deliver` (`coordinator-status-wakes.ts`), which
  awaits `options.pullRequestMetadata(prUrl)`. `MailWorld`
  (`agent-mail-world-test-support.ts`) passed no such option, so
  `CoordinatorService` fell back to `pullRequestWatches.metadata`, which ran
  the host's real `gh auth token --hostname github.com`
  (`github-credentials.ts`) and then a real
  `GET https://api.github.com/repos/<owner>/<repo>/pulls/<n>`
  (`github-pull-requests.ts`), inside the serialized status-wake pass the test
  awaits. A spy preload counted 32 `gh` spawns and 32 GitHub requests in
  `coordinator-status-wakes-pr.test.ts`, 8 and 8 in
  `coordinator-worker-outcomes.test.ts`, and 2 and 2 in
  `coordinator-pr-remote.test.ts`. Each GitHub request took 250 to 730 ms and
  each `gh` spawn 70 to 330 ms, even with no artificial load. `a PR wakes once
  per state change until merge` sends five notices, so about 3.5 of its 4.2 s
  went to GitHub; a loaded host or a slow network pushed it past 5 s.
  `tests/project-git-mirror-create.test.ts` had the same problem in another
  place. Its two network-policy 2 and 3 cases, the only ones recorded as
  failing, create restricted containers, and `createDockerContainer` then
  calls `githubRangesSeed`. With no seed in the fresh data directory, that
  fetches `https://api.github.com/meta` with a 15 s abort. Policy 1 and the
  full-network cases never fetch, and they never failed. Sibling suites
  (`container-rootless-host-ports-create`,
  `container-data-directory-reach`) already seed `github-ranges.txt` for this
  reason.

  The `updateCoordinatorWorkflowAssociations is not a function` line is a
  separate fault, and it does not cause any of the timeouts. The `followed-worker
  filter` test builds `CoordinatorStatusWakes` over a hand-written storage fake
  without that method, so the sweep's last step,
  `CoordinatorWorkerOutcomes.reconcile`, threw on its empty batched write and
  `reconcilePass` logged `wake.worker-outcomes-failed`. That test awaits no
  wake (it checks the follow filter), so it passed every time. It logged once
  per run of the file, which is why each failing log had one copy.
- **Fix:** `MailWorld` now passes `offlinePullRequestMetadata` as the
  status-wake `pullRequestMetadata` default, unless a test gives its own. It
  returns what production returns on a host without a GitHub credential: the
  URL and number, with no title. No assertion changed: GitHub answers 404 for
  these fixture repositories, so no title was ever read before either.
  `createCommand` in `tests/project-git-mirror-create.test.ts` now writes a
  fresh `github-ranges.txt` seed (`formatGithubRangesSeed`) before
  `createDockerContainer`, so restricted creates read it and never fetch. The
  `followed-worker filter` fake gains
  `updateCoordinatorWorkflowAssociations: async () => undefined`. No timeout,
  retry, skip or assertion changed. With the spy preload, the four files now
  make no `gh` spawns and no GitHub requests, and the `is not a function` line
  is gone. All four files together take 14 s instead of about 36 s.
- **Reproduced:** yes, with an injected delay on the side that has to lose. A
  preload that delays every `api.github.com` fetch by 1 s
  (`bun test --cwd apps/backend --preload ../../tests/setup-node.ts --preload <slow-github.ts> <the four files> --parallel=1`,
  through `test:logged`) failed 4 of 51 on unchanged code. The failures were
  `a PR wakes once per state change until merge (hidden: %s)` (both, 5,009 and
  5,004 ms), `a state that recurs after a fix wakes again…` (5,006 ms) and `a
  follow that already ended still records the merge…` (5,005 ms). Mirror
  policies 2 and 3 grew from about 0.5 s to 1.71 and 1.47 s while policy 1
  stayed at 0.42 s. After the fix, the same command passed 51 of 51; the
  slowest case took 1.02 s and policies 2 and 3 took 0.58 and 0.53 s. On this
  macOS host (18 cores, unpinned burners, host load 50 to 180 from other
  worktrees), CPU contention alone did not cross 5 s. Before the fix,
  `mise run test:logged -- --name f9978-repro-before -- bun scripts/test-under-contention.ts --burners 100 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts <the four files> --parallel=1 --rerun-each=5`
  passed 255 of 255 in 228 s, but the recorded case's worst time was 4.22 s
  (mean 3.73 s), only 0.8 s inside the budget. After the fix, the same command
  passed 255 of 255 in 91 s, with a worst time of 0.56 s (mean 0.35 s).
- **Stress:** the same contention command with `--rerun-each=20`
  (`f9978-stress-after`) passed 1,020 of 1,020 in 322 s. The slowest case took
  1.51 s, the recorded case at most 0.76 s, and mirror policies 2 and 3 at most
  0.79 and 0.93 s. All 39 backend test files that use `MailWorld` passed
  (`--parallel=4`), and the backend typecheck passed.
- **Left as is:** each `MailWorld` still runs production's
  `git rev-parse --show-toplevel` once or twice (`resolveProjectGitRoot` on the
  coordinator path; 82 cheap spawns across the four files). Each mirror case
  still runs about nine fake-`docker` shell scripts, because that file reads the
  `docker create` the backend actually issues. Neither appeared in any failure;
  in the stress run the slowest of those cases stayed under 1.3 s.

