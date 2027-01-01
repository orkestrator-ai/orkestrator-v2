# Independent windows: the keyboard shortcuts search box was not found (`electron-main.spec.ts`)

- **ID:** 9815
- **Status:** resolved
- **Date observed:** 2026-11-16
- **Base:** `a8b89f1541e7abb6af36d45121593ae14640a3ca`.
- **Observed head:** branch `legacy-retirement-8d61cbbc6765-r1` at
  `110e89020`. The branch does not change the spec or
  `KeyboardShortcutsDialog.tsx`; it does change desktop connection code
  (`connection-manager.ts`, `connection-route-selection.ts`), which this
  test's two windows use.
- **Test:** `real Electron main process shares one backend across
  independent windows` in `e2e/agent-testing/electron-main.spec.ts` (line
  928; the failing step is in `testIndependentWindows`, line 613).
- **Failure:** after the Keyboard Shortcuts menu item was clicked,
  `expect(shortcutsDialog).toBeVisible()` passed, then
  `expect(getByRole('textbox', { name: 'Search keyboard shortcuts' })).toBeFocused()`
  failed after 5 s with "element(s) not found".
- **Original command:** `mise run test:agent:electron` with
  `ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1`, one worker, on a Linux host
  shared with other worktrees (72 passed, 3 failed, 5 skipped, 1 did not run;
  the other two failures were flake 9813 and the headless-only remote
  terminal link case described in
  [9811](../previews-annotations-and-gateway/9811-crashed-service-renderer-view-hidden-after-reload.md#note-on-headless-runs)).

## Observations

- 2026-11-16: failed once as above.
- 2026-11-16, same commit and mode, the test alone with
  `--repeat-each=3`: 3 passed.
- No earlier `test:agent:electron` log under `/tmp/orkestrator-test-run.*`
  on this host contains this assertion's failure. The review preparation run
  and the round 2 rerun on this branch passed it.

The failing run's screenshots and trace were overwritten by the alone rerun,
so what the dialog showed at the timeout is not known.

## Hypothesis (unproven)

The dialog's frame was visible before its contents (the search box) were in
the accessibility tree, and under the full suite's load that took longer
than the 5 s assertion budget. Nothing points at the shared backend or the
connection code, but the next failure should keep its trace before that is
ruled out.

## Recurrence and cause (2026-11-24)

The Electron qualification failed the same step on `main` at `a2609f28b` (run
45196609459, 2026-11-23; also in run 43840642859). `mise run flaky:recurrence
-- 9815 --base a2609f28b --registry-ref origin/main` answered "open".

The run's log and screenshot answer the hypothesis above: the search box is
drawn and holds the caret, but the "GitHub CLI not found" alert was open too.
An alert dialog hides the rest of the page from role queries, so the box was
"not found". The startup-dialog handler did run ("found ... Continue without
GitHub CLI, intercepting action"), but the shortcuts dialog's overlay covers
that button, so its click never landed and Playwright waited for it to hide
for the rest of the 30 s.

## Fix (2026-11-24)

`dismissStartupDialogsOnPage` (`e2e/agent-testing/electron-startup-dialogs.ts`)
falls back to a dispatched click when the pointer click does not land.

- **Reproduced:** no (the alert's timing against the menu item); the handler's
  fallback is covered by `electron-startup-dialogs.test.ts`.
- **Stays open** until the Electron qualification passes the step.

## Resolution (2026-12-08)

- **Root cause:** the "GitHub CLI not found" alert opened while the Keyboard
  Shortcuts dialog was open. The alert hid the search box from role queries,
  and the startup-dialog handler's pointer click on `Continue without GitHub
  CLI` could not land through the shortcuts overlay, so Playwright waited for
  it to hide for the rest of the 30 s.
- **Fix:** `2478cf993` (#2558): `dismissStartupDialogsOnPage`
  (`e2e/agent-testing/electron-startup-dialogs.ts`) bounds the pointer click
  and falls back to a dispatched click.
- **Reproduced:** no — the alert's timing against the menu item was not
  forced; the handler's fallback is covered by `electron-startup-dialogs.test.ts`.
  Proven by the passing runs only, which is weaker evidence.
- **Stress:** the seven Electron qualification runs listed below, 7 of 7 passed. No
  stress run was made on this host: `electron-main.spec.ts` shows its windows
  on macOS, and this sweep runs only hidden-window Electron specs here.

## Qualification evidence (2026-12-08)

The case stayed open only for an Electron qualification run that passes the
step. Seven runs of `.github/workflows/electron-qualification.yml` (the whole
`mise run test:agent:electron` suite under `xvfb-run` on `ubuntu-latest`, one
worker) have run since, every one on a head that contains the fix
(`git merge-base --is-ancestor 2478cf993 <head>`), and
`real Electron main process shares one backend across independent windows`
passed in all seven, first attempt, no retries. Their `results.json`
artifacts were read for this resolution.

| Run | Date | Event | Head | Result for this test |
| --- | --- | --- | --- | --- |
| 45517819970 | 2026-11-25 | pull request (`fix-failing-ci-9dd12337882d-r1`, the fix's own branch) | `a371c9e9d2` | passed |
| 46091207436 | 2026-11-28 | pull request | `fb6d5d5e97` | passed |
| 46450708732 | 2026-11-30 | weekly schedule on `main` | `53a82bbb79` | passed |
| 47592531531 | 2026-12-06 | pull request | `98e9541726` | passed |
| 47639200085 | 2026-12-06 | pull request | `da1dbace33` | passed |
| 47649684107 | 2026-12-06 | pull request | `009ff3685c` | passed |
| 47853451976 | 2026-12-07 | weekly schedule on `main` | `1ab38ccb2b` | passed |

## Recurrence and second resolution (2026-12-31)

`mise run test:agent:electron` in the Test step of `flaky-app-tests-10c342c8be06-r1`
at `01c704c19`, merge base `fdc1f5c3e`, on a 16-core x64 Linux machine, beside
`mise run test` and other projects' builds. The same test failed at line 775:
after `Escape`, `expect(shortcutsDialog).toHaveCount(0)` still found the dialog
30 s later.
94 passed, 2 failed (the other is
[10845](10845-startup-handoff-renderer-build-timeout.md)), 7 skipped.
`mise run flaky:recurrence -- 9815 --base fdc1f5c3e --registry-ref origin/main`
reported a real recurrence.

- **Root cause:** the same alert, one step later. The trace shows `Escape`
  pressed at 14.36 s, and the startup-dialog handler finding `Continue without
  GitHub CLI` 0.17 s after it. The alert had opened over the shortcuts dialog
  and took the key. The handler then dismissed the alert with the dispatched
  click of the first fix, and the shortcuts dialog stayed open, focused. The
  handlers run only for locator actions and assertions, so they cannot protect a
  raw `keyboard.press`.
- **Fix:** the test waits for the alert to open and be dismissed before it
  opens the shortcuts dialog (`waitForGitHubCliDialog` in
  `e2e/agent-testing/electron-startup-dialogs.ts`, the wait that resolved
  [2390](../previews-annotations-and-gateway/2390-remote-terminal-link-hover-new-window.md),
  now shared). No assertion or timeout changed.
- **Reproduced:** no; the trace of the failed run is the evidence.
- **Stress:** none run.
