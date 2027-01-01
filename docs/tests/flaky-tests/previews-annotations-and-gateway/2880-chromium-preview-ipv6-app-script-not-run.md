# Chromium preview IPv6 page loads without running its script

- **ID:** 2880
- **Status:** resolved
- **Date observed:** 2026-11-02
- **Test:** `[chromium] an IPv6-only service loads through its private origin`
- **File:** `e2e/preview/private-origin.spec.ts:936`
- **Revision:** the to-do 1202 task 11 branch (`20261102-034214-6d91ec8292a6`, based on `38d55ee14`) before commit: the private-origin proxy now reuses upstream connections, and `http1Request` resumes a reused socket itself.
- **Original command:** `ORKESTRATOR_TEST_PREVIEW_VITE_DIR=/tmp/preview-vite-6d91ec82 mise run test:logged -- --name preview-browser -- mise run test:preview:browser --project=chromium --project=firefox`, one Playwright worker, about ten other builds running on the host.
- **Failure:** `expect(locator('body')).toHaveAttribute("data-loaded", "browser-ipv6")` timed out after 5 s at line 942: the page signed in but `body` had no `data-loaded`, so `/assets/app.js` did not run. 38 passed, one failed, one skipped (Vite page-load bench on Firefox) in 1.1 min. The previous run of the same suite on the same tree passed this case.
- **Evidence:** `/tmp/orkestrator-test-run.bpWLA2/preview-browser.log.gz`. The trace was overwritten by later runs.
- **Reruns:** the case alone, `--repeat-each=8` on Chromium: 8 passed. The complete owner on Chromium in file order, `--repeat-each=3` (with the Vite fixture): 45 passed. The IPv6, srcset, source-map, revocation and upstream-pool cases on Chromium and Firefox, `--repeat-each=6`: 84 passed.
- **Assessment:** intermittent by the registry's rule. The cause is not established. Because the branch changes how upstream connections are reused, a reused connection failing in a way the forwarder does not retry (only a safe request whose reused connection closed before any response is resent) is a candidate; nothing observed confirms it. No implementation, assertion, timeout or skip changed.

## WebKit recurrence during backend logger main merge, 2026-11-02

The same IPv6-page assertion failed on WebKit at `private-origin.spec.ts:942`
while merging `0ec784293` into `08038e814` on the backend logger branch.
The command was `mise run test:logged -- --name merge-preview-browser -- mise run test:preview:browser`,
with all three engines and one Playwright worker. The suite reported 53 passed,
1 failed and 6 skipped in 113.9 seconds. The page's body lacked `data-loaded`
for the 5-second assertion window.

The complete unchanged owning file passed when rerun alone on WebKit:
`mise run test:logged -- --name merge-preview-webkit-owner -- mise run test:preview:browser --project=webkit e2e/preview/private-origin.spec.ts`
(exit 0, 19.3 seconds). The Vite fixture was not configured, so its HMR case
was skipped. No assertion, timeout or implementation changed for this rerun.
The observation establishes an intermittent failure on another engine; it
does not establish that the Chromium and WebKit failures share a cause.

Failure log: `/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.I1BXa5/merge-preview-browser.log.gz`.

## Triage note (2026-11-15)

Not changed. Recorded failure: a `/assets/app.js` run within 5 s. The specs run through `e2e/preview/playwright.preview.config.ts` or `e2e/agent-testing/playwright.browser.config.ts`, which this pass did not change (shared configs; a global assertion budget could loosen latency rules like the banner delay). Not run. Stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** `mise run flaky:stale` reports the owning spec unchanged since the last observation; nothing on `main` at `922113751` targets this symptom.
- **Tried:** Not run in this sweep: the two-engine preview run needs the Vite fixture directory and browser builds prepared; the sweep spent its runs on cases reproducible at unit and component level.
- **Needed:** the network log for `/assets/app.js` in a failing run, to show whether the request was sent, answered or reset by the upstream pool.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Chromium IPv6 and HMR passed 6/6 (three each). `ORKESTRATOR_TEST_PREVIEW_VITE_DIR=/tmp/tmp.0yPWXGrB6P/vite mise run test:logged -- --name private --show-output -- bunx playwright test --config e2e/preview/playwright.preview.config.ts --project=chromium private-origin --repeat-each=3 --grep 'IPv6-only|Vite HMR updates'` Used a temporary installed copy of test-fixtures/preview-vite. Need the script request and response status on a failing Chromium or WebKit load.

## Resolution (2026-12-30)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

- **Root cause:** a fault in the app. `defaultProbeFamily`
  (`apps/backend/src/core/previews/target-resolver.ts`) was called for `127.0.0.1`
  and then for `::1`, each with its own single 500 ms timer. When the backend's
  event loop stalls for longer than the time left, that timer fires before the
  waiting connection is read, so a listening IPv6 service is read as absent and
  requests go to IPv4. The page
  signs in and its script never arrives. A user on a busy machine sees the same.
- **Fix:** the limit is counted in 50 ms interval ticks, so a stall uses one tick
  and the pending connection result is read first. Two unit cases cover it in
  `target-resolver.test.ts`.
- **Reproduced:** yes — forcing one late `::1` probe gave the recorded symptom (signed
  in, no `data-loaded`) on Chromium and Firefox. With a stalled loop the old
  probe missed the listener about half the time, the new one found it 45 of
  45 times. The new unit case failed 5 of 5 on the old code.
- **Stress:** `bunx playwright test --config e2e/preview/playwright.preview.config.ts private-origin` with
  `--grep IPv6-only --repeat-each=30 --workers=1 --retries=0`: 30 of 30 on
  Chromium and 30 of 30 on Firefox. `target-resolver.test.ts --rerun-each=3`:
  63 pass. WebKit was not run (its browser download did not finish).
