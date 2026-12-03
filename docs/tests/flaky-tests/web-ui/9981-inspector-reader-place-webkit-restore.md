# Inspector transcript: a reader's place across another node, restored short under WebKit

- **ID:** 9981
- **Status:** open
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
