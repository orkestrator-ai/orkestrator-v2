# Annotation result-capture cleanup cancels with a stale request revision (`e2e/agent-testing/web-annotations-electron.spec.ts`)

- **ID:** 9805
- **Status:** resolved
- **Date observed:** 2026-11-16 (read from CI artifacts while closing to-do
  0044 (retired) task 9; base `a0920f1a7`)
- **Test:** `result captures label stability and comparison differences, and Show on page reports an expired sign-in redirect`
- **File:** `e2e/agent-testing/web-annotations-electron.spec.ts` (the case's
  `finally` cleanups; at the failing commit `:2898`, cleanup at `:2672`)
- **Original command:** `.github/workflows/electron-qualification.yml`,
  `xvfb-run -a mise run test:logged -- --name electron-suite -- mise run test:agent:electron`,
  run 43784353265 (pull request #2306, branch
  `fix-flaky-tests-57033d2a4f0e-r1`, head `fb38b1098`), 2026-11-16.
- **Worker configuration:** GitHub `ubuntu-latest`, Xvfb, Playwright 1.65.0,
  one worker, the whole Electron suite.
- **Failure:** after 19.1 s, `GatewayHttpError: Web annotation revision
  conflict: request revision 9 is stale (current 10)` (`code: conflict`) from
  `request_cancel` in the cleanup, which reads the request with
  `requestGet` and then cancels it with `expectedRevision: latest.revision`.
  Suite counts: 50 passed, 10 failed, 25 skipped. #2306 touched no
  annotation file.
- **Reruns:** the case passed in the other six runs of the same job (2026-11-15
  to 2026-11-16, including the scheduled run on `main` at `da2561021`), and in
  both complete headless runs of the owning file alone on a 16-core x64 Linux machine on
  2026-11-16 at `a0920f1a7` (`q0044-electron-1116`, `q0044-electron-1116-2`;
  `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 unshare -rn … bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts --workers=1`).
- **Evidence:** the run's `electron-qualification-43784353265-1` artifact
  (`results.json`; kept 14 days).
- **Hypothesis:** something in the backend wrote the request (revision 9 to
  10) between the cleanup's read and its cancel, most likely the request's
  own reconciliation or result bookkeeping finishing after the comparisons.
  A user hitting the same race gets a conflict and retries; the cleanup does
  not. Not established: it has not been reproduced, so nothing was changed.
  A fix would retry the cancel once on `conflict` after re-reading, after
  first reproducing the conflict (for example by delaying the cancel).

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The owning spec changed in nine commits after the last observation (latest #2671 component groups, #2602 capture paint wait for 9806, #2559 focus diagnostics for 10057); none of them targets this symptom.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** whether something else revised the request between the cleanup's read and its cancel (an agent tab, a reload, the capture finishing), from the request's revision history in a failing run.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The comparison cleanup passed in `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=anno-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts --workers=1 --grep 'pins and Show on page|result captures label stability|capture pixels stay'` (2 passed, 1 unrelated pixel failure). The cancellation still checks the latest observed revision. Need the intervening writer and transition before deciding whether a conflict is safe to retry.

## Resolution (2026-12-30)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

- **Root cause:** a fault in the app that the cleanup also met. A held request's revision
  moves without any change a person could see: a sampler read revisions 5 to 9 in
  about 3 s with the state unchanged. A cancel names the revision last read, so
  one that lands after such a step was refused as stale. A user pressing Cancel
  on a waiting request could get the same conflict message.
- **Fix:** `RequestCard.tsx` reads the request again after a revision conflict and
  cancels the latest revision, at most five times, only when it is still active and
  in the same phase; a request that started meanwhile, or whose delivery became
  uncertain, is not stopped and the conflict is shown. A Stop that finds the
  request already stopping sends nothing more. The
  specs' five read-then-cancel steps use one helper, `cancelAnnotationRequest`
  (`web-annotations-support.ts`), which reads again only on that typed conflict,
  at most five times.
- **Reproduced:** yes — the new `RequestCard.test.tsx` case fails on the old code with
  the recorded conflict.
- **Stress:** the RequestCard files pass (22 cases). On this branch the whole
  `web-annotations-electron.spec.ts` passed (21 passed, 2 opt-in cases
  skipped), and `web-annotations-gateway.spec.ts` passed 4 of 4 runs (5 passed
  and 8 opt-in cases skipped in each).
