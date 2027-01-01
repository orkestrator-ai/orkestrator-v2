# Tool group fold: restored open group's body missing after the second remount

- **ID:** 10150
- **Status:** resolved
- **Date observed:** 2026-12-08
- **Test:** `short and restored open groups have no mount animation with no-preference motion`
  (`e2e/ToolGroupFold.spec.ts:386` on the sweep branch, line 415 on this
  branch). The failure occurs after the second "Save and remount" and has
  only been observed with `no-preference` motion.
- **Observed during:** the 2026-12-08 web-ui flake sweep (branch
  `flaky-web-ui-9dd57a63722b-r1`, base `922113751`), Linux x86_64 (Linux host B,
  x64, 16 cores, shared with other worktrees' suites, load average about 8 to
  20), Bun 1.4.4. Every run below also had an uncommitted change to
  `apps/web/src/lib/transcript-scroll/transcript-scroll-controller.ts` from
  the same sweep's work on cases 9981 and 9976 in the working tree.
- **Failure:** `expect(locator).toHaveAttribute(expected) failed` — expected
  `"open"`, `Timeout: 30000ms`, `element(s) not found` while waiting for
  `locator('[data-chat-message-key="live-fold"]').locator('.tool-group-fold-content')`.
  The group's content element did not exist for 30 s after the list was
  remounted from a saved Virtuoso state with the group opened by the reader.
- **Runs:**
  - `mise run test:logged -- --name tgf-full-final -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=9 --retries=0 --repeat-each=5 --output output/playwright/flaky-tgf-final --reporter=list e2e/ToolGroupFold.spec.ts`
    (with the 0793 Virtuoso patch): 1 failed (desktop-chromium, 33.2 s), 204
    passed, 5 skipped.
  - `mise run test:logged -- --name tgf-restored-patched -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=9 --retries=0 --repeat-each=40 --output output/playwright/flaky-tgf-rs1 --reporter=line e2e/ToolGroupFold.spec.ts -g "short and restored"`:
    4 failed (two mobile, two desktop), 156 passed.
  - The same command with the original Virtuoso files temporarily restored
    (`--name tgf-restored-unpatched`, `--output output/playwright/flaky-tgf-rs0`):
    4 failed (all desktop), 156 passed. So the 0793 patch neither causes nor
    cures it.
- **Isolated rerun:** `mise run test:logged -- --name tgf386-alone -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --repeat-each=10 --output output/playwright/flaky-tgf386-alone --reporter=line e2e/ToolGroupFold.spec.ts -g "short and restored"`
  passed (exit 0, 91.4 s; both variants, both projects, ten times each).
- **Review validation observation (2026-12-08, base `922113751`):**
  `mise run test:logged -- --name browser -- mise run test:browser` ran the
  component suite with eight workers. Mobile Chromium hit the same 30 s
  missing-content assertion after remount and passed on retry. The suite
  reported 2,075 passed, 166 skipped, one flaky, and two DataSavingGateway
  failures. The earlier one-worker owning-spec rerun above also passed.
- **Action-feedback review recurrence (2026-12-08, base `a539bacb15`):**
  preparation ran `mise run test:browser`. The Mobile Chromium
  `short and restored open groups have no mount animation with no-preference motion`
  case again timed out after 30 s at `e2e/ToolGroupFold.spec.ts:387` waiting
  for the remounted body. The retry passed. The component run reported
  2,101 passed, 168 skipped and one flaky. The address-findings worker's
  complete mobile owner rerun passed with one worker and no retries:
  `mise run test:logged -- --name address-2006-tool-group-owner -- mise exec -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --project=mobile-chromium --workers=1 --retries=0 --output output/playwright/address-2006-tool-group e2e/ToolGroupFold.spec.ts` (44.9 s).
- **Hypothesis:** not established. The reader's opening is written
  synchronously to the expansion store (`useMessagePartExpansion` in
  `NativeMessage.tool-group.tsx`), so it should survive the remount; the
  missing element instead suggests the restored list did not render the
  `live-fold` row, or rendered it closed. Only the animated variant fails,
  so the saved Virtuoso state being taken while the reader-open animation
  still changes the row's height (`settleFold` collects only the animations
  that exist when it runs) is the first thing to check. Not reproduced with
  one worker.
- **Needed:** a trace of a failing run (the logged runner keeps
  failure artifacts) to see whether the row is absent from the restored range
  or present and closed, then a fix in the fixture's save timing or in
  restoring sizes captured mid-animation.

## Reproduction attempt (2026-12-11, base `69d101351`)

Not reproduced in 510 runs. Linux host C (Linux x86_64, 12 cores, headless
Chromium, Playwright 1.65.1, Bun 1.4.4), shared with other worktrees' suites.
No product or fixture change was in the working tree for any run below.

- `mise run test:logged -- --name tgf-repro1 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=9 --retries=0 --repeat-each=40 --output output/playwright/tgf-repro1 --reporter=line e2e/ToolGroupFold.spec.ts -g "short and restored"`:
  160 passed (464 s, load average about 5).
- The same command as `tgf-repro2`, run beside a second run of
  `e2e/StreamingTranscript.spec.ts` and `e2e/TranscriptArrival.spec.ts`
  (`--workers=5 --repeat-each=4`) to load the host: 160 passed (711 s, load
  average 70 to 80).
- A scratch copy of the no-preference case with Chrome DevTools CPU
  throttling (`Emulation.setCPUThrottlingRate`, rate 6), `--workers=8
  --repeat-each=15`: 30 passed.
- The scratch copy with the second `settleFold` removed, so the list is saved
  and remounted while the reader's opening animation is still running (the
  hypothesis above): 16 passed (rate 1, four workers), 40 passed (rate 1, six
  workers), 80 passed (rate 4, ten workers). The body was present and open
  after every remount, so a snapshot taken mid-animation does not lose it.
  In one of those 136 runs the `live-fold` row was absent on the first
  sample after the remount and present a moment later; that is Virtuoso's
  first render at its 320 px estimate before the restored sizes apply, not
  the 30 s absence.
- `mise run test:logged -- --name tgf-mixed -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=9 --retries=0 --repeat-each=6 --output output/playwright/tgf-mixed --reporter=line e2e/ToolGroupFold.spec.ts e2e/StreamingTranscript.spec.ts e2e/TranscriptArrival.spec.ts`
  (the three transcript specs interleaved, as in the full browser suite; load
  average 40 to 55): all 24 runs of this case passed. The run reported 511
  passed, 6 skipped and 35 failed, every failure in other tests
  (`TranscriptArrival.spec.ts` 151, 260, 288 and 359,
  `StreamingTranscript.spec.ts:307`, `ToolGroupFold.spec.ts` 281 and 658),
  which this case does not cover.

What was learned:

- The hypothesis that `settleFold` misses the reader's opening animation does
  not hold. A probe sampling every frame showed the opening exists from the
  first frame after the click, and on a stalled page it can start and finish
  between two frames (16 ms apart), because its clock runs from the click.
  Remounting during it, as above, still restores the body.
- After the group folds, Radix keeps the closed body mounted and `hidden`.
  The original locator still matches it and reads `data-state="closed"`.
  Its historical `element(s) not found` error could mean the row was absent
  or the row was rendered without a body. The new snapshot distinguishes
  those outcomes at sampling time with `row: false` and
  `row: true, body: null`, respectively. A mounted closed body reports
  `row: true, body: "closed"`.

Change: the test now polls one value describing the `live-fold` group (row
rendered, head line `aria-expanded`, body `data-state`, rendered row range and
bottom gap) and requires the row present, expanded and open, both right after
the reader's click (before the save) and after the second remount, ahead of
the unchanged body assertion. Nothing was removed or loosened, and no timeout
or retry was added. A recurrence now reports which part was wrong, which is
the trace this case asked for. With the change,
`mise run test:logged -- --name tgf-strengthened -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=9 --retries=0 --repeat-each=20 --output output/playwright/tgf-strengthened --reporter=line e2e/ToolGroupFold.spec.ts -g "short and restored"`
passed 80 of 80 (254 s, load average 15 to 47).

- **Status:** still open. The next recurrence's `restored live-fold group`
  message gives `row`, `expanded`, `body`, `renderedRows` and `bottomGap`:
  `row: false` points at the restored Virtuoso range (snapshot `scrollTop` or
  sizes), `row: true, expanded: "false"` at the expansion store.

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The [six-worker Chromium run](0382-component-browser-parallel-load.md#web-ui-sweep-2026-12-16) used four cores, four repetitions and no retries. Restored groups passed 16/16, including 8/8 with no motion preference.

Still open. Capture the existing restored group diagnostic on a failure to separate a missing virtual row from missing expansion state or a missing body.

## Recurrence with the diagnostic (2026-12-23, base `0fc289553`)

The event automations review-fix worker (branch
`event-automations-f1464f267780-r1`, which changes no chat component and not
this spec) ran the component suite on Linux host C (12 cores, shared, load
average about 15), Bun 1.5.0, six workers:
`playwright test --config e2e/playwright.config.ts --workers=6` through
`test:logged`. Desktop Chromium failed this case; the run reported 2,424
passed, 183 skipped and 1 failed (24.7 min). The state poll after the second
remount timed out after 30 s (`expectLiveFoldOpen`, line 105, called from line
435):

```text
restored live-fold group
Expected: "open"
Received: {"body": null, "bottomGap": 464, "expanded": null, "renderedRows": "66-82", "row": false}
```

The owning file passed when rerun alone (40.3 s, both projects).

This separates the outcomes the earlier runs could not: the `live-fold` row
was absent, not closed. The list had settled on rows 66 to 82, 464 px above
the bottom, and stayed there for 30 s. That points at the restored Virtuoso
range (snapshot `scrollTop` or sizes) and away from the expansion store.

- **Status:** still open. Next, compare the saved Virtuoso snapshot's
  `scrollTop` and sizes with the restored ones in a failing run.

## Resolution (2026-12-30)

- **Root cause:** a product fault. After a remount Virtuoso repeats its last index
  navigation when rows refresh within 150 ms. The restored offset was therefore
  written again after the list had grown and the controller had moved the reader
  to the new end. That write read as the reader leaving, follow was released, and
  the next remount restored the short position: rows 66 to 82, 464 px above the
  end.
- **Fix:** the controller cancels Virtuoso's pending navigation before it follows
  growth (`apps/web/src/lib/transcript-scroll/transcript-scroll-controller.ts`,
  `followGrowth`). `StreamingTranscript.spec.ts` has a test that reopens a
  follower while its last message grows.
- **Reproduced:** yes — random frame delays gave the recorded rows and gap on the
  old build, 22 of 480 rounds bad; the fixed build gave 0 of 480, twice. The new
  test failed 20 of 20 on the old build without any delay (30 px short) and passed
  20 of 20 after.
- **Stress:** `bunx playwright test --config e2e/playwright.config.ts
  e2e/ToolGroupFold.spec.ts e2e/StreamingTranscript.spec.ts
  e2e/VirtuosoFollow.spec.ts e2e/GraphRunFlow.spec.ts --workers=14
  --repeat-each=10 --retries=0` against a prebuilt fixture, both Chromium
  projects, load average 78 to 137 on 16 cores: 860 passed, 20 existing skips,
  none failed. In WebKit, some `ToolGroupFold.spec.ts` cases fail on both the
  original and the fixed build. CI does not run this spec in WebKit. macOS was not
  tested.
