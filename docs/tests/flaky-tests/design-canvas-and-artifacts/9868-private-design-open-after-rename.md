# Private design open action absent after a narrow-layout rename

- **ID:** 9868
- **Status:** open
- **Date observed:** 2026-10-22
- **Test:** `private canvases survive reload and can be retired to recover quota`.
- **Owning file:** `e2e/agent-testing/design-canvas.spec.ts:239`.
- **Original command:** `mise run test:logged -- --name isolated-browser -- mise run test:agent:browser:isolated`.
- **Profile / branch:** credential-free Codex fixture `qa-browser-f042f724-984`,
  `fix-environment-indentation-fc91d4557412-r1` with sidebar review fixes.
- **Failure:** after switching to 720 × 900, renaming `Imported private canvas`
  and selecting the renamed entry, the `Open beside` action never appeared
  within 15 seconds (line 376). The full suite finished with 27 passed,
  42 opt-in skips and two failures; the other failure is existing case 0224.
- **Evidence:**
  `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.9o1S1h/isolated-browser.log.gz`
  and `output/agent-testing/qa-browser-f042f724-984/browser/artifacts/design-canvas-private-canv-b923a-be-retired-to-recover-quota/trace.zip`.
- **Owning-file rerun:** the complete unchanged design owner passed both tests
  (33.5 seconds) on fresh credential-free fixture `qa-sidebar-review-repro`:
  `ORKESTRATOR_AGENT_TEST_PROFILE=qa-sidebar-review-repro mise run test:logged -- --name design-owner-rerun -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/design-canvas.spec.ts`.
  Results: `output/agent-testing/qa-sidebar-review-repro/browser/results.json`.
- **Assessment:** intermittent in this validation. Production renderer sources
  were edited during the original aggregate run, so Vite refresh is a possible
  cause; this is unconfirmed. No source edits occurred during the passing owner
  rerun. No assertion, timeout or skip was weakened. Both profiles were stopped
  and reset.

## Triage note (2026-11-15)

Not changed. The `Open beside` action was missing for 15 s after a rename while renderer sources were being edited (Vite refresh), and the owner passed alone with frozen sources. No timed check in the spec is implicated. The Vite-reload explanation is unconfirmed, and the live suite was not run. Stays `open`.

## Sweep runs on Linux (2026-12-08): recurred under load, still open

Six runs of the complete owner on Linux (omarchy-hp, 12 cores, headless,
credential-free), base `922113751`, each
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name design-isolated-N -- mise run test:agent:design:isolated --no-agent-credentials --no-host-seed --agent-platforms codex`
on a fresh disposable profile (one worker); no renderer source was edited
during any run. `mise run flaky:recurrence -- 9868 --base 922113751 --registry-ref origin/main`
answered "open", so the failure below is a recurrence.

- Runs 1 to 5: this test passed.
- Run 6: `Test timeout of 120000ms exceeded`, with no step named in the error.
  The same run took 9.6 min (run 4: 3.6 min), and the host's load average was
  18.9, 29.7 and 28.0 (1, 5, 15 min) when read just after it; the trace
  exceeded the 64 MiB sanitization bound and was removed at teardown.

The original failure (no `Open beside` within 15 s after a rename, while
renderer sources were being edited) did not recur, and run 6 does not show
the same step. A Vite reload as the cause stays unconfirmed. Nothing was
changed: the test's 120 s budget was not raised.

**Needed:** a recurrence that names its step, or a run that triggers a Vite
reload between the rename and `Open beside` to show whether a reload alone
produces the original symptom.
