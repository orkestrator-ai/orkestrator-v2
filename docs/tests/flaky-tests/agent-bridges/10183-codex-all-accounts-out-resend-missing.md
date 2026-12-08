# The Codex all-accounts-out scenario misses the resend to the second account

- **ID:** 10183
- **Status:** open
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
