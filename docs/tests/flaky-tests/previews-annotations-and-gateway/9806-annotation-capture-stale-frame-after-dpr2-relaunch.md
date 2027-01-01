# Annotation capture after the forced-DPR-2 relaunch misses or shows a stale frame (`e2e/agent-testing/web-annotations-electron.spec.ts`)

- **ID:** 9806
- **Status:** resolved
- **Date observed:** 2026-11-16, while closing to-do 0044 (retired); branch
  `20261116-202159-e8c516ff60f3` from `main` at `a0920f1a7`
- **Test:** `capture pixels stay on the target at preview zoom 0.8, 1 and 1.5 and at DPR 1 and 2`
- **File:** `e2e/agent-testing/web-annotations-electron.spec.ts` (failing at the
  first capture after `relaunch(["--force-device-scale-factor=2"])`, label
  `forced-direct-dpr-2-zoom-0.8`)
- **Original command:**
  `env -u DISPLAY -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_HOST_REACHABILITY_CHECK=off ORKESTRATOR_AGENT_TEST_RUN_ID=q0044-electron-1116 unshare -rn sh -c "ip link set lo up && exec unshare --user --map-user=$(id -u) --map-group=$(id -g) mise run test:logged -- --name q0044-electron-1116 -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts --workers=1"`
  (and `q0044-electron-1116-2`, the same command again).
- **Worker configuration:** Linux 7.1.8 (x86_64, 16 logical CPUs),
  Electron 45.2.3 headless, Playwright 1.65.0, one worker, the whole owning
  file, inside a loopback-only network namespace. Other pipelines were
  running: load average 40 to 43.
- **Failures:** both full runs failed this case at the same step; every other
  local case passed (15 passed, 2 skipped as container opt-ins, 1 not run
  after it; 161 s and 146 s).
  - Run 1: `Capture did not end: {"status":"selecting",…,"mode":"element"}`
    after 20 s: the trusted click on the marker never selected it.
  - Run 2: `forced-direct-dpr-2-zoom-0.8 highlight: {"box":{"x":400,"y":280,"width":188,"height":100},"expected":{"x":320,"y":224,"width":256,"height":144}}`.
    The capture's geometry said zoom 0.8 and device pixel ratio 1.6, but its
    pixels were painted at zoom 1: the marker (CSS 200, 140, 160 × 90) sits
    at 400, 280, about 320 × 180 image pixels, that is ×2 rather than ×1.6,
    and the page header is at full size. The image (attached by the case
    since this change) is in run 2's `results.json`.
- **Isolated rerun:** the case alone passed at once
  (`--grep 'capture pixels stay'`, run `q0044-electron-1116-align`, 56 s,
  same load). The whole file passed it headless on 2026-11-06 and
  2026-11-11.
- **Evidence:** `output/agent-testing/q0044-electron-1116/` and
  `q0044-electron-1116-2/` in that worktree (results, traces, Electron
  diagnostics).
- **Hypothesis:** a stale composited frame. The capture's prepare step
  (`waitForPaint` in `apps/desktop/electron/browser-preview-annotation-script.ts`)
  resolves after two animation frames or 150 ms, whichever is first, and
  `capturePage()` then takes the last frame the compositor produced. On a
  saturated host just after a relaunch, the 150 ms timeout can win before the
  frame with the new zoom (or the selection) is painted. If so this is a
  product race, not only a test one: on a slow machine a capture could carry
  pixels older than its geometry. Not established; nothing was changed. The
  next step is to reproduce it with the paint wait instrumented (which of the
  two finished it) before choosing between waiting for a real frame in the
  product and waiting for the zoom to apply in the spec.

## Recurrence (2026-11-30, CI)

- **Run:** scheduled Electron qualification run 46450708732
  (<https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/46450708732>),
  job `Electron suite (ubuntu-latest, Xvfb)`, `main` at `53a82bbb7` (#2594).
  Base commit `53a82bbb7`; `mise run flaky:recurrence -- 9806 --base
  53a82bbb7 --registry-ref origin/main` answered **open**.
- **Command:** `env -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT
  xvfb-run -a mise run test:logged -- --name electron-suite -- mise run
  test:agent:electron` (the whole Electron suite, one worker): 1 failed,
  6 skipped, 1 did not run, 82 passed (17.8 min). The previous run of that
  workflow on 2026-11-28 (46091207436, a pull request) passed it.
- **Failure:** `Error: forced-direct-dpr-2-zoom-1 highlight: no pixels`
  (`expectBoxNear`, spec line 3528). The recorded pixels were
  `{"highlight":null,"marker":{"x":404,"y":284,"width":312,"height":172},"expected":{"x":400,"y":280,"width":320,"height":180}}`:
  the tinted marker was where it should be, but no amber selected border.

## Resolution (2026-11-30)

- **Root cause:** a product race in the capture's paint wait.
  `waitForPaint` in `apps/desktop/electron/browser-preview-annotation-script.ts`
  resolved after two animation frames **or 150 ms**, whichever came first,
  and `capturePage()` then took the last frame the compositor had produced.
  On a software-rendered device-pixel-ratio 2 surface (the 800 × 600 DIP
  direct preview, 1600 × 1200 pixels), two frames took 99–149 ms on a 16-core x64 Linux machine
  under Xvfb at load about 4. When the 150 ms timeout won, the image still
  showed the hover outline: the failing local capture's border pixels were
  the hover blue (38, 132, 255), not the selected amber (245, 158, 11), and
  its tinted marker (shared by hover and selection) was in place. The same
  race explains the 2026-11-16 run 2 image painted at the previous zoom. A
  user on a slow machine could get a capture whose pixels are older than its
  geometry.
- **Evidence that the timeout was the path:** a diagnostic build recorded
  which path ended each paint wait. In its 8 repeats, all 4 captures without
  the highlight (4 failing runs) ended on the timeout. Of the 56 captures
  that had it, 49 ended on the frames and 7 were timeouts that happened to
  catch the new frame. The fifth failing run was the separate 10082 symptom.
  Where the frames won on the direct DPR-2 layout, they took 99–149 ms.
- **Fix:** `waitForPaint` waits up to 1 s for two frames. When the deadline
  expires or the page is hidden, capture retains text evidence and marks the
  capture stale. The main process reads pixels only after prepare confirms
  both frames.
- **Reproduced:** yes — `env -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT
  -u OZONE_PLATFORM -u XDG_SESSION_TYPE -u XDG_BACKEND -u GDK_BACKEND
  -u QT_QPA_PLATFORM -u DISPLAY xvfb-run -a mise run test:logged -- --name
  electron-9806 -- bunx playwright test --config
  e2e/agent-testing/playwright.electron.config.ts web-annotations-electron.spec.ts
  --grep "capture pixels stay" --repeat-each=N` on a 16-core x64 Linux machine. Before the fix:
  1 of 4 runs, and 4 of 8 in the diagnostic build, failed with
  `highlight: no pixels` (at `natural-direct-dpr-2` and
  `forced-direct-dpr-2`). After the fix:
  0 of 8 runs had a pixel failure. Two new unit cases in
  `apps/desktop/tests/browser-preview-annotation-script.test.ts` (frames
  160 ms apart; a hidden page) fail against the old wait and pass.
- **Stress:** the 8-repeat run after the fix had 2 failures of a different
  symptom, `Capture did not end: {"status":"selecting",…}`, at the first
  capture after an Electron (re)launch. That is the 2026-11-16 run 1 symptom
  above and was also seen before this fix (1 of 8 in a diagnostic run). It is
  not the stale frame and is tracked separately as
  [10082](10082-annotation-first-click-after-launch-not-selected.md).

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Reopened. The recurrence check against origin/main confirms the base includes e0cb37d593. `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=anno-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts --workers=1 --grep 'pins and Show on page|result captures label stability|capture pixels stay'` (headless, one worker, 2 passed, 1 failed in 298.6 s) reached selection but failed `forced-direct-dpr-2-zoom-0.8 highlight: no pixels`. The 1600×1200 PNG attached in `output/agent-testing/anno-f848/electron/results.json` has 25,818 exact tinted marker pixels and zero exact amber pixels across the image. This is consistent with a hover frame rather than the selected border. Need compositor presentation timing relative to capture on that relaunch. Log `/tmp/orkestrator-test-run.KcgdUf/electron.log.gz`.

The headless rerun `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=dom-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts --workers=1 --grep 'pins and Show on page|result captures label stability|capture pixels stay' --repeat-each=2` passed all six checks in 442 s, including two full DPR/zoom matrices. The new reload barrier applies to the font fixture. It does not explain the first screenshot after a DPR change.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The case passed 18 of 18 (`--repeat-each=6`, then `12`, one worker, Xvfb), each run
checking every zoom and pixel ratio. A separate Electron 45.8.2 page at pixel ratio
2, with a heavy filter and with a shared core, changed a border colour, waited two
frames as the app does and captured: 0 of 120 captures were stale, and 0 of 240
with three or four frames. So waiting for more frames has no support. The
2026-12-16 failure came from Electron's headless display mode, where that
measurement did not start. Needs a stale capture in that mode.

## Recurrence (2026-12-31)

- **Command:** the whole Electron suite (`agent-electron`, 103 cases, one worker) in a
  pipeline's Test step on a busy 16-core x64 Linux machine. Branch commit
  `02a3d58c5`, base `45a9b88dc`. It was the suite's only failure, and the suite had
  passed at `d46748557`.
- **Failure:** `forced-notes-dpr-1-zoom-0.8 highlight: no pixels`. This is the first one
  at pixel ratio 1 and in the notes layout, so neither a ratio of 2 nor the direct
  layout is needed.
- **Evidence:** the attached image is a whole frame from before the selection. It
  has the blue hover outline, the tooltip, the "Click an element" bar and the page's
  pins. `prepare` hides or recolours all of them in one step before it waits for
  its two frames. The black boxes over the sensitive fields are painted onto the
  pixels by main afterwards. The capture had an image, so the page had confirmed both
  frames.

## Resolution (2026-12-31)

- **Root cause:** two animation frames prove that the page handed a newer frame to the
  compositor, not that the compositor has drawn it. `capturePage()` copies the last
  frame drawn, so on a busy machine it can still return the old one. More frames
  would not prove it either, which agrees with the 2026-12-30 measurement.
  Why drawing was late in this run was not measured.
- **Fix:** main checks the pixels (`showsFrameBeforeSelection` in
  `browser-preview-capture-image.ts`). While the target's border still has the hover
  colour and none of the selected one, it captures again, every 50 ms for up to two
  seconds. If the page never catches up, the capture keeps its text, is marked stale
  and has no image. A user on a slow machine could have saved such a picture, so
  this is a product fix. A border that is not visible at all is accepted as before.
- **Reproduced:** no: the stale frame has not been produced on demand (18 of 18 passed on
  2026-12-30). `apps/desktop/tests/browser-preview-capture-selected-frame.test.ts`
  feeds the capture old frames and then a new one.
- **Stress:** not run. A failure with `image` in its label, in place of
  `highlight: no pixels`, would mean the frame stayed old for two seconds.
