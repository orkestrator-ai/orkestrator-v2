# Inspector transcript: a reader's place across another node, restored short under WebKit

- **ID:** 9981
- **Status:** resolved
- **Date observed:** 2026-11-11
- **Base:** `14df965440e658e09a7b3ce03530bc1781ac2b01` (`main`).
- **Observed head:** `6cdc3e629` on branch `fix-failing-ci-fc33ea27615f-r1`,
  and the same spec with only a comment changed. The branch's spec change
  (a wheel retry in `wheelUpFromEnd`) runs before this assertion and does not
  touch it; the app code under test is unchanged.
- **Test:** `Build Pipeline keeps a reader's place across another node` and
  `Build Pipeline with a review report keeps a reader's place across another node`
- **File:** `e2e/InspectorTranscriptHide.spec.ts` (the assertion
  `expect(await firstVisibleFrame.evaluate((result) => result.top)).toBe(readerOffset)`
  after the stage tab is clicked again)
- **Browser:** Playwright WebKit (`ORKESTRATOR_E2E_BROWSER=webkit`), both
  viewport projects. Not seen in Chromium.

## Symptom

The transcript's offset in its first visible frame after returning from the
Ticket differs from the reader's settled offset recorded before. The received
value is the same in every failure for a given view and project, while the
expected value varies, as in resolved case
[6380](6380-inspector-transcript-hide-webkit-offset.md):

| View, project | Expected | Received |
| --- | --- | --- |
| Build Pipeline, `mobile-chromium` | 12051 to 12103 | 11550 |
| Build Pipeline with a review report, `desktop-chromium` | 12302 to 12345 | 12243 |
| Build Pipeline, `desktop-chromium` | 11051, 11056 | 10486 |

## Runs

All in Docker with `mcr.microsoft.com/playwright:v1.64.0-noble`, the host's
Playwright 1.65.0 (WebKit build 2388) and Bun 1.4.4, the worktree mounted at
its own path, `CI=1`:

```sh
ORKESTRATOR_E2E_BROWSER=webkit bun x playwright test --config e2e/playwright.config.ts e2e/InspectorTranscriptHide.spec.ts --workers=<n> --repeat-each=<r> [--grep "reader's place"]
```

- `6cdc3e629`'s spec, whole file, `--workers=2 --repeat-each=4`: 56 passed.
- `6cdc3e629`'s spec, `--grep "reader's place" --workers=2 --repeat-each=10`:
  32 passed, 8 failed, all at this assertion (4 in each view).
- The final spec (comment change only), whole file,
  `--workers=1 --repeat-each=4` (CI's worker count): 55 passed, 1 failed at
  this assertion (Build Pipeline, `mobile-chromium`, expected 12089, received
  11550).

Whether CI's Mobile shell (webkit) job hits it was not checked.

## Hypothesis

Unconfirmed. A fixed received value suggests the transcript returns to an
offset recorded earlier (or clamped to a fixed range), not the reader's
settled place. The reader's place is recorded after the wheel animation and
Virtuoso's correction settle (5 unchanged frames, from 6380), so the gap of
about 500 px is more than late movement. Start from 6380's clamp fix in the
transcript controller.

## Recurrence — 2026-11-11 (main CI)

Observed 2026-11-11 in `main` CI run 43093113394, job "Mobile shell
(webkit)", step "Test inspector transcript preservation and settling", head
`963ffa6ab` (PR #2176, agent-testing specs only; nothing under
`e2e/InspectorTranscriptHide.spec.ts` or the transcript controller). This
answers the open question above: CI's WebKit job does hit it. Recorded from
branch `fix-ci-main-1727044b99e3-r1`, base `51456e887`
(`mise run flaky:recurrence -- 9981 --base 51456e887` answered "open").

- **Command:** `bunx playwright test --config e2e/playwright.config.ts e2e/InspectorTranscriptHide.spec.ts --workers=1`
  with `ORKESTRATOR_E2E_BROWSER=webkit`, through `test:logged`.
- **Failure:** `[mobile-chromium] Build Pipeline keeps a reader's place across another node`,
  line 220, expected 12046, received 11550 — the same fixed received value
  as every earlier mobile failure. 13 of 14 passed.
- **Again on the next main head:** run 43101971793 (head `51456e887`,
  PR #2179, an Actions-panel context menu) failed the same test at the same
  line, expected 12065, received 11550; 13 of 14 passed.
- **Isolated rerun:** not run; this host has no Linux WebKit image set up for
  the spec. The earlier Docker runs above remain the reproduction.

Status stays open; no assertion or wait changed.

## Chromium observation 2026-11-13 (qualification-tooling review repair)

- **Branch and base:** `qualification-tooling-1ab05fd26c00-r1` at `ed9e17607`,
  base `17d28238c098b4443d1289df5c4ed75e7cc2802e`. The fixture (`/pipeline-flow?scenario=fanout&longTranscript=report`)
  holds 40 assistant text rows, so the branch's `NativeMessage.tsx` change
  (system rows with compaction or retry parts) does not render in it.
- **Command:** the seven chat and transcript specs together, Chromium,
  `--workers=2`, on the shared Linux host at load about 90 (see
  [9959](../aggregate-validation-runs/9959-qualification-tooling-review-runs-under-host-load.md)).
- **Failure:** `[desktop-chromium] Build Pipeline with a review report keeps a reader's place across another node`,
  at **line 223** (the settled offset ten frames after the return), not line
  220: received 11,855, expected 11,655. The first visible frame matched.
- **Owner rerun alone:** `bunx playwright test --config e2e/playwright.config.ts "e2e/InspectorTranscriptHide.spec.ts:183" --project=desktop-chromium --workers=1`
  through `test:logged`: **failed the same way** (11,855 against 11,655), while
  the plain Build Pipeline view passed. So this is not a flake by the
  registry's definition; it is recorded here because it is the same test on
  a different browser and line. Not run on an unloaded host.
- **Recurrence check:** `mise run flaky:recurrence -- 9981 --base 17d28238c --registry-ref origin/main`
  reported `open`.

No assertion or wait was changed.

## Triage note (2026-11-15)

Not changed. The recorded failures are value mismatches in real scroll/layout measurements (scroll offsets, fold gaps, sampled frames), not expired waits, so a larger Playwright budget does not address them; each needs its own live reproduction (WebKit, CPU throttling) first. Stays `open`; nothing verified in this pass.

## Recurrence (2026-11-20, main CI)

- **Run:** CI push run 44836127733 on `main` at `8a199a67e` (#2523, a
  `apps/web-public` release-summary change that the spec does not load), job
  "Mobile shell (webkit)" 136632858745, the `inspector-transcript-webkit`
  logged run (`e2e/InspectorTranscriptHide.spec.ts --workers=1`,
  `ORKESTRATOR_E2E_BROWSER=webkit`).
- **Base commit:** `8a199a67e` (the pushed `main` commit itself).
- **Failure:** `[mobile-chromium] Build Pipeline keeps a reader's place across another node`
  at line 222, the first visible frame after returning from the Ticket:
  expected 12050, received 11546, the same ~500 px short restore as before.
  13 passed, 1 failed (1.4 min).
- **Next run:** the following `main` push (44969304281, `dd1391427`) passed
  the same job.
- **Isolated rerun:** not run; this headless host has no Linux WebKit image
  set up for the spec.
- **Recurrence check:** `mise run flaky:recurrence -- 9981 --base 8a199a67e --registry-ref origin/main`
  answered `open`.

Status stays open; the cause is still unconfirmed and nothing was changed.

## Recurrences (2026-11-26 and 2026-11-30, CI)

Both in the `inspector-transcript-webkit` logged run of the "Mobile shell
(webkit)" job (`e2e/InspectorTranscriptHide.spec.ts --workers=1`,
`ORKESTRATOR_E2E_BROWSER=webkit`), each 13 passed and 1 failed at line 222,
the first visible frame after returning from the Ticket:

- **Run 45899342576** (push to `main` at `85fc7a166`, job 140181093906):
  `[mobile-chromium] Build Pipeline keeps a reader's place across another node`,
  expected 12069, received 11546.
- **Run 46497014328** (branch `fix-ci-tests-d9a6890cbf9e-r1`, head
  `329b7d6f8`, base `4f45befbe`, job 142124498020):
  `[desktop-chromium] Build Pipeline keeps a reader's place across another node`,
  expected 11056, received 10486 — the same fixed received value as the
  desktop row in the table above.
- **Recurrence check:** `mise run flaky:recurrence -- 9981 --base 85fc7a166 --registry-ref origin/main`
  answered `open`.
- **Isolated rerun:** not run. Recorded during the 2026-12-03 flake sweep
  (branch `fix-flaky-tests-bff3e5a6cf93-r1`): WebKit 2388 is in this Arch
  host's Playwright cache but `browserType.launch` fails here, and no
  Playwright Docker image was pulled for the spec.

Status stays open; the cause is still unconfirmed and nothing was changed.

## Recurrence (2026-12-06, CI) used for the diagnosis

- **Run:** 47639200205 (pull request branch `validation-tooling-cc4dc0126f84-r1`,
  head `da1dbace3`), job "Mobile shell (webkit)" 146049430333,
  `e2e/InspectorTranscriptHide.spec.ts --workers=1` with
  `ORKESTRATOR_E2E_BROWSER=webkit`: `[desktop-chromium] Build Pipeline keeps a reader's place across another node`
  at line 222, expected 11057, received 10486 (the fixed desktop value
  above); 13 passed, 1 failed. Its artifact `mobile-shell-webkit-47639200205-1`
  held the failure's trace.
- **Recurrence check:** `mise run flaky:recurrence -- 9981 --base 922113751 --registry-ref origin/main`
  answered `open` (`922113751` is this branch's merge base; the run's head
  `da1dbace3` is not in this clone).

## Resolution (2026-12-08)

Branch `flaky-web-ui-9dd57a63722b-r1`, base `922113751`. WebKit now launches
on this Arch host through the repository's private browsers directory
(`PLAYWRIGHT_BROWSERS_PATH="$(bun scripts/playwright-webkit-host-libs.ts --print-path)"`,
which reported the `webkit-2388` copy already prepared and a headless launch
working), so every run below is Playwright WebKit 2388 or Chromium on this
host, not Docker. The CI failures ran in WebKit; the `*-chromium` project
names only name the viewport.

- **Root cause:** two orderings of the transcript's `scroll` events across a
  hide, both reaching Virtuoso's own `scroll` listener before the transcript
  controller could correct them.
  1. **The CI failures (fixed 10486 desktop, 11546 or 11550 mobile).** A
     `scroll` queued while the transcript was shown is still dispatched in
     the next frame after the Ticket click has hidden it. It is dispatched
     before any resize delivery reports the hide, and reads the hidden box's
     `scrollTop`, `scrollHeight` and `offsetHeight` of 0. Both engines do this
     (an engine-only page: set `scrollTop`, hide the parent in the same task,
     and the listener reads `0, 0`). Virtuoso's scroll handler has no
     hidden-box guard, so it rendered the list's first rows (indexes 0 and 1,
     estimated at 320 px) with the rest as bottom padding. On return the
     engine restored the reader's offset into that DOM, whose range is
     shorter (the first rows are really about 120 px on desktop), so the
     offset was clamped to it. The clamp depends only on that DOM, hence the
     fixed received value. The controller saw the same zeros. It recorded
     0 as the offset to put back, so `keepOffsetAcrossHide` wrote nothing. The
     2026-12-06 trace shows it: after the Ticket click the item list held
     items 0 and 1 (`data-known-size` 320) over `padding-bottom: 10760px`. The
     first frame back was at 10486, with item 32 rendered at its estimate.
     Ten frames later the offset was 10086. What queued the event in CI
     (the tail of the reader's wheel, or a compensation write, as the click
     landed) was not identified. Any such event triggers it.
  2. **The review-report row's fixed 12243 (desktop).** On return, WebKit
     fires `scroll` at the offset it clamped for the report's container query
     container (case 6380). Virtuoso's listener on the scroller ran before
     the controller's. It rendered row 36, which it had not measured, at the
     clamped offset (11927), and the list stayed 200 px short of that row's
     estimate until it was measured. The "Scroll down" dock was also absent
     (`clientHeight` 330 rather than 274). So the controller's write-back,
     `Math.min(kept, maxScrollTop)`, was clamped to that transient range:
     12573 − 330 = 12243.
- **Fix:** `apps/web/src/lib/transcript-scroll/transcript-scroll-controller.ts`,
  `listen()`. A `scroll` listener in the window's capture phase runs ahead of
  every listener on the scroller, whatever order they were added in. When the
  scroller has no box (`clientHeight` and `scrollHeight` both 0), it notes the
  hide and stops the event's propagation, so it reaches neither Virtuoso nor
  the controller. Otherwise it runs `keepOffsetAcrossHide` there, before
  Virtuoso reads the offset, and the controller's own listener skips that
  event. `transcript-scroll-controller.test.ts` adds "a scroll dispatched
  after the hide reaches no scroller listener" and "the virtualizer reads the
  offset put back, not the engine's clamp". Each fails with its half of the
  fix disabled and passes with it. The spec now queues a `scroll` (one pixel
  down and back, without moving the reader) as the Ticket click lands. Every
  run therefore meets the event from cause 1, which before was down to
  timing. No assertion, timeout or retry changed.
- **Reproduced:** yes.
  - Cause 1, by queuing that `scroll` at the Ticket click (a capturing
    `click` listener; then a temporary local edit with logging, through the
    fixture dev server): before the fix all 8 reader cases failed in WebKit.
    The received values were 10486 on desktop and 11546 on mobile, exactly
    CI's values, with the review-report view at 11283, 12104 and 12213.
    After the fix the same injection passed 20 of 20.
  - The committed spec, run whole in WebKit with the fix disabled
    (`--workers=1`), failed 4 of 4 reader cases (for example 11751 received
    11469, 10710 received 10286); with the fix it passes.
  - Chromium shows the same corrupted state without the fix: rows 0 to 2
    rendered while hidden, and in one run the first-frame probe found only
    those rows and the bottom padding in the DOM at offset 9368, with nothing
    rendered in view. Its readers land too far from the end to be clamped, so the
    assertion passed. After the fix its first frame holds the reader's rows.
  - Cause 2 reproduced at its recorded value: whole file, WebKit,
    `--repeat-each=5` with only the first half of the fix, 69 passed, 1 failed
    (review report, desktop, expected 12323, received 12243). Then
    `--project=desktop-chromium --repeat-each=40 --grep "review report keeps a reader's place"`
    at `--workers=3` gave 38 passed, 2 failed, both 12243. With the reader
    placed 150 px from the end (temporary edit) and the capture write-back
    disabled: 6 of 12 failed (review report 12243 and 12043). With the whole
    fix the review report passed every run.
- **Stress:** with the final code and spec:
  - `PLAYWRIGHT_BROWSERS_PATH=/home/arkaydeus/.cache/orkestrator/playwright-browsers-ubuntu24.04-libs ORKESTRATOR_E2E_BROWSER=webkit mise run test:logged -- --name ith-webkit-stress -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=2 --retries=0 --output output/playwright/flaky-ith-wk --repeat-each=10 e2e/InspectorTranscriptHide.spec.ts`
    passed (140 of 140).
  - The same in Chromium (`--name ith-chromium-stress`, no browser variables,
    `--output output/playwright/flaky-ith`) passed (140 of 140).
  - A concurrent, uncommitted change to `patches/react-virtuoso@4.18.19.patch`
    was installed in `node_modules` after those two runs. With it, the
    whole file at `--repeat-each=4` passed 56 of 56 in Chromium
    (`--name ith-chromium-recheck`). In WebKit it passed 55 of 56
    (`--name ith-webkit-recheck`): every reader case passed, and the one
    failure was the Graph Run follower recorded in
    [9976](9976-inspector-follower-stable-end-one-sample.md).
  - `mise run test:files` on the controller, glide, Virtuoso cancellation and
    the four `useVirtuosoScrollState*` test files: 124 passed. The web
    typecheck passed.
  - `bun scripts/test-under-contention.ts --burners 2` around the WebKit
    reader tests failed before any test ran: the fixture build exceeded
    Playwright's 120 s `webServer` timeout on the shared core. `--burners 1`
    around the whole file in Chromium did not finish within a 595 s outer
    `timeout`. Neither is evidence either way.
- **Not covered:**
  - With the reader placed 150 px from the end by a direct `scrollTop` write
    (temporary edit), mobile Build Pipeline still failed 2 of 3 with the fix:
    expected 11960, received 11932. That first frame was clamped by an
    earlier layout that fired no `scroll`. The controller's resize delivery
    put the offset back in the same frame (its write count rose at that
    frame's delivery), so the probe, reading in `requestAnimationFrame` before
    that delivery, saw a value that frame did not paint. Its value for the
    common layout (12041 on mobile) appears in no CI failure, and no natural
    run here showed it.
  - The Chromium observation of 2026-11-13 (review report, line 223, settled
    offset 200 px past the reader's place) was not reproduced in the 140
    Chromium runs above and is not addressed by this change.
