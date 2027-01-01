# Chromium private-origin Vite HMR update not applied within 5 s

- **ID:** 2881
- **Status:** resolved
- **Date observed:** 2026-11-02
- **Test:** `[chromium] Vite HMR updates the page in the browser without a reload`
- **File:** `e2e/preview/private-origin.spec.ts:961`
- **Revision:** the to-do 1202 task 11 branch (`20261102-034214-6d91ec8292a6`, based on `38d55ee14`) before commit, as in [2880](2880-chromium-preview-ipv6-app-script-not-run.md).
- **Original command:** `ORKESTRATOR_TEST_PREVIEW_VITE_DIR=/tmp/preview-vite-6d91ec82 bunx playwright test --config e2e/preview/playwright.preview.config.ts --project=chromium private-origin --repeat-each=3`, one worker, Vite 7.3.6 fixture in an isolated copy, loaded host.
- **Failure:** `expect(locator('#app')).toHaveText("preview-vite v2")` timed out after 5 s; `#app` still read `preview-vite v1`. 44 passed, one failed (the second repetition) in 44.3 s.
- **Reruns:** the case alone on Chromium and Firefox, `--repeat-each=6`: 12 passed. The complete owner in file order on Chromium, `--repeat-each=3`: 45 passed. The full `test:preview:browser` run on Chromium and Firefox passed this case on both engines.
- **Assessment:** intermittent by the registry's rule. Same symptom as the Electron HMR case [1303](1303-vite-hmr-preview-fails-alone.md) (slow HMR delivery on a loaded host). The HMR socket is an upgrade and never pooled, but the follow-up `label.js` fetch does use the pool; nothing observed ties the failure to it. No implementation, assertion, timeout or skip changed.

## Triage note (2026-11-15)

Not changed. Recorded failure: HMR v2 applied within 5 s. The specs run through `e2e/preview/playwright.preview.config.ts` or `e2e/agent-testing/playwright.browser.config.ts`, which this pass did not change (shared configs; a global assertion budget could loosen latency rules like the banner delay). Not run. Stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** `mise run flaky:stale` reports the owning spec unchanged since the last observation; nothing on `main` at `922113751` targets this symptom.
- **Tried:** Not run in this sweep, for the same reason as 2880.
- **Needed:** whether the HMR update frame reached the page in a failing run, shared with 1303.

## Watcher note (2026-12-09)

Stays `open`. The opt-in Vite checks, this case included, now start the
fixture with a polling watcher (`apps/backend/src/preview-vite-fixture.ts`;
see the 2026-12-09 section of [1303](1303-vite-hmr-preview-fails-alone.md)),
which removes macOS FSEvents delivery as a cause. This observation used the
same branch and fixture copy as [2880](2880-chromium-preview-ipv6-app-script-not-run.md),
which ran on a 16-core x64 Linux machine, where Vite watches through inotify, so that
change does not explain it. On this Mac (macOS 27.2) the case passed 3 of 3
before and 3 of 3 after the change with `--repeat-each 3` on Chromium.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Vite 7.3.6 in a temporary fixture copy, Chromium, three HMR and three IPv6 passes. `ORKESTRATOR_TEST_PREVIEW_VITE_DIR=/tmp/tmp.0yPWXGrB6P/vite mise run test:logged -- --name private --show-output -- bunx playwright test --config e2e/preview/playwright.preview.config.ts --project=chromium private-origin --repeat-each=3 --grep 'IPv6-only|Vite HMR updates'` No missed update. Need watcher delivery and WebSocket frame timings for a failing run.

## Resolution (2026-12-30)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

- **Root cause:** a race in the test. The page's `data-loaded` marker is set by the app's
  script, while Vite's client opens its WebSocket on its own. The test edited the
  file as soon as it saw the marker. Traces of failing runs show the edit about
  25 ms before `[vite] connected.`; Vite sends an update only to connected
  clients, so the page never got it.
- **Fix:** the test waits for the `[vite] connected.` console message before it
  edits the file. No wait was lengthened.
- **Reproduced:** yes — 2 of 10 failed on Chromium before the change.
- **Stress:** `bunx playwright test --config e2e/preview/playwright.preview.config.ts private-origin` with
  `--grep "Vite HMR" --workers=1 --retries=0`: 30 of 30 on Chromium and 15 of
  15 on Firefox.
