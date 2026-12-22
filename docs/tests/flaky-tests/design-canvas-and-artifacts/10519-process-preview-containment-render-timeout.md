# Process preview containment case times out before the page loads

- **ID:** 10519
- **Status:** open
- **Date observed:** 2026-12-22
- **Test:** `credential isolation and resource escape > process isolation: no sink is reached and no canary leaves the worker`
- **File:** `apps/backend/src/core/transcript-artifacts/preview-escape.test.ts:449`
- **Branch and base:** `package-audit-dc2b48eac4c4-r1` merged with `main` at
  `2fe3b20ec`.
- **Original command:** `bun test ./src/core/transcript-artifacts --parallel=4`
  in `apps/backend`, beside a renderer build and a typecheck, on an 18-core
  arm64 Linux host with a load average near 60 from other work.
- **Failure:** `expect(blocked).toBeGreaterThan(0)` received `0` (38.8 s). The
  worker reported `render_timeout`: the document was not ready within 30 s.
- **No escape:** the assertions before it passed, so no sink was reached and no
  canary left the worker.
- **Suite counts:** 438 passed, 42 skipped, 2 failed (the other is
  [10514](10514-worker-stdout-output-limit-wall-timeout.md)).
- **Isolated rerun:** the file alone passed four times. The one run whose
  worker report was kept blocked 21 attempts (`policy_denied`).
- **Hypothesis (not reproduced):** the page did not finish loading in time, so
  it had attempted nothing yet. The container case failed the same way in
  [0517](0517-container-preview-containment-merge-timeout.md).
- **Next step:** reproduce with `scripts/test-under-contention.ts` and compare
  with the fix for 0517.
