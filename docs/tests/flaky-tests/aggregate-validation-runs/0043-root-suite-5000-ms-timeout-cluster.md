# Root-suite 5000 ms timeout cluster (`tests/unit/electron/`, `tests/unit/test-diagnostic-bounds.test.ts`)

- **ID:** 0043
- **Status:** resolved
Three tests failed together in one root-suite run, and three further runs each
failed a different subset. They are recorded as one entry because the evidence
points at a single shared cause — starvation against a fixed 5000 ms deadline —
rather than independent defects. Every owning file passes alone, and the failing
set is not stable between runs, which is the signature this registry already
records for the `tmux-backend.test.ts` and `standalone.test.ts` clusters below.

- **Historical disposition:** resolved in the 2026-08-27 sweep; reopened for the 2026-10-24 diagnostics recurrence.
- **Date observed:** 2026-08-17
- **Original command:** `bun run test:logged -- --name root-tests -- bun test ./tests --parallel=4`
- **Worker configuration:** `--parallel=4` (which implies `--isolate`). Run concurrently with a second `bun test --test-worker` fleet from another worktree on the same host; load average during the run was 18.67 / 27.53 / 21.07.
- **Suite counts:** 3,733 passed, 1 skipped, 3 failed, 2 non-fatal between-test errors; 179 files in 341.4 s (exit 1).
- **Failures:**
  - `remote gateway > keeps a slow but progressing proxy body alive past the idle timeout` (`apps/backend/tests/gateway-proxy.test.ts:674`) — `expect(received).toBe(expected)`, expected `200`, received `502`.
  - `remote gateway > serializes invoke results once and keeps command metrics private and bounded` (`apps/backend/tests/gateway-support-extra.test.ts`) — timed out after 5000 ms (5034.33 ms), with an unhandled `ECONNREFUSED` between tests.
  - `Electron backend command registry > clears a stale failure only once the stop has actually committed` (`apps/backend/tests/commands-registry-environments.test.ts:3892`) — expected a promise that resolves, received one that rejected; timed out after 5000 ms (5002.20 ms).
- **Isolated reruns:** `bun test apps/backend/tests/gateway-proxy.test.ts` → passed, exit 0, 1.7 s. `bun test apps/backend/tests/gateway-support-extra.test.ts` → passed, exit 0, 2.1 s. `bun test apps/backend/tests/commands-registry-environments.test.ts` → also failed alone, but on **two different tests** than the aggregate run; all three originally-failing tests passed when selected individually with `-t`.
- **Recurrence (2026-08-17, same day):** Three further `bun test ./tests --parallel=4` runs on an otherwise idle host, each failing a **different** subset of 5000 ms-deadline tests:
  - Run 1 — none of this cluster failed.
  - Run 2 — `remote gateway > serializes invoke results once and keeps command metrics private and bounded` (5059.89 ms). 3,741 passed, 1 skipped, 1 failed, 179 files, 244.2 s. Isolated rerun of `gateway-support-extra.test.ts` → 23 passed, 0 failed, in **1.03 s**.
  - Run 3 — `bounded test diagnostics > never passes a DOM-producing query result directly to toBeNull` (`tests/unit/test-diagnostic-bounds.test.ts`, 5011.17 ms) and `Electron backend command registry > rejects malformed container status framing and invalid encoded sections` (`apps/backend/tests/commands-registry-environments.test.ts`, 5006.02 ms). 3,740 passed, 1 skipped, 2 failed, 361.4 s. Both owning files passed alone: 12 passed in 2.18 s, and 114 passed in 43.40 s.
- **Recurrence (2026-08-17, `claude-task-layout`):** one further occurrence of the same 5000 ms-deadline cluster, in the full four-group `scripts/test-all.ts` run rather than the root group alone: `Electron backend command registry > rejects malformed container status framing and invalid encoded sections` (`commands-registry-terminal.test.ts`, 5018.26 ms), alongside `scripts/test-all.ts > the non-iOS groups run concurrently, not one after another` (1008.70 ms) — see that test's own entry. The run took 229.6 s against ~137 s for the same command minutes earlier on the same tree, so the host was materially slower; both owning files passed alone immediately afterwards (64 passed and 32 passed, exit 0). No new evidence about mechanism, and the change under review touched only transcript settle positions in `apps/web`, `apps/backend/src/core/http-bridge/provider.ts`, `bridges/claude-bridge` message normalization and the protocol summary — none of which these files load.
- **Recurrence (2026-08-27):**
  `bun run test:logged -- --name root-tests -- bun test ./tests --parallel=4 --only-failures`
  reported 3,845 passed, one skipped, two failed, and two associated errors
  across 185 files in 237.76 s. `verifies a PR against the trusted project and
  environment branches` timed out at 5,021.86 ms, and `falls back to the parent
  directory when Linux FileManager1 fails` timed out at 5,001.17 ms. Their
  combined isolated rerun passed 117 tests in 14.23 s.
- **Widened scope:** run 3 shows the cluster is not confined to the gateway and command-registry files. `test-diagnostic-bounds.test.ts` walks every test file in the repository and needs 2.18 s even alone, so it sits close to the 5000 ms deadline before any contention is added; it is the clearest example of a deadline that is too tight for the work rather than a test that hangs. A test needing 1–2 s alone but exceeding 5 s under `--parallel=4` is being starved.
- **Hypothesis:** All three are fixed-deadline (5000 ms) assertions in files that spawn child processes and bind loopback ports. Under the observed load they lose the CPU long enough to cross the deadline, and the gateway proxy's `502` is the same starvation surfacing as an upstream connect failure rather than a timeout. The `commands-registry-environments.test.ts` file failing on a *different* pair of tests in isolation is the strongest evidence that the deadline, not any one test's logic, is what is being hit. A fix should replace the fixed deadlines in these three files with progress-based waits, or raise them proportionally to detected host load; do not simply widen the constant, which moves the threshold without removing the race.
- **Not attributable to the change under review:** the diff that surfaced this (`packages/protocol/src/action-defaults.ts` and the settings/toolbar wiring) touches none of these files or the code they exercise.
- **Recurrence (2026-08-27, `update-environment-modal`):** six of this cluster failed together in one `bun run test` (root and agent-support group: 3,853 passed, 1 skipped, 6 failed, 3 non-fatal between-test errors, 187 files in 211.7 s; the workspace, bridges and protocol-lockfile groups all passed). Every one was a 5,00x ms timeout:
  - `Electron backend command registry > keeps the stored branch when a container rollback outcome cannot be established` (`apps/backend/tests/commands-registry-environments.test.ts:2216`, 5,005.26 ms)
  - `Electron backend command registry > keeps the stored branch when a container rollback fails and the container is unreachable` (`apps/backend/tests/commands-registry-environments.test.ts:2276`, 5,003.91 ms)
  - `Electron backend command registry > stops container merges when draft inspection or readiness fails` (`apps/backend/tests/commands-registry-pr.test.ts:472`, 5,002.42 ms)
  - `Electron backend command registry > stops local merges when draft inspection or readiness fails` (`apps/backend/tests/commands-registry-pr.test.ts`, 5,022.30 ms)
  - `Electron backend command registry > treats empty, null, and non-boolean draft output as non-draft` (`apps/backend/tests/commands-registry-pr.test.ts`, 5,025.65 ms)
  - `Electron backend command registry > reports whether the selected host GitHub CLI credential is available` (`apps/backend/tests/commands-registry-tools.test.ts:840`, 5,010.40 ms)

  All three owning files passed alone immediately afterwards: `bun run test:logged -- --name env-registry -- bun test ./apps/backend/tests/commands-registry-environments.test.ts --only-failures` -> exit 0 in 30.9 s; `... --name gh-cred -- bun test ./apps/backend/tests/commands-registry-github.test.ts ./apps/backend/tests/commands-registry-pr.test.ts` -> exit 0 in 10.8 s; `... --name tools-registry -- bun test ./apps/backend/tests/commands-registry-tools.test.ts` -> exit 0 in 0.5 s. The failing set is again unstable between runs and spans three files, which is the same signature as every earlier occurrence. No new evidence about the mechanism. The change under review adds a reviewer fan-out to the build pipeline, a `create_feature_build` command and create-environment dialog work; none of these three files load any of it.


## Transcript-history main merge recurrence — 2026-10-24

- **Test:** `bounded test diagnostics > never passes a DOM-producing query result directly to toBeNull`, `tests/unit/test-diagnostic-bounds.test.ts`.
- **Original command:** `env -u PORT mise run test:logged -- --name merge-tests -- mise run test`, with the testing guide's GNU-tool PATH prefix and the merge parents' common ancestor as `ORKESTRATOR_TEST_AREA_BASE`.
- **Worker configuration:** one root worker; other worktrees validated concurrently on Mac B (MacBook Pro, Apple M5 Max, 18 cores), with host load average above 100.
- **Failure:** this case exceeded its current 30-second budget at 30008.96 ms. Root/support reported 3,381 passed, 11 failed and one between-test error across 3,392 tests in 162 files (1,001.64 seconds executing, excluding its capacity wait).
- **Isolated unchanged owner:** the same environment with `mise run test:logged -- --name merge-0050-isolate-diagnostics -- bun test ./tests/unit/test-diagnostic-bounds.test.ts --parallel=1 --only-failures` passed (exit 0, 18.2 seconds).
- **Evidence:** `orkestrator-test-run.PmXIK0/root-and-agent-support-tests.log` under the host temporary directory (compressed after aggregate finalization); outer run `orkestrator-test-run.xSSTYy`.
- **Assessment:** the same diagnostics case previously recorded here recurred at its newer deadline. Its unchanged owner passed separately, confirming intermittent behavior. Host contention is a possible contributor, not a proven root cause. No assertion, deadline or skip changed.

## Diagnostic scan recurrence during design-agent links merge — 2026-10-24

- **Original command:** the testing guide's GNU-tool PATH with `ORKESTRATOR_TEST_AREA_BASE=$(git merge-base HEAD MERGE_HEAD) mise run test:logged -- --name merge-tests -- mise run test`, merging `0014505caeed69395b3cc996dd541fcc6df12c23` into `ce4e1b007c4797868255438bd67d5d5168098773`.
- **Workers:** workspace/root/bridges/protocol reservations 4/1/2/1; one root worker on a shared macOS host, with other worktrees validating concurrently.
- **Root counts:** 3368 passed and 15 failed across 3383 tests in 162 files (1001.90 seconds).
- **Evidence:** `orkestrator-test-run.O0jvRO/root-and-agent-support-tests.log.gz` below the host temporary directory after aggregate completion.
- **Failure:** `bounded test diagnostics > never passes a DOM-producing query result directly to toBeNull` exceeded its current 30-second deadline (30028.53 ms).
- **Unchanged owner:** `mise run test:logged -- --name merge-owner-diagnostic-bounds -- bun test ./tests/unit/test-diagnostic-bounds.test.ts --parallel=1 --only-failures` passed (exit 0, 17.5 seconds logged).
- **Assessment:** reopened for this confirmed intermittent scan timeout at the current deadline. Host contention remains a hypothesis; no implementation, assertion, timeout or skip changed.

## Coordinator adapters main merge — 2026-10-24

Original command: `ORKESTRATOR_TEST_AREA_BASE=$(git merge-base HEAD MERGE_HEAD) mise run test:logged -- --name merge-tests -- mise run test`, workspace/root/bridges/protocol reservations 4/1/2/1. Reopened for `bounded test diagnostics > never passes a DOM-producing query result directly to toBeNull`, which exceeded its current 30-second budget (30050.80 ms). `mise run test:logged -- --name merge-owner-diagnostics -- bun test ./tests/unit/test-diagnostic-bounds.test.ts --parallel=1 --only-failures` passed the complete unchanged owner (28.9 s). The older Electron failures remain historical.

Full failure names, counts, evidence paths and unresolved limitations are in [9884](9884-coordinator-adapters-main-merge-validation.md). No implementation, assertion, timeout or skip changed. The original aggregate remains non-green.


## DOM scan default-tier review repair — 2026-11-06

Commit d468b27d9 moved the entire diagnostic file into the default tier despite
this case's 30-second scan timeouts. The review repair extracts the scan to
`tests/unit/dom-absence-scan.test.ts` and returns the subprocess canaries in
`test-diagnostic-bounds.test.ts` to the slow tier. The scan now skips dependency,
build and Git metadata directories, avoids symlinks, and reads synchronously
instead of awaiting every directory and file. Fixture coverage checks exclusions,
nested repository tests and malformed-source rejection. CI's lint guard follows
the new file. See to-do 7142 (retired 2026-11-10); the scan's place in the guards stage is in [linting.md](../../../development/linting.md).

Status remains open: targeted validation is not repeated loaded-host aggregate
qualification, and this case includes other historical timeout owners.

Focused repair validation (2026-11-06): `mise run test:logged -- --name
review-scan-final -- bun test ./tests/unit/dom-absence-scan.test.ts
./tests/unit/test-diagnostic-bounds.test.ts ./tests/unit/test-tiers.test.ts
./tests/unit/ci-workflows.test.ts ./tests/unit/flaky-tests-index.test.ts
./tests/unit/todo-index.test.ts --parallel=2 --only-failures` passed (exit 0,
3.8 seconds). This exercises the original canaries and the new discovery fixtures
together; it is not a loaded-host aggregate rerun.


## Completion Notes preparation, 2026-11-10

- **Observed branch base:** `c6de4733c5beb87a578f82a8548725305e1ff254`;
  preparation tested `54a1a8c9039f64a288ad263b202dae379aeb4637`.
  `mise run flaky:recurrence -- 0043 --base c6de4733c5beb87a578f82a8548725305e1ff254`
  reports the case open.
- **Original command:** `mise run test`, concurrent aggregate groups. The captured
  root runner identifies `1x PARALLEL`; the protocol worker count is not present
  beside its captured failure.
- **Failures:** `auth-secret canary coverage > apps/backend/src/core/opencode-capabilities.ts keeps a canary test beside it`
  (`tests/unit/auth-secret-guards.test.ts`), 9,331.77 ms against 5,000 ms;
  and `the committed adapter list > holds every domain client definition in the repository`
  (`packages/protocol/src/contract/client-adapters.test.ts`), 20,479.55 ms against
  5,000 ms. Both scan repository sources; no assertion failure was reported.
- **Original evidence:**
  `.orkestrator/review-artifacts/review-validation-e07e4846-593e-4b06-8dc7-788c1d914dd2/validation-04.stdout.txt`
  lines 2171–2173 and 2224–2226. The package has incomplete totals: the observed
  groups account for 36,783 passes, 174 skips and three named failures, including
  a separate Grok stamp timeout. This is not a complete aggregate total.
- **Whole-owner reruns at `a819c147b`:**
  `mise run test:logged -- --name notes-recorded-canary -- bun test tests/unit/auth-secret-guards.test.ts --parallel=1 --only-failures`
  passed, exit 0, 1.2 s;
  `mise run test:logged -- --name notes-recorded-adapters -- bun test packages/protocol/src/contract/client-adapters.test.ts --parallel=1 --only-failures`
  passed, exit 0, 1.3 s. Neither owner or its scanner was edited. Passing logs
  were deleted by the logged runner; per-test counts were not retained.
- **Scope and limits:** the Notes repair changes shared layout merging and
  backend layout persistence, not these scanners. Preparation classified both
  failures `undetermined` because their test-file locations were missing from
  its parsed failure records. Isolated passes establish flake evidence, not an
  environmental cause or a green default suite. No deadline or assertion was
  changed. The separate stamp owner reproduced timeouts and is not classified
  as a flake from its one selected Grok pass.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** apart from two failures, the recorded failures were starved
  deadlines of Bun's 5 s default budget on a loaded host, each owner passing
  alone (2026-08-17 to 2026-08-27, and the 2026-11-10 scans at 9,331.77 and
  20,479.55 ms against 5,000 ms). The gateway proxy's `502` is a flake tracked
  by its owning case. The 30 s timeouts of 2026-10-24 were the whole-repository
  DOM-absence scan run as a test; that test no longer exists.
- **Fix:** `6302f96c6` (#2306) raised the default test and hook budget to a
  60 s hang watchdog (`tests/default-test-timeout.ts`). `c1724ab74` (#1908)
  split the DOM-absence scan out of `test-diagnostic-bounds.test.ts` (the
  2026-11-06 repair recorded above), and `a57ea8702` (#2095) moved the
  real-repository scan into `mise run guards`; `tests/unit/dom-absence-scan.test.ts`
  now holds only fixture tests.
- **Owning cases:**
  - `remote gateway > keeps a slow but progressing proxy body alive past the idle timeout` (`apps/backend/tests/gateway-proxy.test.ts`): [0037](../previews-annotations-and-gateway/0037-remote-gateway-keeps-a-slow-but-progressing-prox.md) (resolved).
  - `remote gateway > serializes invoke results once and keeps command metrics private and bounded` (`apps/backend/tests/gateway-support-extra.test.ts`, 5,034.33 and 5,059.89 ms): fixed by `6302f96c6`.
  - The `Electron backend command registry` cases in `apps/backend/tests/commands-registry-environments.test.ts` (four), `commands-registry-terminal.test.ts` (one), `commands-registry-pr.test.ts` (three) and `commands-registry-tools.test.ts` (one), 5,002.20 to 5,025.65 ms: fixed by `6302f96c6`.
  - `verifies a PR against the trusted project and environment branches` and `falls back to the parent directory when Linux FileManager1 fails` (owners not recorded, 5,021.86 and 5,001.17 ms): fixed by `6302f96c6`.
  - `scripts/test-all.ts > the non-iOS groups run concurrently, not one after another` (`tests/unit/test-all.test.ts`): [0055](../backend-services-and-tooling/0055-scripts-test-all-ts-the-non-ios-groups-run-concu.md) (resolved).
  - `bounded test diagnostics > never passes a DOM-producing query result directly to toBeNull` (`tests/unit/test-diagnostic-bounds.test.ts`): 5,011.17 ms on 2026-08-17 fixed by `6302f96c6`; the three 30 s timeouts of 2026-10-24 fixed by `c1724ab74` and `a57ea8702` (the test was replaced by the guard-stage scan).
  - `auth-secret canary coverage > apps/backend/src/core/opencode-capabilities.ts keeps a canary test beside it` (`tests/unit/auth-secret-guards.test.ts`) and `the committed adapter list > holds every domain client definition in the repository` (`packages/protocol/src/contract/client-adapters.test.ts`): fixed by `6302f96c6`.
  - The Grok stamp timeout counted in the 2026-11-10 totals: not a flake as recorded here (a separate owner that reproduced the timeouts alone); portable-input stamp boots are tracked in [5561](../environments-and-containers/5561-portable-input-stamps-spawn-latency-deadline.md) (environmental).
- **Reproduced:** no - sweep closure from the recorded evidence; a raised
  budget is weaker evidence than a reproduced fix.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
