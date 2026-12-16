# OpenCode execution-policy probe killed at its spawn timeout in the aggregate

- **ID:** 10340
- **Status:** resolved
- **Test:** `execution policy conformance: opencode > host-auto-approve: host default: no sandbox, auto-approve`
- **File:** `apps/backend/src/core/conformance-execution-policy.test.ts:164`
  (probe at `tests/conformance/execution-policy/vendor-cli.ts:87`)

## Observation (2026-12-16)

On base `40cc2609cdb139d82f22ff67e1886b02716354cd`, Multi Review preparation
ran `mise run test:logged -- --name review-default-tests -- mise run test` at
`a4712556c` (review package `review-validation-1fc95836-6a72-4a3e-9565-3cdbb0e34cd4`,
`validation-02.stderr.txt`) on macOS with Bun 1.4.4. The branch changed only
the PR prompt string (`packages/protocol/src/pr-prompt.ts`) and its test; the
failure triage marked this test `undetermined` (`reaches-changed-file-indirectly`
through 5 imports, `passed-on-merge-base`).

The case failed after 18,097.75 ms with
`Policy CLI qualification exited 143`: `policyCliOutput` killed the pinned
OpenCode CLI at its 15 s spawn timeout during the shared
`observeOpenCodeProjectResources` probe. The workspace group reported
48,590 passed, 1 failed and 245 skipped across 3,408 files; the
contention-sensitive workspace group failed separately on
`git fsmonitor` ([1253](../environments-and-containers/1253-git-fsmonitor-scan-aggregate-timeouts.md)).

## Isolated reruns

- The aggregate runner's single-file rerun reported `PASSED ALONE` (6.8 s).
- Later in the same worktree, the complete owner passed alone (70 of 70):

```sh
mise run test:files -- apps/backend/src/core/conformance-execution-policy.test.ts
```

## Recurrence on the 2.41.5-beta branch (2026-12-16)

On macOS at `20357057b` (base `7da8e2f13f55518e20f7e927d162fd6c0a043048`),
`mise run test` with Bun 1.4.4 and four backend workers hit the same
`Policy CLI qualification exited 143` after 15,181.78 ms. The workspace
group had 48,652 passes, 3 failures and 245 skips across 3,411 files.
The other two failures came from GNU `stat` rejecting the macOS file flags
query in the APFS tests. They reproduced alone until macOS `stat` was used.

The aggregate reran the policy file alone and all 70 tests passed in 4.07 s.
The following independent run also passed all 70 in 3.38 s. The timing is
consistent with the startup hypothesis below, but does not identify what
delayed the probe.

```sh
mise run test:logged -- --name opencode-conformance --show-output -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/conformance-execution-policy.test.ts --parallel=1 --only-failures
```

## Hypothesis

The probe spawns the real OpenCode 2 CLI (`--version`, then
`debug config --standalone`) with a 15 s kill timer. On a loaded host the
CLI's start-up can outlast that timer. OpenCode 2 location boot is known to
stall several seconds on macOS while its file watcher starts
(`OPENCODE_DISABLE_FILEWATCHER=1` avoids it), and the fixture environment in
`withPolicyCliFixture` does not set that variable. This is unconfirmed: no
reproduction under load has been run, and no code, test or budget changed.

## Next step

Reproduce under contention (`bun scripts/test-under-contention.ts`) with and
without `OPENCODE_DISABLE_FILEWATCHER=1` in the fixture environment before
changing anything.

## Resolution (2026-12-16)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4. Used `mise run download:opencode`
and `ORKESTRATOR_POLICY_OPENCODE2_PATH="$PWD/binaries/opencode2"` (2.5.1)
with host reachability off. The recurrence check returned open.

- **Root cause:** The one-shot `debug config --standalone` probe did
  unnecessary filesystem work under contention. Unlike the host launch it
  enabled live reload on ancestor directories. Each policy shape also
  created and removed a second project the CLI never saw.
- **Fix:** Use the host's `OPENCODE2_DISABLE_FILEWATCHER` setting on the
  private CLI fixture and share only the project actually read by the CLI.
  Keep the version and project-instruction checks, all 70 cases and both
  deadlines.
- **Reproduced:** yes, under background scheduling alongside the paired
  9967 load run, with 110 extra temporary ancestors to stress directory
  traversal. Before, the first owner passed and the second failed 4/70
  (two outer timeouts and failed shared config reads including exit 143,
  at the config call on line 140). The loop stopped there. Isolated
  rerun passed 70/70 in 0.6 s. After, 3/3 owners passed (210/210 tests)
  alongside the capped 9967 pair. The competing workload also changed.
- **Attribution limit:** A separate alternating config-only probe under
  six burners read the marker 8/8 times, in 277–305 ms with watchers off
  and 399–417 ms on. At background priority the ranges overlapped
  (8.75–8.89 s off, 5.37–11.53 s on, 4/4 reads). This demonstrates
  avoidable work, without isolating watchers as the only source of delay.
- **Stress:** At normal depth, 6/6 owners passed under six unpinned burners
  before and after (420/420 each). Six additional baseline owners beside
  normal-priority account-switch load passed, the slowest taking 12.09 s.
  Use fresh processes because the probe is cached within a file.

```sh
export ORKESTRATOR_POLICY_OPENCODE2_PATH="$PWD/binaries/opencode2"
mise run test:logged -- --name deep-after --show-output -- taskpolicy -b bash -ec 'base=$(mktemp -d); deep=$base$(printf "/d%.0s" {1..110}); mkdir -p "$deep"; export TMPDIR=$deep; trap "find \"$base\" -depth -type d -empty -delete" EXIT; for i in {1..3}; do bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/conformance-execution-policy.test.ts --parallel=1 --only-failures; done'
mise run test:logged -- --name policy-after --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bash -ec 'for i in {1..6}; do bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/conformance-execution-policy.test.ts --parallel=1 --only-failures; done'
```
