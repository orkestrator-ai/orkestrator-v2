# Private design open action absent after a narrow-layout rename

- **ID:** 9868
- **Status:** resolved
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

## Sweep runs on Linux (2026-12-08): separate whole-test timeout

Six runs of the complete owner on Linux (omarchy-hp, 12 cores, headless,
credential-free), base `922113751`, each
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name design-isolated-N -- mise run test:agent:design:isolated --no-agent-credentials --no-host-seed --agent-platforms codex`
on a fresh disposable profile (one worker); no renderer source was edited
during any run.

- Runs 1 to 5: this test passed.
- Run 6: `Test timeout of 120000ms exceeded`, with no step named in the error.
  The same run took 9.6 min (run 4: 3.6 min), and the host's load average was
  18.9, 29.7 and 28.0 (1, 5, 15 min) when read just after it; the trace
  exceeded the 64 MiB sanitization bound and was removed at teardown.

The relationship between run 6 and the original missing `Open beside` action
is unknown. Run 6 gives no step-level evidence, and the Vite reload
hypothesis remains unconfirmed. Case 9868 stays open.

**Needed:** a recurrence that names its step, or a run that triggers a Vite
reload between the rename and `Open beside` to show whether a reload alone
produces the original symptom.

## Resolution (2026-12-16)

- **Base:** Linux `fc552f5ce0`, one worker, disposable credential-free Codex profiles, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Recurrence check against origin/main returned open.
- **Reproduced:** yes — a temporary copy let the import persist for 1.5 s and delayed `apply_pane_layout_intent` by 3 s from the imported tab close. `ORKESTRATOR_AGENT_TEST_PROFILE=qa-design-2a31ba7a ORKESTRATOR_AGENT_TEST_RUN_ID=qa-design-2a31ba7a-delay3 mise run test:logged -- --name rename9868 -- bunx playwright test --config e2e/agent-testing/delay.config.ts -g 'private canvases' --trace off --retries=0 --workers=1` failed 1/1 at the exact 15 s Open beside click. The renamed entry showed **Show open tab** (`orkestrator-test-run.S3UU4X/rename9868.log.gz`). The delay was in a temporary spec with the browser config's test match pointed at that copy.
- **Root cause:** Reload could restore an open tab before the close reached storage. The library then offered focus instead of split. No renderer edit was necessary. Delaying the legacy `save_pane_layout` did not intercept the actual write. That probe got past rename and exposed an obsolete quota assertion (`orkestrator-test-run.4n3CVi/rename9868.log.gz`). Reusing its full profile prevented fixture creation, so subsequent probes used a reset profile.
- **Separate timeout:** `mise run test:logged -- --name gateway0380 -- mise run test:agent:design:isolated --no-agent-credentials --no-host-seed --agent-platforms codex` failed 1/1 for this case at the quota fill loop (line 575 at base, `orkestrator-test-run.fwlMbz/gateway0380.log.gz`). That loop can issue 255 create requests. Even with the loop split out, a delayed close attempt with tracing on exhausted 120 s at Saved designs after the third reload (`orkestrator-test-run.TSmIBt/rename9868.log.gz`).
- **Fix:** Check that each tab is present and then absent in the backend layout across its close before reloading. The import and rename journey has its own 240 s watchdog and keeps the 15 s action bounds. Test quota separately. Since #2828 the launch reports a generic error, so check that alert together with the failed reservation, null canvas ID, full count and absent new entry before trashing a canvas and successfully creating another.
- **Stress:** Rename 2/2 (84.4 and 28.6 s). The same 3 s delay that failed before now passed 1/1 (104.0 s), showing zero Show open tab buttons. The quota case passed alongside it in 83.0 s. Temporary copy command: `ORKESTRATOR_AGENT_TEST_PROFILE=qa-design-2a31ba7a-c ORKESTRATOR_AGENT_TEST_RUN_ID=qa-design-2a31ba7a-c-delay mise run test:logged -- --name rename9868 -- bunx playwright test --config e2e/agent-testing/delay.config.ts -g 'private canvases' --trace off --retries=0 --workers=1`. Removed both temporary files. The committed quota test also passed 2/2 (77.9 and 49.7 s) with `ORKESTRATOR_AGENT_TEST_PROFILE=qa-design-2a31ba7a-c ORKESTRATOR_AGENT_TEST_RUN_ID=qa-design-2a31ba7a-c-focused mise run test:logged -- --name design-quota -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/design-canvas.spec.ts -g 'private canvases can be retired' --workers=1 --retries=0 --repeat-each=2`.
  Shared command: `ORKESTRATOR_AGENT_TEST_PROFILE=qa-design-2a31ba7a-b ORKESTRATOR_AGENT_TEST_RUN_ID=qa-design-2a31ba7a-b-focused mise run test:logged -- --name design-repeat -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/design-canvas.spec.ts -g 'real gateway|a guided design|private canvases survive' --repeat-each=2 --workers=1 --retries=0` passed 6/6 (454.2 s) under concurrent browser load. Profiles used `mise run dev:test --profile <profile> --fixture --no-agent-credentials --no-host-seed --agent-platforms codex --headless` and were stopped and reset.

## Full-file repetition (2026-12-16, review follow-up)

The whole owning file, unfiltered, ran twice with one worker and no retries
on a disposable credential-free profile, at commit `9fb17a07a`. The result
was 12 passed and 2 failed out of 14 executions. Both runs of `private canvases
survive reload and reopen beside after rename` and `private canvases can be
retired to recover quota` passed, and so did the tests after quota recovery,
apart from the image-brief test. That test fails on every run for an unrelated
reason, to-do [8387](../../../todo/design-canvas/8387-inactive-image-brief-test-predates-backend-launch.md).
The command, profile and the rest of the evidence are in
[0380](0380-design-text-fallback-pane-persistence.md#full-file-repetition-2026-12-16-review-follow-up).
