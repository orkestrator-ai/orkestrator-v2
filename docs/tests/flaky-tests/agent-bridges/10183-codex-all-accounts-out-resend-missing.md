# The Codex all-accounts-out scenario misses the resend to the second account

- **ID:** 10183
- **Status:** resolved
- **Date observed:** 2026-12-08
- **Test:** `automatic switching on the pinned codex > with every account out, one resend is refused and nothing more happens`
- **File:** `apps/backend/tests/account-switch-codex-live.test.ts` (assertion in
  `apps/backend/tests/account-switch-resend-suite.ts:122`)
- **Observed from:** `optimize-test-cpu-f8056e4e82ff-r1`, merge base
  `78220966c8f5c806e514d158d69c27fb15e96361`. Preparation observed the
  assertion at `840a3c886`; the full rerun started at `ec209c186`.

## Observation

Preparation and the repair rerun both ran
`mise run test:logged -- --name full-tests -- mise run test:full`. In both
runs the scenario recorded one refused model call on `soonest`. The expected
second refused call on `later` was missing. The case took 35,384 ms in
preparation and 42,841 ms in the rerun. The rerun's sensitive workspace group
reserved four slots. Its backend package reported 4,472 passed, two failed
and 187 skipped across 282 files in 856.81 s.

The repair run's sensitive workspace output is under
`orkestrator-test-run.GKbbhR` in the logged runner's temporary directory.
Preparation's isolated retry passed. The owning file also passed alone in
the repair round, with 10 passes and zero failures in 44.26 s:

```sh
mise run test:logged -- --name codex-account-switch-owner --show-output -- mise run test:files -- ./apps/backend/tests/account-switch-codex-live.test.ts
```

The changed scheduler code does not implement account selection or resend.
The scenario ran in the sensitive workspace group after the tolerant
workspace group ended. The available output establishes that the second
call was missing. The output does not identify where it stopped or establish
whether host load contributed. Case [9967](9967-codex-account-switch-bridge-health-under-load.md)
tracks different bridge startup and port symptoms in the same file.

## Resolution (2026-12-16)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`.
Used `mise run download:claude` and `mise run download:codex`, temporary
homes and the scripted loopback provider. The recurrence check returned open.

- **Root cause:** The fixture started its duplicate-check window at the
  first refusal, just like the unrelated limit scenario which expects no
  switch. The host could snapshot the call list while replacement and the
  expected refusal on the second account were still pending.
- **Fix:** `account-switch-stack-host.ts` waits for a refused resend before
  starting the full 20 s observation window. The exact account order,
  number of calls, resend marker and unchanged login checks still apply.
- **Reproduced:** yes. In the fake Codex WebSocket handler, temporarily
  defer sending the first account's refusal frame by 22 s after recording
  its call. The original test saw only `soonest` (0/1, 23.5 s). The same
  injection passed after the fix (1/1, 45.8 s). Removed the delay.

```sh
export ORKESTRATOR_POLICY_CODEX_PATH="$PWD/binaries/codex"
mise run test:logged -- --name out-after --show-output -- env -u NODE_ENV bun test --cwd apps/backend ./tests/account-switch-codex-live.test.ts --preload ../../tests/setup-node.ts --parallel=1 --test-name-pattern 'every account out'
```

- **Stress:** Run these two commands concurrently from the repository root. Both passed
20/20 with no skips (165.0 s and 166.5 s) after the fixes.

```sh
export ORKESTRATOR_POLICY_CLAUDE_PATH="$PWD/binaries/claude" ORKESTRATOR_POLICY_CODEX_PATH="$PWD/binaries/codex"
mise run test:logged -- --name switch-final-a --show-output -- taskpolicy -b env -u NODE_ENV bun test --cwd apps/backend ./tests/account-switch-claude-live.test.ts ./tests/account-switch-codex-live.test.ts --preload ../../tests/setup-node.ts --parallel=2 --only-failures
mise run test:logged -- --name switch-final-b --show-output -- taskpolicy -b env -u NODE_ENV bun test --cwd apps/backend ./tests/account-switch-claude-live.test.ts ./tests/account-switch-codex-live.test.ts --preload ../../tests/setup-node.ts --parallel=2 --only-failures
```
