# Relayed-events spec: second leaf terminal's output missing, and a startup reload race

- **ID:** 10217
- **Status:** open
- **Date observed:** 2026-12-09 (terminal symptom first recorded 2026-12-07 and 2026-12-08)
- **Branch base:** `c99e02ba0c402d1128360f123031099f24ce8fb7`
- **Test:** `main takes a node's relayed events only for the windows listening`
- **File:** `e2e/agent-testing/relayed-events-electron.spec.ts:149`
- **Original command:** `ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name relayed-events -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/relayed-events-electron.spec.ts`, one Playwright worker, macOS 27.2 on Apple silicon (18 cores).

## Symptoms

1. **Second leaf terminal's output never reaches the window** (still open).
   Recorded by the ui-performance 1003 build (2 of 3 solo runs at base
   `8c206a56f`, load average 20 to 30) and the ui-performance 2002 build
   (solo on clean `origin/main` `c9a58b95e`): the poll for `LEAF-SECOND` in
   the second terminal's frames read `""` (see
   `git show 57152c1e1:plans/ui-performance/1003-launch-polish.md` and
   `git show 57152c1e1:plans/ui-performance/2002-startup-surface.md`). The spec's `finally`
   cleanup then threw `ENOTEMPTY` removing the leaf's directory, and that
   error replaced the assertion in the report. An interrupted fallback
   stream reproduces the missing live marker on demand. The earlier
   runs have no stream counts, so their trigger remains unconfirmed.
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
- A failed marker assertion stays the reported error. A best-effort
  `leaf-terminal-routes` attachment reports stream counts, per-terminal
  reconciles and output lengths, and marker presence only for the second
  terminal. Independent diagnostic reads preserve partial results and cancel
  stalled leaf requests.
- The spec checks that the second PTY accepted the write and uses a marker
  the shell must produce. It reads the leaf snapshot through the window's
  node scope after a reconciliation signal. The forced interruption now
  verifies snapshot recovery and requires a fresh marker to arrive live on
  the reopened stream. The focused desktop integration test checks that
  both terminals reconcile and receive fresh output on a single replacement
  stream over direct and relayed routes.

## Controlled reproduction of symptom 1

Reproduced: yes, with a forced fallback outage on macOS. The loopback proxy
closed the filtered SSE response and held the replacement until the leaf
reported `delivered: true` and its snapshot held `LEAF-SECOND`. With the
original live-only assertion, the second terminal's renderer buffer stayed
empty for the 30-second poll. The attachment recorded two streams and two
reconciles per terminal. The filtered stream does not replay PTY output
produced while disconnected. Main signals the renderer to recover from the
snapshot when the stream reopens.

The historical solo failures may have lost the stream around the write,
for example during a workspace grant reopen, or the shell may have failed
to produce output. The controlled run establishes the first mechanism
without establishing what triggered the earlier failures.

## Verification

The original startup and cleanup changes passed 5 of 5 solo runs at load
about 9, and 5 of 5 with 14 busy-loop workers (load 25 to 33). With recovery
and bounded diagnostics, the standalone spec passed all three cases on
macOS. All 15 cases passed over five repetitions under macOS contention
with 14 unpinned burners (`mise run test:contention -- --burners 14`, using
the same Playwright spec with `--repeat-each=5`). The desktop gateway
integration file passed all eight tests.
