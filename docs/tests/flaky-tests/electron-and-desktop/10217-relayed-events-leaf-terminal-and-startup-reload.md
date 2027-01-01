# Relayed-events spec: second leaf terminal's output missing, and a startup reload race

- **ID:** 10217
- **Status:** open
- **Date observed:** 2026-12-09 (terminal symptom first recorded 2026-12-07 and 2026-12-08)
- **Branch base:** `c99e02ba0c402d1128360f123031099f24ce8fb7`
- **Test:** `main takes a node's relayed events only for the windows listening`
- **File:** `e2e/agent-testing/relayed-events-electron.spec.ts:151` (line 149 before #2747 added imports)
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

## Reproduction attempt on 2026-12-11: terminal symptom not reproduced

Base `69d1013513d1fd6336385285997d3119fe7fec19`, macOS 27.2 on Apple silicon
(18 cores), one Playwright worker. The host was already busy with other work:
load average 8 to 45 before any burners started. Burners were unpinned
(`scripts/test-under-contention.ts` cannot pin on macOS). Each command below
ran once and passed unless noted.

| # | Spec | Product sources | Condition | Command | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | current | `69d101351` | solo, load about 27 | `ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name relayed-events-1 -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/relayed-events-electron.spec.ts` | 3 of 3 tests passed |
| 2 | current | `69d101351` | 14 burners | `ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name relayed-events-burn14 -- bun scripts/test-under-contention.ts --burners 14 -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/relayed-events-electron.spec.ts --grep "main takes" --repeat-each=10` | 10 of 10 passed |
| 3 | current, plus an uncommitted probe after the `LEAF-LIVE` assertion | `69d101351` | 24 burners, load 56 to 71 at the probe | as row 2 with `--burners 24` | 10 of 10 passed |
| 4 | `c9a58b95e` (the version that failed on 2026-12-08), with only its startup wait and directory removal fixed and a probe added | `69d101351` | solo, load 13 to 27 | as row 2 without the contention wrapper, `--repeat-each=5` | 5 of 5 passed |
| 5 | as row 4 | `c9a58b95e` (`apps/desktop/electron`, `apps/desktop/scripts`, `apps/backend/src`, `packages/protocol/src` and `apps/web/src` checked out from it) | solo, load about 8 | as row 4 | 5 of 5 passed |
| 6 | as row 4 | as row 5 | 14 burners, load 15 to 27 at the probe | as row 2 | 10 of 10 passed |
| 7 | `c9a58b95e` with its original startup wait (only the directory removal fixed, probe added) | as row 5 | 14 burners, load 32 to 70 at the probe | as row 2 | 6 passed; 4 failed at the startup reload with `page.navigate: net::ERR_ABORTED; maybe frame was detached?` (symptom 2) |
| 8 | current | `69d101351`, restored | solo, load about 36 | as row 1 | 3 of 3 tests passed |

Rows 4 to 7 used temporary copies that were not committed; the worktree was
restored to the base before row 8.

What the probes recorded, in all 36 runs that got past startup (rows 3 to 7):

- The probe ran just after the live assertion (`LEAF-LIVE` in row 3,
  `LEAF-SECOND` in rows 4 to 7). The marker had arrived on the first filtered
  stream without snapshot recovery. The probe recorded `streams=1` and one
  reconcile per terminal from readiness. The current spec in row 3 then
  forced a disconnect and verified snapshot recovery of
  `LEAF-SECOND`, a replacement stream, and live delivery of `LEAF-RESUMED`.
- The leaf's snapshot always held the marker, and the window's live text
  matched the snapshot's length (434 or 460 bytes; one run at load 70 had
  only 18 bytes of shell output, marker included).
- The `LEAF-LIVE` marker reached the window 112 to 122 ms after the write
  (row 3).

Conclusions:

- **Symptom 1 did not reproduce in 48 runs past startup**, under load up to
  about 70. That includes 21 runs that reached the terminal assertion with
  selected product sources from `c9a58b95e` and modified specs (rows 5 to 7).
  The 2026-12-08 solo failure was on clean `c9a58b95e`. The 2-of-3 solo
  failures on 2026-12-07 used the different base `8c206a56f`. The forced
  stream outage above remains the only demonstrated mechanism, and the
  current spec verifies recovery from it.
- **Symptom 2 reproduced on demand** with the original startup wait (4 of
  10 runs, row 7). The current spec's wait for main's untagged document
  prevented it in all 22 current-spec runs (rows 1 to 3 and 8), and in the
  20 old-spec runs that used the fixed wait (rows 4 to 6).
- If symptom 1 recurs, interpret the `leaf-terminal-routes` attachment
  alongside the failed marker assertion and any counts recorded before
  that marker was written.
  - `leafHasMarker: false` means the marker was absent from the captured
    leaf snapshot. The shell may have emitted no marker, or the snapshot
    may have truncated it. The attachment omits the snapshot's truncation
    flag, so look for corroborating evidence before concluding what the
    shell emitted.
  - `terminalStreams` counts requests seen by the proxy, and `reconciles`
    counts desync signals seen by each renderer terminal as of capture.
    For an initial `LEAF-LIVE` failure, counts of 1 with the marker present
    on the leaf show that no replacement request or additional signal was
    observed by capture. Counts can rise during the expected reopen for
    `LEAF-SECOND`. For a `LEAF-RESUMED` failure, those higher counts may
    reflect the already completed recovery. Use changes from the pre-write
    counts and the assertion's expected delivery path to narrow the
    investigation.
- The case stays open. The terminal symptom's trigger is still unconfirmed.

## macOS investigation (2026-12-16, still open)

Base `fc552f5ce`, macOS arm64, 10 logical CPUs. Two of two relayed-events
journeys passed in the [0470](0470-electron-launch-title-timeout-under-load.md)
baseline with four unpinned burners. That command ran at a one-minute load
average of 10.03 at start and 26.80 at completion. The following logged
run passed all 15 tests in 297.3 s, including 9/9 in this file.

```sh
ORKESTRATOR_HOST_REACHABILITY_CHECK=off ORKESTRATOR_AGENT_TEST_RUN_ID=c28e-boundary-relay mise run test:logged -- --name boundary-relay -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts renderer-log-boundary-electron.spec.ts relayed-events-electron.spec.ts --workers=1 --repeat-each=3 --retries=0
```

All five journeys verified delivery before the forced outage, recovery of
`LEAF-SECOND` via the snapshot and fresh `LEAF-RESUMED` output on the
replacement stream. None reproduced the unexpected missing marker. The
forced outage is already covered. To distinguish a lost stream from missing
shell output on a spontaneous failure, collect the failed marker name,
`leaf-terminal-routes`, the pre-write stream and reconciliation counts, and
whether the snapshot was truncated. No evidence here supports changing
the product or weakening the live output check.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

`main takes a node's relayed events…` passed 9 of 9 on Linux under Xvfb. The spec's
Vite server now has a private cache ([10160](10160-local-gateway-vite-outdated-optimize-dep.md)),
which removes one way its window could stay on the start screen; it does not
explain missing terminal output. Needs the `leaf-terminal-routes` attachment from a
failing run.
