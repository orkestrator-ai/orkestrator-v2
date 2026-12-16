# Design startup profile removal precedes ledger cleanup

- **ID:** 1314
- **Status:** resolved
- **Test:** `design service startup > removes the recorded profile of a backend that was killed`
- **File:** `apps/backend/src/core/design/browser-profiles.test.ts:483`

During external-preview review validation on 2026-10-29, preparation and the
required `mise run test` rerun both observed the orphan profile disappearing
while its JSON ledger entry was still present. The latter failed after
168.22 ms. All preview tests passed; this owner was unchanged.

The complete owner passed alone (exit 0, 0.7 s):

```sh
mise run test:logged -- --name design-profiles-owner -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures
```

The test waits for profile deletion, then immediately reads the ledger. A
possible explanation is that asynchronous ledger removal has not finished;
this remains an inference, not a confirmed cause. No implementation, assertion,
timeout or skip changed.

Aggregate evidence: `orkestrator-test-run.cmmuTa/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
in the host temporary directory. Preparation evidence is
`validation-04.stdout.txt` under `.orkestrator/review-artifacts/review-validation-a810480a-55a2-484a-b530-7dd5cb9588b2/`.

## Development source-hint coverage retry — 2026-10-30

The second exact `mise run test` run repeated this ledger-entry assertion
(191.91 ms). The root, bridges and protocol groups passed. Web and desktop
passed on this retry, including the owners that had failed in the previous
run. Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.DbNX2x/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.

The complete unchanged owner passed alone (exit 0, 1.3 s logged):

```sh
mise run test:logged -- --name design-profile-owner -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures
```

No design implementation, assertion, deadline or skip changed. The full-suite
retry remains non-green solely because of this known cleanup race.

## Pipeline validation-history review, 2026-10-30

Preparation's `mise run test` repeated the remaining-ledger assertion at
265.62 ms; backend totals were 11,266 passed, 87 skipped and two failed.
Evidence: `.orkestrator/review-artifacts/review-validation-273917ca-9984-4108-8435-62e870238e79/validation-04.stdout.txt`. The unchanged complete owner passed
with exit 0 in 1.8 s:

```sh
mise run test:logged -- --name recorded-backend-profiles -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures
```

Passing output was removed by the logged runner; its summary remains in
`orkestrator-test-run.D8MNsY` below the host temporary directory. The cause
remains unconfirmed; no owner implementation, assertion or timeout changed.

The required exact aggregate rerun (`mise run test:logged -- --name
repaired-unit-suite -- mise run test`) repeated the same assertion at 266.79 ms.
The complete owner had passed alone earlier in this repair turn; no source in
this owner changed. Evidence: `orkestrator-test-run.jn7K1f/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
below the host temporary directory.

## Occurrence 2026-10-30

`mise run test` on the todo 0742 structured-tickets branch (a Kanban storage
fix; nothing in `design/` changed) failed this test after 140.80 ms with the
same symptom: the profile was gone and `48963-48966-0123abcd.json` was still in
the ledger. The owner then passed alone three times in a row (27 pass each,
`bun --cwd=apps/backend test ./src/core/design/browser-profiles.test.ts`).
Aggregate evidence: `orkestrator-test-run.bzzSIG/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
in the host temporary directory.

## Leaf-check readiness review — 2026-10-30

The exact final `mise run test` rerun repeated the same ledger assertion at
line 348 after 300.67 ms. It ran the backend with four file workers (six slots
reserved for the workspace group); backend totals were 11,323 passed,
87 skipped and this one failure. All other test groups and packages passed.
The complete unchanged owner passed alone with one worker (exit 0, 0.9 s):

```sh
mise run test:logged -- --name pr-review-browser-profiles-owner -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures
```

Evidence:
`orkestrator-test-run.mtfML9/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
under the host temporary directory. No design cleanup implementation,
assertion, timeout or skip changed. Asynchronous ledger removal remains a
hypothesis. Other outcomes are in
[1254](../aggregate-validation-runs/1254-merge-readiness-review-validation.md).

## Docker Settings probe repair — 2026-10-31

After provisioning the missing pinned Codex binary, `NODE_ENV=test mise run test`
failed the unchanged startup test at line 505 after 77.53 ms: profile deletion
was observable while `2964482-2964484-0123abcd.json` remained in the ledger.
The aggregate reserved six workspace worker slots (four backend file workers);
the root, bridge and protocol groups passed, and the captured web summary had
zero failures. Total duration was 719.7 s, including 453.3 s waiting for host
capacity. Evidence: `/tmp/docker-fix-full-test.log` and
`/tmp/orkestrator-test-run.kjM79q/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.

The complete unchanged owner passed alone on the Docker Settings branch (0.4 s)
and on detached `origin/main` at `931e554171e86e1d640425b1839fc30d39a25970`
(0.3 s), using independently installed dependencies:

```sh
NODE_ENV=test mise run test:logged -- --name docker-validation-backend-owner -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1
```

Thirty further owner repeats on that main checkout passed in 2.8 s:

```sh
NODE_ENV=test mise run test:logged -- --name docker-main-ledger-repro -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --rerun-each=30
```

Logs: `/tmp/docker-fix-backend-owner.log`,
`/tmp/docker-fix-main-backend-owner.log`, and
`/tmp/docker-fix-main-ledger-repro.log`. This confirms aggregate-versus-isolated
variance, not target-branch reproduction of the failure. No cleanup code,
assertion, timeout or skip changed; asynchronous ledger removal remains a
hypothesis.

The complete `NODE_ENV=test mise run test` subsequently passed on detached main
in 278.8 s and on the unchanged Docker Settings code in 168.3 s (12.0 s queued).
The final branch run passed all four groups; logs are retained separately in
`.orkestrator/review-artifacts/docker-probe-fix-e2ff8181c/docker-fix-final-full-test.log`
and `docker-fix-main-full-test.log` in that directory. The intermittent ledger
failure remains open; a passing retry does not establish a cleanup fix.

## Resolve tab reuse review — 2026-10-31

The final exact `mise run test` rerun against the committed Resolve repairs
(`527d6edab`) repeated this assertion at `browser-profiles.test.ts:505` after
224.54 ms: the profile was gone, but one JSON ledger entry remained. Backend
totals were 11,712 passed and this one failure. Every other package and the
root, bridge and protocol groups passed. The new Resolve command, queue,
retry and completion regressions passed in this aggregate run.

The complete unchanged owner passed alone with one worker (exit 0, 1.1 s):

```sh
mise run test:logged -- --name design-profile-owner -- bun test --cwd apps/backend src/core/design/browser-profiles.test.ts --parallel=1 --only-failures
```

Evidence below the host temporary directory:
`orkestrator-test-run.V7Etln/review-default-final.log.gz` and
`orkestrator-test-run.8wPYnM/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.
The run spent about 1,116 seconds waiting for host admission and finished in
1,529.4 seconds. No design cleanup source, assertion, timeout or skip changed;
the root cause of this existing intermittent case remains unestablished.
Browser validation limits for the same repair are recorded in
[0382](../web-ui/0382-component-browser-parallel-load.md).

## Hidden flow graph review — 2026-10-31

The required exact `mise run test` rerun repeated this assertion after 261.25 ms.
The profile had been removed but its JSON ledger entry remained at line 505.
The web package passed all 10,876 tests; the backend had two failures,
including the other timing case recorded in this review.

Both complete unchanged owners then passed with one file worker
(exit 0, 2.4 s):

```sh
mise run test:logged -- --name recorded-backend-owners -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./tests/standalone-ready.test.ts ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures
```

Aggregate evidence: `orkestrator-test-run.Od2gTp/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
below the host temporary directory. No implementation, assertion, timeout or
skip in either owner changed. This repeats the existing intermittent symptom;
no new cause was established.

## Settings layout branch, 2026-10-31

The first `mise run test` on this renderer-only branch (nothing in `design/`
changed) failed this test after 70.36 ms with the same symptom: the profile was
gone and `59426-59429-0123abcd.json` was still in the ledger. The complete
owner then passed alone twice (0.4 s and 0.9 s logged), and the next full run did
not repeat the failure. Aggregate evidence:
`orkestrator-test-run.eT8TET/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
in the host temporary directory.

## Failed-turn restart validation observation

On 2026-10-31, while validating 0940
task 3, `mise run test` failed this case in 100.81 ms: the JSON ledger entry was
still present at line 505 after the profile had gone. The backend reported
11,713 passed, 103 skipped and this one failure across 804 files (109.36 s), on a
host running other workers (the whole run took 1,002 s against 521 s earlier the
same day). The same test passed in that earlier run. The complete unchanged owner
then passed alone three times out of three (37 passed):

```sh
mise exec -- bun test src/core/design/browser-profiles.test.ts
```

run from `apps/backend`. No design code, assertion, timeout or skip changed.
Asynchronous ledger removal remains a hypothesis.

## Efficiency review follow-ups, 2026-11-01

`mise run test` repeated the remaining-ledger assertion at 55.68 ms; it was the
only backend failure. An earlier run of the same suite on this change had passed
this test. The unchanged owner then passed alone five times out of five (37
tests each). Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.57IN29/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.

## Codex saved-rules review observation (2026-11-01)

Preparation at `a534624935abc5da6e1ef787fb42300830cd20eb` ran `mise run test`
and repeated the stale-ledger assertion (172.62 ms) while validating the Codex
saved-rules ticket. The original evidence is retained in
`.orkestrator/review-artifacts/review-validation-c412558e-d8d4-4963-9650-c35bc996a110/validation-04.stdout.txt`.
The unchanged complete owner passed with one worker on the fix branch (0.8 s)
and in a detached `origin/main` worktree at `0bd214ee4` (0.3 s), with separately
installed dependencies:

```sh
mise run test:logged -- --name branch-browser-profile -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures
```

No cleanup implementation, assertion, timeout, or skip changed. This isolated
pass confirms the existing intermittent observation; it does not establish a new
root cause or resolve the flake.


## Held-history reconciliation review — 2026-11-01

Preparation's `mise run test` repeated the remaining-ledger assertion after
326.35 ms with two backend workers. The backend group reported 12,523 passed,
107 skipped and one failed (469.38 s). The unchanged complete owner passed
alone with `mise run test:logged -- --name prior-design-failure -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures`
(exit zero, 2.0 s). Preparation evidence is
`.orkestrator/review-artifacts/review-validation-b8f98852-001a-4729-aa23-7e07f56c9ac5/validation-04.stdout.txt`.
No design implementation, assertion, timeout or skip changed.

## Notification-bar review — 2026-11-01

The notification-bar review on 2026-11-01 repeated the ledger assertion; the unchanged owner passed alone on the branch (1.2 s) and detached origin/main (1.0 s). Preparation used `mise run test`; its captured output does not name the granted worker count. Evidence: `.orkestrator/review-artifacts/review-validation-eb40d1d2-656b-44f0-9a8f-1c2970a9e415/validation-04.stdout.txt`.

Reruns: `mise run test:logged -- --name fix-design-profiles -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures` and the same owner command with `--name baseline-design-profiles` in detached main at `b965aea44`, with independently installed dependencies. The ledger still held `1841-1846-0123abcd.json` at line 505 in preparation; this remains an intermittent cleanup observation, not a confirmed root cause.

## Live logging review repair validation — 2026-11-02

`mise run test:logged -- --name review-repair-default-final -- mise run test`
used workspace/root/bridges/protocol reservations 5/1/2/1. The recorded-profile
case again saw `20543-20546-0123abcd.json` in the ledger after profile deletion
(470.70 ms). Backend totals were 13,016 pass, 97 skip and one fail across
870 files.

The complete unchanged owner passed alone, exit 0 in 1.3 s:
`mise run test:logged -- --name design-browser-profiles-owner -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures`.
Evidence: `orkestrator-test-run.haynoB/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
below the host temporary directory. No implementation, assertion, deadline or
skip changed; the ledger-removal timing cause remains unconfirmed.

### Final default-suite verification — 2026-11-02

`mise run test:logged -- --name review-repair-default-controlled -- mise run test`
passed all four groups (exit 0, 741.9 seconds including a 540.5-second capacity
wait) at code commit `1144ea780`. The logging shutdown clock fix is in that
commit; the other owners listed here were unchanged. This green aggregate
does not establish a root cause for the still-open intermittent cases.

On 2026-11-02, the shared-logger bridge migration saw this fail once in `mise run test` (69.12 ms). The owner passed alone: `bun test ./src/core/design/browser-profiles.test.ts --preload ../../tests/setup-node.ts --only-failures` (37 pass, 0 fail).


## Live logging round 2 final validation — 2026-11-02

`mise run test:logged -- --name fix-default-final -- mise run test` finished
in 562.0 s with one failure: `design service startup > removes the recorded
profile of a backend that was killed` found `82613-82614-0123abcd.json` in the
ledger at line 505 after the profile disappeared (247.91 ms). Backend totals
were 13,070 pass, one fail; all other workspace packages and the root,
bridges and protocol groups passed. Reservations were workspace/root/bridges/
protocol 5/1/2/1, with two backend workers.

The complete unchanged owner passed alone (37 tests, exit 0, 0.4 s):

`mise run test:logged -- --name branch-design-profiles-owner -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures`

Detached `origin/main` at `88c3c6bac`, with independently installed frozen
dependencies, reproduced the exact line-505 ledger assertion twice in a
20-repeat complete-owner run (738 pass, two fail, 4.7 s; failures at 127.79
and 79.18 ms):

`mise run test:logged -- --name baseline-design-profiles-owner -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures --rerun-each=20`

Neither the implementation nor its test differs from main in this branch.
No assertion, deadline or skip changed. This is evidence of the existing race,
not a fix. Logs are preserved in `output/agent-testing/review-fix-53284689/`:
`default-final-workspace.log.gz` and `baseline-design-profiles-owner.log.gz`.

## Safe error formatting second review — 2026-11-02

Preparation ran `mise run test` at `de952cc0accc820c6d57425323428cc993794a54`.
The backend used three isolated workers and reported 13,006 passed, 97 skipped,
and five failed across 870 files (440.83 s). Original evidence is preserved at
`.orkestrator/review-artifacts/review-validation-b03e0cc0-820a-4723-8d36-20d1666dfe82/validation-04.stdout.txt`.

This case observed a JSON ledger entry remained at line 505 (286.29 ms).

The complete unchanged owner passed on the fix branch as part of
`mise run test:logged -- --name r5-round2-recorded-owners -- bun test --cwd apps/backend ./tests/container-readiness.test.ts ./src/core/commands-agent-tools.test.ts ./tests/codex-subagent-cards.test.ts ./src/core/nodes/node-files.test.ts ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures`
(exit zero, 14.2 s; passing per-file counts were not retained by the runner).

A detached `origin/main` worktree at `9dbd7f1cc9981789ab352056bea84a1007c99959`
used its own `mise exec -- bun install --frozen-lockfile` dependencies.
Its complete owner check was `mise run test:logged -- --name r5-round2-main-profiles -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures` (1.4 s).
The targeted repeat command was `mise run test:logged -- --name r5-round2-main-profiles-repeat -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --test-name-pattern 'removes the recorded profile of a backend that was killed' --rerun-each=30 --parallel=1 --only-failures`.
Result: 28 passed, 2 failed (5.3 s); both repeated the exact remaining-ledger assertion at line 505. Failure evidence: `/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.ocSX3U/`.

The same failure on main establishes independence from this branch. The owner
and implementation are unchanged relative to main. No assertion, delay, skip,
or unrelated implementation was changed; the existing flake remains open.

### Exact aggregate rerun outcome

`mise run test:logged -- --name r5-round2-default-suite -- mise run test`
finished with exit 1 (919.0 s, including about 663 s of admission wait).
Workspace, root and protocol groups passed. All five original backend assertion
failures passed in this run. The sole failing group was bridges: the Codex
catalogue disposal assertion recorded in case 0791. No root-cause fix to these
existing timing cases is claimed. Final status evidence is
`/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.kkqsTX/summary.json`;
compressed group logs are in that same directory. The enclosing log is
`/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.TLjndR/r5-round2-default-suite.log.gz`.


## Packaged design review — 2026-11-02

Preparation at `92acc91a0d737b49f734f64162b24df49c53a190` ran `mise run test`.
The exact case `design service startup > removes the recorded profile of a backend that was killed`
failed at line 505 after 97.10 ms: a JSON ledger entry remained after the profile disappeared.
Original evidence: `.orkestrator/review-artifacts/review-validation-abc8c2c9-251b-4d62-a839-c1971ab9e1db/validation-04.stdout.txt`.
The root group reported 3,423 passed, one skipped, three unrelated terminal failures;
the web group reported 11,233 passed, ten skipped, four unrelated terminal failures.
The captured backend tail does not retain its totals or worker count.

On the fix branch, the unchanged complete owner passed (37 tests, 2.1 s):
`NODE_ENV=test mise run test:logged -- --name fix-profiles-exact -- bash -c 'cd apps/backend && bun test ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures'`.

A detached origin/main worktree at `38d55ee146c5bc29bdfb338c4f93f9de5f0cd787`,
with independently installed frozen dependencies, passed the same owner once (37 tests, 1.5 s).
Repeating the entire owner with one worker reproduced the exact line-505 failure on run 11:
ten runs each passed all 37 tests; the last run passed 36 and failed one (143.41 ms).
Command: `NODE_ENV=test mise run test:logged -- --name baseline-profiles-repeat -- bash -c 'cd apps/backend && for attempt in {1..30}; do bun test ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures || exit 1; done'`.
Evidence: `/tmp/orkestrator-test-run.6dslpJ/baseline-profiles-repeat.log.gz` (19.0 s).
This confirms the existing cleanup race independently of the packaged-app changes;
no assertion, skip or production cleanup behavior was changed.

### Coordinator retention fix validation, 2026-11-02

`mise run test:logged -- --name repaired-validation-test -- mise run test`
failed `design service startup > removes the recorded profile of a backend that was killed` in `apps/backend/src/core/design/browser-profiles.test.ts`: assertion at line 505: ledger directory still contained a JSON entry after profile removal (78.44 ms).
Backend summary: 13349 pass, one fail, 13450 tests; web: 11406 pass,
one fail, 11417 tests. The aggregate scheduled six workspace worker slots, one root worker, two
bridge workers and one protocol-lockfile slot.
Evidence: `/tmp/orkestrator-test-run.kQC3bQ/repaired-validation-test.log.gz`
(and inner artifact directory `/tmp/orkestrator-test-run.OxYauT`).

The unchanged complete owner passed alone via `mise run test:logged` with
name `profiles-owner`, explicit owner path and `--parallel=1 --only-failures`
(0.4 s). The same owner passed in a separately installed detached
`origin/main` worktree at `d7cdfaa8b` (main-profiles-owner); the worktree was removed.
No target-branch failure or environmental cause was reproduced, so this
observation does not excuse the aggregate failure. The next exact aggregate
rerun passed the workspace group (308.1 s), including this owner. It exposed
three malformed flake-index rows introduced while recording these observations;
the rows were repaired and the complete index owner passed alone. That rerun
artifact is `/tmp/orkestrator-test-run.eKA8Rz/validation-test-final.log.gz`.
A post-repair exact aggregate rerun is recorded separately.

## R4 diagnostics review recurrence — 2026-11-03

Preparation ran `mise run test` at `ced9dbce70ca0cab52b304fb548b58e15af716c2`
with four backend workers and one root worker. Expected an empty ledger; one JSON entry remained at line 505 after 142.79 ms.
Backend totals: 13,378 passed, 99 skipped, two failed. Root totals: 3,451 passed,
two failed, one error. Evidence: `.orkestrator/review-artifacts/review-validation-305987e4-d185-4d3f-bd05-a72e0c7df530/validation-04.stdout.txt`.

The unchanged complete owner passed alone (exit 0, 0.7 s):

```sh
mise run test:logged -- --name browser-profiles-rerun -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures
```

This establishes intermittent behavior, not a root-cause fix. No assertion,
timeout, skip, or unrelated implementation changed.

## CLI descriptor review — 2026-11-03

- **Test:** `design service startup > removes the recorded profile of a backend that was killed`
- **Original command:** `mise run test` at `2e81b373d006fa917fec5ed04a254e10c76a6703`.
- **Worker configuration:** workspace reserved six slots, root one, bridges two; backend used four workers.
- **Failure:** A JSON ledger entry remained at line 505 after profile removal (341.52 ms).
- **Suite counts:** backend 13,567 pass, 100 skip, four fail across 916 files; root 3,480 pass, two fail, one error across 173 files.
- **Original evidence:** `.orkestrator/review-artifacts/review-validation-bca4dff9-573c-45e5-bc25-4af3941061cd/validation-04.stdout.txt`.
- **Isolated rerun:** `mise run test:logged -- --name descriptor-triage-profiles -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures` → passed, exit 0, 1.7 s.
- **Disposition:** The unchanged complete owner passed alone. This confirms intermittent behavior, not a root-cause fix. No assertion, timeout, skip or implementation in this area was changed.

## Root cause and fix — 2026-11-03 (CLI descriptor repair)

- **Root cause (confirmed in code):** `DesignProfileLedger.sweep`
  (`apps/backend/src/core/design/browser-profiles.ts`) removes a dead backend's
  profile, then its artifacts, then the ledger record, awaiting each step in
  turn. `DesignService.initialize()` starts this sweep in the background. The
  test waited only for the profile to disappear and then read the ledger
  directory straight away, so it could run between the profile `rm` and the
  record `rm`. The implementation is correct; the test read too early.
- **Fix:** the test now waits until the profile is gone and the ledger
  directory is empty, then asserts both. No implementation, timeout or skip
  changed; the deadline is the existing 5 s `until`.
- **Verification:** `mise run test:logged -- --name l12-design-profiles -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --rerun-each=10 --only-failures`
  passed with exit 0 in 5.5 s.
- **Status:** resolved.

## Case 10217 review validation, 2026-12-11

- **Base:** `69d1013513d1fd6336385285997d3119fe7fec19`. The recurrence
  check confirmed this base contains the earlier fix from `b88623136d`.
  The tested commit was `0116c8ef0`.
- **Aggregate:** `mise run test:logged -- --name review-default-tests -- mise run test`.
  The contention-tolerant workspace group had six slots and the backend
  used four Bun workers. The backend reported 20,464 passed, 211 skipped
  and two failed across 1,466 files. Eight of nine aggregate groups passed.
- **Failure:** The wait for both profile deletion and an empty ledger
  returned false at line 506 (5,670.68 ms for the test). The assertion
  does not identify which part of the condition was still pending.
- **Isolated retry:** The aggregate runner ran
  `bun test ./src/core/design/browser-profiles.test.ts --preload ../../tests/setup-node.ts --only-failures --parallel=1`
  from `apps/backend`. All 37 tests passed (exit 0, 992 ms logged).
- **Evidence:** `orkestrator-test-run.yip3oI/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
  and `orkestrator-test-run.yip3oI/rerun-apps-backend-src-core-design-browser-profiles-test-ts.log.gz`
  in the host temporary directory.

The test already waits for both cleanup steps. The aggregate failure and
isolated pass establish a recurrence of the test failure. They leave the
reason the cleanup condition missed its deadline unconfirmed.

## Resolution (2026-12-16)

- **Base:** `fc552f5ce0`, Linux. The recurrence check against origin/main reported open.
- **Root cause:** The five-second poll races the entire background sweep, including the live process scan. Initialization schedules this work and returns. Even a successful sweep can miss the poll, which already checks both files. The earlier aggregate had no scan timings, so its precise delay is unknown.
- **Fix:** In `browser-profiles.test.ts`, join the tracked startup work through `DesignService.close()` before asserting profile and ledger removal separately. Close drains the pending work without starting a second sweep. The real process checks and filesystem assertions remain in place.
- **Reproduced:** yes — temporarily inserted `await Bun.sleep(5200)` before `const lines = await commandLines` in the ledger sweep. With `mise run test:logged -- --name profiles1314 -- bun scripts/test-under-contention.ts --core 9 --burners 6 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/design/browser-profiles.test.ts --parallel=1 --rerun-each=2 -t "removes the recorded profile"`, both attempts failed at line 506 (5411 and 5418 ms, `orkestrator-test-run.Bn6rkn/profiles1314.log.gz`). The same delay passed 2/2 after the fix. Removed the injection.
- **Stress:** `mise run test:logged -- --name profiles1314 -- bun scripts/test-under-contention.ts --core 9 --burners 6 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/design/browser-profiles.test.ts --parallel=1 --rerun-each=30 --only-failures` passed 30/30 full-file repetitions (16.9 s). Before the fix, the same command with 10 repetitions passed 10/10 without the delay. Host reachability checks were off throughout.
