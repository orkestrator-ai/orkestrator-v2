# Process preview containment case times out before the page loads

- **ID:** 10519
- **Status:** resolved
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

## Resolution (2026-12-30)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

- **Root cause:** a fault in the app. The hostile page redirects itself 1.2 s after it
  starts. On a slow host that is before its `load`; the worker refuses the
  redirect, and Chromium then never fires `load`. The worker waited its whole
  readiness limit. If its own report was late, the supervisor's hard stop (the
  limit plus 1 s) ended it first, and that result carries no blocked attempts:
  the recorded 0. In the app, an artifact that redirects while loading waited out
  the limit and was called "not ready" instead of being told what was refused.
- **Fix:** `preview-jobs.ts` ends the job with the usual `policy_denied` report as
  soon as the document's own navigation is refused before it has loaded. Nothing
  more is allowed. The print worker waited for `load` in the same way and now
  shares this (`preparedDocumentContext` in `preview-worker-browser.ts`).
  `preview-interactive.test.ts` and `preview-print.test.ts` cover it. A document
  that goes to an address ending in `/favicon.ico` hung in the same way:
  Playwright aborts such a request before any route sees it, so the worker
  watches for that navigation over the DevTools protocol.
- **Reproduced:** yes, without load — a redirect at 0 ms gave `render_timeout` after
  31 s; at 60 ms, after `load`, the page finished in 1.2 s. The unchanged case gave
  `render_timeout` in 2 of 2 runs under `--burners 12` and `30`, and still had not
  loaded after 119 s with a longer limit, so a longer wait does not help. The
  count of 0 itself needs the hard stop to win and was not hit.
- **Stress:** `bun scripts/test-under-contention.ts --core N --burners K -- bun test
  --cwd apps/backend --preload ../../tests/setup-node.ts
  ./src/core/transcript-artifacts/preview-escape.test.ts -t "process isolation"`
  with K of 12 (twice), 20 and 30: 4 of 4 ended with `policy_denied`. The new case
  fails on the old code after 5.4 s.
