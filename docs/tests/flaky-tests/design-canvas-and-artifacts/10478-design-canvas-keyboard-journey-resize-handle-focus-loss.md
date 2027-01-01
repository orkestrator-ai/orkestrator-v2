# Design canvas keyboard journey loses focus after a frame's resize handle

- **ID:** 10478
- **Status:** open
- **Date observed:** 2026-12-22
- **Test:** `keyboard-only journey keeps focus through acknowledgement, panels, culling and errors`
  (desktop-chromium)
- **File:** `e2e/DesignCanvasAccessibility.spec.ts:364`
- **Base:** `370b5d043f5c9b586692dc56a3d9385c5670a0b1`; observed at `3e2d0d7d8`,
  which changes no design canvas code or test.
- **Original command:** review preparation's `mise run test:browser` on a Linux
  arm64 worker, with one retry per test.
- **Failure:** at the journey's end, `expectFocusNeverLost` (line 260) found
  `["lost after button[Resize frame Homepage]"]` instead of `[]`, after 1.6 min.
  Suite: 2,284 passed, 1 flaky (this case), 8 failed, 179 skipped.
- **Reruns:** the runner's retry passed (1.2 min), as did the mobile project in
  the same run. The complete owning file then passed alone for desktop:
  `bunx playwright test --config e2e/playwright.config.ts
  e2e/DesignCanvasAccessibility.spec.ts --project=desktop-chromium --retries=0`.
- **Hypothesis:** none established. The watcher records a loss once focus has
  been on `<body>` for two animation frames and 100 ms, so either a loaded host
  stretched a brief handover past that, or the focused resize handle was removed
  and focus never came back. The second would affect users: the loss was not
  located in the journey, so check that first. Not reproduced; no assertion,
  timeout or skip changed.

## Recurrence: mobile, a different step (2026-12-22)

- **Project and step:** mobile-chromium, line 397. After Enter had expanded the
  `Homepage` frame, ArrowDown did not move focus to the `title (h1)` layer row.
- **Base:** `27af89592f8991677eaad066eafa124a015a9544`; observed at
  `d3895aa997098926d7fde38add18ab6a6f4eb093`, which changes no design canvas code
  or test. `mise run flaky:recurrence -- 10478 --base 27af89592` reports the case
  open.
- **Original command:** review preparation's `mise run test:browser` on a macOS
  arm64 host, with one retry per test.
- **Failure:** `expectSettledFocus` (line 265) timed out after 30 s: the row was
  present in all 56 polls and `inactive` in each. Suite: 2,352 passed, 1 flaky
  (this case), 8 failed.
- **Reruns:** the runner's retry passed. The complete owning file then passed
  alone for mobile (5 passed, 4 skipped, 21.4 s, two workers, `--retries=0`), and
  so did this case by itself (17.2 s).
- **Note:** the step and the assertion differ from the first observation, so the
  two may not share a cause. A key press that arrives while the expanded rows are
  still being rendered would explain this one; that is not established.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

Not examined: a component browser spec outside the whole-app suites this sweep
covered.

## Recurrence: mobile, deadline on an overloaded host (2026-12-31)

`mise run test:browser` in the Test step of `flaky-app-tests-10c342c8be06-r1` at
`01c704c19`, merge base `fdc1f5c3e`, on a 16-core x64 Linux machine. The branch changes no
design canvas code or test. `mise run flaky:recurrence -- 10478 --base
fdc1f5c3e --registry-ref origin/main` reports the case open.

- **Failure:** mobile-chromium, both attempts, `Test timeout of 180000ms
  exceeded`: in `keyboard.type` (line 521), then on the retry in
  `keyboard.press` (line 412). Neither focus assertion failed.
- **Host:** the traces show every step slow, not one stalled: typing 14
  characters took 15.1 s and 53.7 s. The suite took 3,148 s, against 1,429 s
  on the same branch at `a93b8bee9` an hour earlier, where this test passed. The
  15-minute load average was 94 just after the suite ended, from other projects'
  builds and tests.
- **Reruns:** the complete owning file has not been rerun alone.
- **Note:** a third symptom, explained by the host; it says nothing about the
  two focus losses above. No assertion, timeout or skip changed here.
- **Since settled:** the run predates the 360 s limit this journey now has
  (`8bd1806d5`, #3139; see "Time limits" in the next section). It does not keep
  the case open; only the mobile ArrowDown record does.

## The lost focus is explained and fixed (2026-12-31)

- **Observed on:** base `fb076263b`, ten workers on seven cores: the desktop case
  failed once with the recorded `lost after button[Resize frame Homepage]`.
- **Cause:** the test, not the canvas. The resize handle is the last control on
  the page. Tab from there leaves the page, focus rests on `<body>`, and the next
  Tab starts again at the top. The watcher counts a stay on `<body>` of more than
  100 ms as a loss. On a fast machine the next Tab comes sooner.
- **Fix:** the watcher ignores a stay that a Tab press caused while the control was
  still on the page. A control that disappears under the focus is still a loss;
  this was checked by removing a focused button.
- **Reproduced:** yes — with 160 ms after each Tab the old test failed with the
  recorded message and the new one passed.
- **Time limits:** in the same runs this journey and the ones at 200%, 400% and
  320 px ran out of their 180 and 120 s. Their traces show several hundred steps,
  all finished and none stuck; the slowest were page loads and typing a colour (up
  to 31 s for 14 characters). The limits are now 360 and 240 s.
- **After:** this file and `SidebarCrossMachineSelect.spec.ts` ran three repeats per
  project with five workers on seven busy cores: 84 passed and none failed. The 12
  skips are the tests of this file that run on desktop only.

## The same watcher misjudged a stalled page (2026-12-31)

- **Observed on:** `98bc933bc`, in the run of the tests this change needs, four
  workers: `400% zoom: controls stay reachable and the keyboard journey works`
  failed with `lost after div[Exit preview mode]`. The runner's retry passed.
- **Cause:** the watcher. A closing menu gives focus back from a zero-delay timer.
  The trace shows about 450 ms between the end of the Enter press on that item and
  the next step, against a few milliseconds elsewhere, and focus on the menu's
  button when that step looked. The watcher allowed 100 ms of clock time, however
  little the page could do in it.
- **Fix:** the 100 ms count from the page's first idle moment after the focus went,
  when work that was already queued has run. After 2 s without one they count
  anyway, and the final check waits for a verdict that is still pending.
- **Reproduced:** yes, in a small page with the watcher of each version, five runs
  per case. Focus handed back late by a stalled page: the old watcher reported a
  loss 5 of 5, the new one 0 of 5. Both reported 5 of 5 for focus that never came
  back, also on a page that is never idle, and for focus that came back only after
  400 ms on an idle page. The journey itself was not repeated under load.

**Still open because** of the mobile record of 2026-12-22, where ArrowDown did not
move focus to the `title (h1)` row. It did not happen in eleven mobile runs under
load and has no known cause.
