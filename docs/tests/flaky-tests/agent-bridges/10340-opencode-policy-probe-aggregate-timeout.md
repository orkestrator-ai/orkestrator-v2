# OpenCode execution-policy probe killed at its spawn timeout in the aggregate

- **ID:** 10340
- **Status:** open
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
