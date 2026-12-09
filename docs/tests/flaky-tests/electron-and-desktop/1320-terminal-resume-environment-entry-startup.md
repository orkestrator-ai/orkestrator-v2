# Terminal resume environment entry misses its startup deadline

- **ID:** 1320
- **Status:** resolved
- **Date observed:** 2026-10-30
- **Test:** `Electron keeps a lost terminal write fenced until Resume, without restarting the PTY`
- **File:** `e2e/agent-testing/terminal-input-resume-electron.spec.ts:100`
- **Original command:** `mise run test:logged -- --name agent-electron -- mise run test:agent:electron`
- **Failure:** preparation reported 43 passed, two skipped and one failed (730.1 s logged). `openEnvironment` timed out at `entry.click()` after 20 seconds. The locator log shows the startup handler dismissing `Continue Without GitHub CLI` before waiting for the environment entry again. This differs from the startup-title symptom in case 0470.
- **Owning file rerun:** `mise run test:logged -- --name terminal-resume-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/terminal-input-resume-electron.spec.ts --workers=1` passed unchanged (one test, 14.6 s logged).
- **Full rerun:** the exact original command passed (45 passed, two skipped, 398.0 s logged), including terminal resume and every annotation scenario.
- **Cause:** unconfirmed; the startup dialog coincided with the failed navigation. No assertion, timeout, skip, or terminal behavior changed.
- **Evidence:** preparation's `.orkestrator/review-artifacts/review-validation-a8c0e711-25a8-4c84-a30d-03f93a79008b/validation-06.stderr.txt` and bounded failure log `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.hnDoI9/`.

## 2026-11-04 qualification follow-up

Review preparation at `3e14a9bab` reported a different failure in the same test:
`Terminal input failed` never appeared, with the reachability dialog handler
running during the toast assertion. The round's exact Electron command rerun
finished with 29 passed, 11 failed, one skipped and 19 not run (636.3 s), and
this case failed earlier on the initial editor-text assertion. Evidence:
`/tmp/orkestrator-test-run.zRQGtm/agent-electron.log.gz`.

The owning file reproduced the editor-text failure alone. Qualification repairs
restore focus before raw input, wait for the empty editor's ruler rather than
the echoed shell command, and insert the initial text in one chunk so nvim's
per-keystroke redraws do not split it. Refocusing uses a trial click away from
the persistent toast followed by xterm textarea focus: a real click changes
vim's cursor. The exact saved-file and shell-PID assertions remain unchanged.

`mise run test:logged -- --name terminal-electron-owner -- bunx playwright test
--config e2e/agent-testing/playwright.electron.config.ts
e2e/agent-testing/terminal-input-resume-electron.spec.ts --workers=1` passed
(one test, 13.9 s) after these repairs. Earlier isolated failures are retained at
`/tmp/orkestrator-test-run.ey52za`, `/tmp/orkestrator-test-run.fbfqeI`,
`/tmp/orkestrator-test-run.SUsZf8` and `/tmp/orkestrator-test-run.bDd0iF`.
This does not establish the cause of the original environment-entry timeout;
case 1320 remains open for that distinct symptom.

## 2026-11-09 Vim readiness follow-up

Electron 45.2.3 qualification on mini at `4087ff472` reported 68 passed,
5 skipped and 1 failed with one worker (652.2 s): terminal resume waited for
`resume.txt` and `0,0-1`, but the empty editor displayed no ruler. The unchanged
owner reproduced the same assertion alone (1 failed, 13.6 s), so this symptom
is deterministic rather than a new flake recurrence. Mini uses `/usr/bin/vim`
9.1; `vim -u NONE -N -n -es -c 'set ruler?' -c 'qa!'` reports `noruler`.

The fixture now starts its editor with `-c "set ruler"`. It retains the
readiness assertion, saved-file check and same-shell PID checks. The owning
file passed with the change (1 passed, 14.2 s):
`ORKESTRATOR_AGENT_TEST_RUN_ID=address-terminal-fixed mise run test:logged -- --name address-electron-terminal-fixed -- mise run test:agent:electron -- e2e/agent-testing/terminal-input-resume-electron.spec.ts`.
This fixes the editor-default assumption without establishing a cause for the
original environment-entry symptom; case 1320 remains open.

Evidence: `output/agent-testing/electron-smoke/electron/results.json` and
`output/agent-testing/address-terminal-owner/electron/results.json`;
compressed logs under `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.0nN8YW/`
and `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.EXidlT/`.

The final exact Electron suite rerun with the ruler fixture passed (69 passed,
5 skipped, 611.7 s):
`ORKESTRATOR_AGENT_TEST_RUN_ID=address-electron-final mise run test:logged -- --name address-electron-final -- mise run test:agent:electron`.
Evidence: `output/agent-testing/address-electron-final/electron/results.json`.
An intervening adjacent-port setup failure is tracked separately as
[9902](../previews-annotations-and-gateway/9902-seeded-preview-adjacent-port-reservation.md).

## Partial change, 2026-11-15 (unverified, case stays open)

`terminal-input-resume-electron.spec.ts`: the page's default action timeout was 20 s and is now 60 s (actions auto-wait for actionability, so it only guards a hang); `openEnvironment` now waits for the environment entry to be visible after expanding the project (60 s) before it dismisses overlays and clicks. The recorded failure was `entry.click()` hitting its 20 s budget while a startup dialog handler ran; this removes that fixed budget, but the cause was never established and nothing was run, so the case is not marked resolved. The spec's `waitForTimeout(1_000)` before the lost-write fault is a pacing sleep and was not changed (there is no editor-idle signal to wait on yet).

## Recurrence (2026-12-06)

**Recurrence.** On `arktech-mini` (macOS 27.2, Apple silicon, 1920x1080
display, load average 11 to 21), branch based on `main` at `5124c9a58`
(`mise run flaky:recurrence -- 1320 --base 5124c9a58`: open, record as a
recurrence), with the spec's window hidden (`a55a1aebd`). The command was
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off ORKESTRATOR_AGENT_TEST_RUN_ID=resume-mac-x10
mise run test:logged -- --name resume-electron-x10 -- mise run test:agent:electron
terminal-input-resume-electron.spec.ts --repeat-each=10`, one worker. 9 passed
and 1 failed (run 7, 65.5 s; the others about 12 s each). `openEnvironment`
timed out after 60 s waiting for the environment entry, and the call log shows
the `Continue without GitHub CLI` handler running during that wait (gh is not
installed on this host). The failure screenshot shows the project row still
collapsed, with `Expand project origin` present.

**Root cause.** The trace (`output/agent-testing/resume-mac-x10/electron/`
artifacts, `repeat6`) shows `expect(expand.or(entry)).toBeVisible()` passing
at 80.20 s, then `expand.isVisible()` returning false at 80.21 s, so no
click was sent; the dialog handler clicked at 80.22 s. The startup dialog
opened between the two checks. A Radix modal marks the rest of the page
`aria-hidden`, which hides the sidebar button from `getByRole`, and
`isVisible()` neither waits nor runs locator handlers. So the spec skipped
the expand, the handler then dismissed the dialog, and nothing expanded the
project again. This is a spec race, not a product one: a startup dialog that
opens over the sidebar and takes the next click is how a modal behaves for a
user too.

**Reproduction.** A temporary edit (not committed) opened a stand-in modal
right after the `or` check: every `body` child `aria-hidden` and a
`Continue without GitHub CLI` button that removes it, which the spec's own
handler clicks. With the unchanged `openEnvironment`, 2 of 2 runs failed with
the recorded error and call log (`--repeat-each=2`, about 66 s each). With
the fix and the same injection, 2 of 2 passed. Waiting for the real dialog
instead did not reproduce: it does not open at that point in most runs.

## Resolution (2026-12-06)

**Fix** (`a16fe76cc`). `openEnvironment` retries inside
`expect(...).toPass({ timeout: 60_000 })`: click `Expand project` when it is
visible, then expect the entry visible within 5 s. The button is named
`Expand` only while the project is collapsed, so a retry cannot collapse it.
The 60 s budget, the entry assertion and every later check are unchanged.

**Verification.** On the fix (`a16fe76cc`), the same command with run ID
`resume-mac-final-x10`: 10 passed, 0 failed, 0 flaky (122.4 s; each run
11.6 to 12.1 s). Evidence: `output/agent-testing/resume-mac-final-x10/electron/results.json`.

The spec now opens a stand-in modal between the ready check and the first
expand attempt. It verifies that Expand drops out of role queries and that
the first environment can still be opened after the modal is dismissed.

The same one-shot `if (await expand.isVisible()) await expand.click()`
pattern is at about 50 other call sites under `e2e/` (`local-gateway-transport-electron.spec.ts`,
`terminal-mobile-panes.spec.ts`, `native-draft-attachments.spec.ts`,
`container-wiring-support.ts` and others); they were not changed here. A
Kanban ticket tracks them.

## Linux/Xvfb recurrence on 2026-12-06

The branch was based on `587da8f8c1a14cf50136c84078608b4549d1e415`.
`mise run flaky:recurrence -- 1320 --base 587da8f8c1a14cf50136c84078608b4549d1e415 --registry-ref origin/main`
confirmed that the base contains the prior fix (`0d2439d6d3`).

- **Test** `Electron keeps a lost terminal write fenced until Resume, without restarting the PTY` in `e2e/agent-testing/terminal-input-resume-electron.spec.ts:153`.
- **Run** `XDG_SESSION_TYPE=x11 GDK_BACKEND=x11 ORKESTRATOR_AGENT_TEST_RUN_ID=findings-2011-85ab3b mise run test:logged -- --name findings-electron -- env -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT xvfb-run -a mise run test:agent:electron` (one worker, 81 passed, six skipped, seven not run and two failed in 700.0 s).
- **Failure** At line 356, `locator.evaluate: Timeout 60000ms exceeded` while looking for `Expand project origin`. The test had passed its sidebar readiness check but had yet to install the stand-in startup dialog. The diagnostics reported a missing GitHub CLI. A real startup dialog could have hidden the locator in that interval. The cause of this occurrence remains unconfirmed.
- **Owning-file rerun** `XDG_SESSION_TYPE=x11 GDK_BACKEND=x11 ORKESTRATOR_AGENT_TEST_RUN_ID=findings-2011-terminal-recheck-85ab3b mise run test:logged -- --name findings-electron-terminal-recheck -- env -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT xvfb-run -a mise run test:agent:electron -- terminal-input-resume-electron.spec.ts` (one worker, one passed in 19.4 s).
- **Evidence** `output/agent-testing/findings-2011-85ab3b/electron/results.json` and the owning rerun's `output/agent-testing/findings-2011-terminal-recheck-85ab3b/electron/results.json`.

## macOS recurrence on 2026-12-08 (UI-performance 2002)

`mise run flaky:recurrence -- 1320 --base f30dc91ae`: open, record as a
recurrence.

- **Test** `Electron keeps a lost terminal write fenced until Resume, without restarting the PTY` in `e2e/agent-testing/terminal-input-resume-electron.spec.ts:153`.
- **Run** `ORKESTRATOR_HOST_REACHABILITY_CHECK=off ORKESTRATOR_AGENT_TEST_RUN_ID=ui2002-electron-full mise run test:logged -- --name agent-electron -- mise run test:agent:electron` on branch `ui-performance-startup-c9c40530f180-r1` (macOS 27.2, Apple silicon, shared host; one worker; 75 passed, 4 failed, 11 skipped, 6 did not run, 10.6 min).
- **Failure** A new variant at the stand-in step (line 351): `locator.click: Timeout 60000ms exceeded` with the call log `waiting for getByRole('button', { name: 'Dismiss test startup dialog', exact: true })`. The locator handler had fired, so the stand-in's button was visible, then it left the role tree before the handler's unbounded click resolved it. The diagnostics report `tool.missing tool=gh`, so the real "GitHub CLI not found" modal was due; a Radix modal marks the other `body` children (the stand-in `<dialog>` included) `aria-hidden`. Hypothesis, not established: the real modal opened inside the handler's window. The branch lets the sidebar be used while Docker is still being checked, which can move the spec's steps earlier relative to that modal.
- **Owning-file rerun** `ORKESTRATOR_HOST_REACHABILITY_CHECK=off ORKESTRATOR_AGENT_TEST_RUN_ID=ui2002-rerun-terminal-input-resume-electron mise run test:logged -- --name rerun-terminal-input-resume-electron -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts terminal-input-resume-electron.spec.ts`: 1 passed (17.6 s).
- **Evidence** `output/agent-testing/ui2002-electron-full/electron/` (results and trace) and `output/agent-testing/ui2002-rerun-terminal-input-resume-electron/electron/results.json`.
- **Possible fix, not made** Give the stand-in's handler the bounded click the shared startup-dialog handlers use, through a CSS locator that `aria-hidden` cannot hide (for example a `dispatchEvent("click")` on `dialog > button`). Not done here: it needs the failure reproduced first.

## Experiment setup (2026-12-08)

The December 8 experiments ran on macOS 27.2 (Apple silicon, Node 22.23.1,
load averages 25 to 30), with the spec's window hidden. The branch
`flaky-sweep-electron-fb66e2523dea-r1` was based on `main` at
`922113751`. Injections are temporary edits, never committed, applied by a
script under the worktree's git-ignored `output/`.

## Resolution (2026-12-08)

This covers the Linux/Xvfb recurrence above and the macOS one recorded on
2026-12-08 by the UI-performance 2002 branch
(`ui-performance-startup-c9c40530f180-r1`): the stand-in's
dismiss click waited 60 s for `getByRole('button', { name: 'Dismiss test
startup dialog', exact: true })` after a real startup modal hid it.

- **Root cause:** three spec races in the startup step, none in the product.
  1. *The project was not collapsed.* The sidebar collapses a project only
     once it has seen it with no environments (`collapseEmptyProjects`), and
     the test creates both environments right after adding the project. When
     the renderer never saw it empty, the project stayed expanded across the
     reload, `expand.or(entry)` passed on the entry, and the stand-in's
     `expand.evaluate` waited 60 s for an `Expand` button that does not
     exist. That is the Linux failure, and the ×10 run below met this state
     for real once (its run 9: the project collapsed only once the test made
     it).
  2. *A real modal over the stand-in.* The stand-in's locator handler clicked
     its role locator without a bound. When a real startup modal (GitHub CLI
     missing) opens after the handler started, the stand-in leaves the role
     tree, the click's retry cannot resolve it, and the click waits out the
     page's 60 s action timeout. That is the 2026-12-08 macOS failure.
  3. *The entry locator was not scoped.* `getByText(name).first()` also
     matched the workspace's own list of environments, so with the project
     collapsed the `or` matched two elements and failed strict mode at once.
     Seen in the first stress run of this fix (below), not in a recorded
     failure.
- **Fix:** `e2e/agent-testing/terminal-input-resume-electron.spec.ts`:
  - before the stand-in step, collapse the project and wait until `Expand`
    shows and the environment's row has left the sidebar, retried inside
    `toPass` (the role names change with the state, so a retry cannot
    reverse it);
  - install the stand-in through `button[aria-label="Expand project …"]`,
    which `aria-hidden` cannot hide;
  - bound the stand-in handler's click to 5 s and fall back to a dispatched
    click on the stand-in by CSS (`dialog[data-test-startup-stand-in]`), as
    the shared startup-dialog handlers do, and check by CSS that the stand-in
    is gone;
  - find the environment's row inside the sidebar list (`[data-sidebar-scroll]`).

  The 60 s budgets, the stand-in itself, the check that it hides `Expand` from
  role queries and every later terminal assertion are unchanged.
- **Reproduced:** yes, for 1 and 2.
  - 1: before the reload, expand the project and let the state persist.
    `main`'s spec failed with the Linux error and call log
    (`locator.evaluate: Timeout 60000ms exceeded`, `waiting for
    getByRole('button', { name: 'Expand project origin' })`, run
    `f1320-head-C`, 77 s). The fixed spec passed under the same injection
    (`f1320-fixed-C`, then `f1320-fixed2-C` 3 of 3).
  - 2: open a modal `<dialog>` with a `Continue without GitHub CLI` button,
    marking every other `body` child `aria-hidden`, when the pointer reaches
    the stand-in's dismiss button, so it lands during the handler's click.
    `main`'s spec failed with the macOS call log (`locator.click: Timeout
    60000ms exceeded`, `waiting for getByRole('button', { name: 'Dismiss
    test startup dialog', exact: true })`, run `f1320-head-B`, 76 s). The
    fixed spec passed (`f1320-fixed-B`, then `f1320-fixed2-B` 3 of 3).
  - A modal opened right after the ready check, with the project collapsed,
    did not reproduce anything on `main` (`f1320-head-A`, passed): the shared
    handler dismissed it while `evaluate` waited.
  - 3: not reproduced on `main`; it failed 1 of 10 in the stress run of the
    first version of this fix, whose trace shows the strict-mode error 10 ms
    into the ready check with the project collapsed.
- **Stress:**
  `ORKESTRATOR_AGENT_TEST_RUN_ID=f1320-fixed2-x10 mise run test:logged -- --name f1320-fixed2-x10 -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts terminal-input-resume-electron.spec.ts --repeat-each=10`
  passed 10 of 10 (277.6 s; each run 24.3 to 32.3 s; load average about 28).
  With the injections: 3 of 3 for each of 1 and 2 (`--repeat-each=3`).
  Evidence: `output/agent-testing/f1320-*/electron/results.json` in this
  worktree (git-ignored).

- **Deterministic dismiss overlap:** the committed spec opens a second
  modal after Playwright starts the stand-in's handler. The role locator
  disappears, the CSS-dispatched click removes the stand-in while the second
  modal is open, and the environment still opens. The hidden-window spec
  passed 3 of 3 with `--repeat-each=3`. Evidence:
  `output/agent-testing/review-address-terminal-overlap/electron/results.json`.

## Same pattern elsewhere (2026-12-09)

The other call sites that opened a project with a one-shot
`if (await expand.isVisible()) await expand.click()` (the list under
"Resolution (2026-12-06)" above) now go through one shared helper,
`expandProjectUntilVisible` in `e2e/agent-testing/sidebar-project.ts`. It
retries the expand inside `toPass` until the target (the environment entry,
or the `Collapse project …` button) is visible, closes a GitHub CLI, Docker
or reachability startup dialog it finds open at the start of each attempt
(plus any spec-specific labels it is given), and waits through an assertion
so the page's locator handlers still run. Each spec keeps its existing
budget; this spec's `openEnvironment` uses the helper with its 60 s budget.
`e2e/agent-testing/relayed-events-electron.spec.ts` was left to another
change. The helper's own spec, `e2e/sidebar-project-expand.spec.ts`, opens a
real modal `<dialog>` that marks the sidebar `aria-hidden` after the ready
check and checks the project still expands (12 passed across both component
projects). None of the converted live specs were rerun for this change.
