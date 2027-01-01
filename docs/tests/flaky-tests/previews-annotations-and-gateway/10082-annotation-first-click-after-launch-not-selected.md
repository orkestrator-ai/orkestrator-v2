# The first element capture after an Electron (re)launch never selects (`e2e/agent-testing/web-annotations-electron.spec.ts`)

- **ID:** 10082
- **Status:** open
- **Date observed:** 2026-11-16 (case 9806, run 1) and 2026-11-30, branch
  `fix-ci-tests-d9a6890cbf9e-r1` from `main` at `4f45befbe`
- **Test:** `capture pixels stay on the target at preview zoom 0.8, 1 and 1.5 and at DPR 1 and 2`
- **File:** `e2e/agent-testing/web-annotations-electron.spec.ts`
  (`captureElement` → `awaitCaptureEnd`, spec line 701)
- **Command:** `env -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT
  -u OZONE_PLATFORM -u XDG_SESSION_TYPE -u XDG_BACKEND -u GDK_BACKEND
  -u QT_QPA_PLATFORM -u DISPLAY xvfb-run -a mise run test:logged -- --name
  electron-9806-fixed -- bunx playwright test --config
  e2e/agent-testing/playwright.electron.config.ts web-annotations-electron.spec.ts
  --grep "capture pixels stay" --repeat-each=8`
- **Worker configuration:** Linux 7.1.8 (x86_64), Electron 45
  under Xvfb, one worker, load about 4.

## Observation

Split from [9806](9806-annotation-capture-stale-frame-after-dpr2-relaunch.md),
whose stale-frame cause was fixed on 2026-11-30. In the 8-repeat run above
(with that fix), 2 runs failed after 20 s with

```
Error: Capture did not end: {"status":"selecting","captureId":"capture-…","mode":"element"}
```

The page's capture runtime was still selecting: the trusted click
(`sendInputEvent` mouse move, 60 ms, mouse down and up) never selected the
marker. Both failures were at the **first** capture after an Electron launch:
one at `natural-direct-dpr-2-zoom-0.8` (the test's first capture), one at
`forced-direct-dpr-2-zoom-0.8` (the first after the forced-DPR-2 relaunch).
An earlier diagnostic run (8 repeats, before the 9806 fix) had 1 failure,
also at the first capture. 9806's run 1 on 2026-11-16 failed the same way at
the first capture after the forced-DPR-2 relaunch. The other 6 runs passed;
no failure was seen at a later capture or at DPR 1.

Not seen in CI so far: GitHub Electron qualification runs 46450708732 and
46091207436 did not hit it.

## Related selection timeout

On 2026-11-30, the full `mise run test:agent:electron` address-findings rerun
at `90fbef92c` (base `4f45befbe`) reported the same 20 s `selecting`
timeout in `adversarial page strings stay inert evidence and forged provenance
is refused`. The run used one worker on a 1920×1200 Xvfb display with openbox
and ended with 67 passed, 1 failed, 4 skipped and 20 serial cases unrun.
The failure log is `/tmp/orkestrator-test-run.fLV5hw/agent-electron.log.gz`.

The same spec filtered to `--grep "adversarial page strings stay inert"`
passed alone on the same display configuration (1 passed). The new
hidden/stalled-paint and existing DPR pixel cases also passed in a focused run.
The stalled selection occurred before prepare, after the suite had already
captured successfully and restarted its backend. This broadens the observed
symptom beyond a first capture after an Electron launch. A shared cause has
not been established.

## Hypothesis

Input sent before the newly launched preview view has presented its first
frame is dropped. At DPR 2 under software rendering a frame takes about
50–75 ms, so the first frame after launch can land after the 60 ms move and
the click. A run that read the page (one extra script round trip and an
animation frame) before each click passed 8 of 8, which fits but does not
prove it. Not established.

## Next step

Record, in a failing run, which of `pointermove`, `mousedown`, `mouseup` and
`click` reached the page (a capture-phase listener installed before the
click) and whether a frame had been produced. If the events never arrive,
the spec should wait for the preview's first presented frame after a
(re)launch before its first trusted click; a person cannot click a view they
have not seen, so the product needs no change.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** Recorded by #2602 (`e0cb37d59`) beside its fix for 9806; nothing since targets the first-click-after-launch symptom.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed, from the case's next step:** which pointer events reached the page in a failing run and whether the view had presented a frame.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. No stuck selection in three headless runs. `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=anno-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts --workers=1 --grep 'pins and Show on page|result captures label stability|capture pixels stay'` gave two passes and the separate post-selection highlight failure at 9806. `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=dom-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts --workers=1 --grep 'pins and Show on page|result captures label stability|capture pixels stay' --repeat-each=2` passed 6/6 including two full pixel matrices. Need the pointer event sequence and first presented frame at a failed first click on Xvfb.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a shared Linux host (x86_64, 16 cores), load average 20 to 50 from other work.

The case passed 18 of 18, and the related `adversarial page strings` case 12 of 12.

The hypothesis above is wrong. In a small Electron app whose page could not paint
for 400 ms, a mouse move and click sent before the first painted frame reached the
page 10 of 10 times. The spec should not wait for a frame. Needs the page's pointer
events from a failing run.

## Recurrence on 2026-12-30

a shared Linux host, base `8bc654a5b`, `mise run test:agent:electron`'s script with
`--shard=3/3`, one worker under Xvfb in the suite's private network, load average
50 to 280 while the case ran. `pins follow corroborated identity or become explicit
after reorder, replacement, and duplication` failed with the same 20 s `selecting`
timeout at line 716, at its capture of line 1340, not the first after a launch.
The whole owning file then passed alone at a load average near 45 (21 passed, 2 skipped).
