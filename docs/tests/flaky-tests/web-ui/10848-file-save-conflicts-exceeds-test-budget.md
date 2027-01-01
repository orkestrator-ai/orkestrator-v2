# File save conflict browser journey ran out its 120 s test budget

- **ID:** 10848
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `file save conflicts preserve both versions through comparison, recovery and navigation`
- **Owning file:** `e2e/agent-testing/file-save-conflicts.spec.ts:27`
- **Base commit:** `e8955630f` (seen on `transcript-scroll-fixes-41f050db1526-r1` at `860ce19dd`)
- **Host:** Linux, 16 cores, no access to the Docker socket

## Observation

A build pipeline's Test step ran `mise run test:agent:browser:isolated`: three
profiles side by side, one worker each. This case ended after 156 s with
`Test timeout of 120000ms exceeded`. Its profile finished with 35 passed,
146 skipped and this one failed.

The report names no step. The page snapshot shows no environments, and the
screenshot shows the case's second environment gone and its first one being
removed, so the clean-up in `finally` was running. Whether the body had passed
by then is not known: an error thrown in it would have been hidden by the
timeout. The trace exceeded the sanitizer's 64 MiB limit and was removed.

Load was not recorded at the failure. The page showed the CPU at 100%, and the
15-minute average was 82 when the run had just ended.

## Rerun

The whole owning file passed alone on a fresh `--fixture --headless
--no-agent-credentials --agent-platforms codex` profile, one worker, load
average 34 to 50. This case took 39.1 s and the file's other case 26.7 s.

```sh
bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts --workers=1 e2e/agent-testing/file-save-conflicts.spec.ts
```

## Assessment

The branch changes transcript scrolling, and this case opens files, not a
transcript. A slow host is the likely cause, not a proved one. The capped file
tree journey ran out the same budget in
[2930](../previews-annotations-and-gateway/2930-capped-file-tree-exceeds-test-budget.md).
No test, wait or budget was changed.

The run used the suite's old module route, which made three Playwright calls for
each module and slowed every page load on a busy host.
[10725](10725-graph-node-click-outside-the-canvas.md) measured and replaced it, and
is a likely cause here too. This case stays open until it is repeated under load
with the new route.

## Resolution (2027-01-01)

- **Root cause:** an app fault in this journey. Opening a file before the environment's
  stored tab layout had been read put the tab on screen, but `startPaneLayoutPersistence`
  then took the whole screen for the stored layout, so the tab was never saved. The reload
  in this case lost the tab, and the wait for **Recreate file** after it could not succeed.
  Outside the test, a user who opened a file that early lost its tab on a reload, and the
  app's next layout edit read the tab as one removed elsewhere.
- **Why the report named no step:** the clean-up was in a `finally`. When the test's limit
  passes there, Playwright reports the limit and drops the error the body had thrown. A
  small probe showed this: with `finally`, the clean-up's own request was reported in
  place of the step that had failed.
- **Fix:** hydration keeps what the backend really held, and a tab added during the read is
  saved over it. A container environment's layout also takes its container id then, without
  which the backend refuses the save. The case registers its clean-up with the `cleanup`
  fixture, so a failure in the body is reported as itself. Every failed case also prints
  which step it was in and where its time went (`step-times-report.ts`). No assertion, wait
  or limit in the case changed.
- **Reproduced:** yes, the lost tab. In a temporary copy of the case, each backend request
  was held for up to 4 s and the page was stalled for up to 2.5 s at a time, at random from
  fixed seeds. Before the fix 8 of the 14 finished runs failed, all at the second
  **Recreate file** wait after the reload. In all eight request logs the environment's only
  layout save came after the reload and did not hold the tab. After the fix the same 16 seeds passed 16 of 16.
  `mise run test:prove` proved the tests in `pane-layout-persistence.test.ts` and
  `TerminalContainer.view.test.tsx`.
- **Not shown:** that the run of 2026-12-31 failed for this reason. It kept no trace and
  named no step. Its snapshot, taken during clean-up after the limit had passed, fits this
  cause and does not prove it. The reproduced failures ended after 63 to 82 s, not at 120 s.
- **Ruled out as enough on its own:** plain load and the old module route. With up to ten busy
  processes a core, no run with either route took longer than 52 s. Only a page slowed eight times by the browser's own CPU throttling went past 120 s
  (127 to 190 s in its four passing runs), with no step stuck.
- **Stress:** four cores shared with 24 busy processes, each in its own session (load
  average 76 at the end, on 16 cores), one worker:
  `bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts --workers=1 --repeat-each=8 file-save-conflicts.spec.ts -g "file save conflicts"`
  passed 8 of 8 in 28 to 33 s.
- **Still catches its own fault:** with the save's check of the file on disk removed, the
  case failed at the first wait for the conflict banner.

If this case fails again, the log names the step. Record that step here.
