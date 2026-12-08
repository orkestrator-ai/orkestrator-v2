# Collapsing finished Notes loses the graph's horizontal pan in the browser aggregate

- **ID:** 9946
- **Status:** resolved
- **Date observed:** 2026-11-12
- **Base:** `acc3d6834cafd02e76729958b25078c7337253b0` (`main`).
- **Observed head:** `83984fd3d` on branch `fix-flaky-tests-400972eda2c6-r1`.
  The branch changes transcript code (`VirtualizedMessageList.tsx`,
  `useNativeAgentSession.ts`, `useAutoLoadEarlier.ts`), the ToolGroupFold and
  TranscriptPaging specs, backend and CLI tests, and documentation; nothing
  the pipeline flow view or its fixture imports.
- **Test:** `collapsing finished Notes preserves the reader's pan and panel position`
  (`e2e/PipelineFlow.spec.ts:1069`)
- **Browser:** Chromium, `desktop-chromium` project.

## Symptom

After the Pipeline section is collapsed and reopened, the poll for the flow
viewport's `scrollLeft` read 2503 instead of 0 for its whole 5 s budget
(line 1090). The overview's `scrollTop` (40) had already been restored on the
line before.

## Runs

macOS host, 18 cores, shared with other worktrees (load average 11 to 14
during the run):

- `ORKESTRATOR_E2E_PORT=1496 mise run test:logged -- --name browser -- mise run test:browser`
  (default workers): 1,726 passed, 154 skipped, 2 failed (this case and
  [9947](../environments-and-containers/9947-github-cli-setup-poll-alert-under-load.md)),
  20.9 min. Evidence:
  `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.1lmH9a/browser.log.gz`.
- `ORKESTRATOR_E2E_PORT=1496 mise run test:logged -- --name pipelineflow-alone -- bunx playwright test --config e2e/playwright.config.ts e2e/PipelineFlow.spec.ts --retries=0`:
  the complete owning file passed (61.6 s).

## Hypothesis

Unconfirmed. 2503 px looks like the graph's own initial scroll toward its
active or final stage, landing after the test set `scrollLeft = 0`, so on a
loaded page the reopened graph re-applied its initial placement instead of
the reader's pan. Not investigated further in the change that observed it.

## Triage note (2026-11-15)

Changed, unverified. The hypothesis is refined from the code: `FlowViewport` saves the reader's pan only from its `onScroll` handler, and the browser delivers that event a frame after `scrollLeft = 0`. The test collapsed the graph through a programmatic click in the next `evaluate`. On a loaded page that ran before the frame, so the graph unmounted with the landing's 2503 px still saved, and the reopened graph restored it. `e2e/PipelineFlow.spec.ts` now resolves each pan (`scrollLeft` 0, overview `scrollTop` 40) only once that element's `scroll` event has fired. Assertions are unchanged. A user cannot pan and collapse within one frame, so this is not treated as a product race. The spec was not run. Stays `open` until a browser run confirms it.

## Resolution (2026-12-08)

- **Root cause:** confirmed as the triage note describes. `FlowViewport`
  saves the reader's pan only from its `onScroll` handler, which the browser
  delivers a frame after `scrollLeft = 0`. The spec collapsed the Pipeline
  section in the next `evaluate`; on a loaded page that ran before the frame,
  so the graph unmounted with the landing's 2503 px still saved and the
  reopened graph restored it.
- **Fix:** `6302f96c6` (#2306, 2026-11-16) makes each pan in
  `e2e/PipelineFlow.spec.ts` resolve only once that element's `scroll` event
  has fired, before the collapse. Assertions are unchanged.
- **Reproduced:** yes — a temporary copy of the case (not committed) ran the old steps with the collapse in the same task as the pan,
  so it happens before the scroll event as on a loaded page:
  `bunx playwright test --config e2e/playwright.config.ts <copy> --project desktop-chromium --retries=0 --workers=1 --repeat-each=3`.
  The old order failed 3 of 3 with `Expected: 0, Received: 2503`, the recorded
  value; the fixed order passed 3 of 3 in the same run.
- **Stress:** `mise run test:logged -- --name s9946 -- bun scripts/test-under-contention.ts --core 7 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/PipelineFlow.spec.ts --project desktop-chromium -g "collapsing finished Notes" --repeat-each=15 --retries=0 --workers=1`
  passed (exit 0 with `--retries=0`, 275.0 s; the logged runner deleted the passing output, so no per-run count was kept) on Linux (12 cores).

## Validation evidence (2026-12-08)

Both the temporary reproduction and the contention run used base `922113751`.
