# Relayed-events spec: second leaf terminal's output missing, and a startup reload race

- **ID:** 10217
- **Status:** open
- **Date observed:** 2026-12-09 (terminal symptom first recorded 2026-12-07 and 2026-12-08)
- **Branch base:** `c99e02ba0c402d1128360f123031099f24ce8fb7`
- **Test:** `main takes a node's relayed events only for the windows listening`
- **File:** `e2e/agent-testing/relayed-events-electron.spec.ts:132`
- **Original command:** `ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name relayed-events -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/relayed-events-electron.spec.ts`, one Playwright worker, macOS 27.2 on Apple silicon (18 cores).

## Symptoms

1. **Second leaf terminal's output never reaches the window** (still open).
   Recorded by the ui-performance 1003 build (2 of 3 solo runs at base
   `8c206a56f`, load average 20 to 30) and the ui-performance 2002 build
   (solo on clean `origin/main` `c9a58b95e`): the poll for `LEAF-SECOND` in
   the second terminal's frames read `""` (see
   `plans/ui-performance/1003-launch-polish.md` and
   `plans/ui-performance/2002-startup-surface.md`). The spec's `finally`
   cleanup then threw `ENOTEMPTY` removing the leaf's directory, and that
   error replaced the assertion in the report.
2. **Startup reload race** (fixed in this change). Main's first document is
   the startup document, tagged `orkestrator-startup=pending`
   (`apps/desktop/electron/startup-connection-gate.ts`, efficiency item
   3005); main loads the window again, untagged, once the Local backend is
   ready. The spec waited for any `http:` URL, so its `window.reload()` could
   land on the tagged document while main's own load was due. Observed on
   2026-12-09 as `page.navigate: net::ERR_ABORTED; maybe frame was detached?`
   at the reload (2 runs, one of them instrumented), and as `Renderer title stayed "Orkestrator AI" for
   60000 ms` (1 run), the window left on the connecting document.

## Reproduction attempts at the branch base

- First solo run with the original spec: failed with only `ENOTEMPTY` in the
  report (the body's outcome hidden).
- With the cleanup fixed, 22 further solo runs: 6 at load average about 9,
  6 with 14 busy-loop workers (load about 37), 10 with 24 workers (load up to
  79). Every run that got past startup (16) delivered `LEAF-SECOND` to the
  window. Failures were all startup: symptom 2 (2 runs; a third in a separate
  instrumented run), and "Orkestrator
  couldn't connect" in the first 4 runs at load 79 (the backend did not start;
  environmental, like [0470](0470-electron-launch-title-timeout-under-load.md)).
- An instrumented run recorded, for each terminal, the reconcile count at the
  moment `eventStreamReady` resolved: 1 for both (first 15 ms, second 3 ms,
  the second joined the one fallback stream in place). Readiness was honest:
  the path existed before the spec started and wrote to the shell.
- Forcing the workspace's direct-route probe past its 3-second timeout (a
  delayed `/__orkestrator/hello` on the leaf proxy) fails differently: `Leaf
  cannot be reached from this computer right now`. That path is not this
  symptom.

## Changes in this case's branch

- The cleanup records the body's failure, retries the directory removal
  (`maxRetries: 10`), and reports a cleanup error only when the body passed;
  otherwise it becomes a `cleanup-failed` attachment beside the original
  failure (checked by injecting an assertion failure and an undeletable
  directory: the report showed the assertion, then the `EACCES`).
- The spec waits for main's untagged workspace document before its reload
  (symptom 2).
- When the `LEAF-SECOND` poll fails, the error and a `leaf-terminal-routes`
  attachment carry content-free counts: terminal streams the proxy saw, and
  per terminal the window's reconciles and text length, the leaf's own
  output length, and whether the leaf's buffer holds the marker. That says
  whether the shell never produced it (leaf side) or the relay lost it, and
  whether the fallback stream reopened.

## Hypotheses still open for symptom 1

- The fallback stream was suspended and reopened (a workspace grant reopen
  after the workspace's main stream failed, `workspaceUnavailable`) around the
  write. Terminal output is not replayed, so output emitted in that gap is
  only recoverable from the snapshot, which the spec does not read. The new
  diagnostics would show `terminalStreams: 2` and two reconciles.
- The shell produced no output in time on that host (the leaf's buffer
  would lack the marker). Unlikely within the 30-second poll, but not ruled
  out.
- Neither is established; the next recurrence's diagnostics decide.

## Verification

With the three changes: 5 of 5 solo runs passed at load about 9, and 5 of 5
with 14 busy-loop workers (load 25 to 33).
