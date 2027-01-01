# Firefox preview IPv6 navigation returns an empty response

- **ID:** 1411
- **Status:** open
- **Date observed:** 2026-10-30
- **Test:** `[firefox] an IPv6-only service loads through its private origin`
- **File:** `e2e/preview/private-origin.spec.ts:936`
- **Revision:** `f40221b13` plus review regressions in the private-TMPDIR integration and design renderer test files. The preview owner, harness and implementation were unchanged.
- **Original command:** `mise run test:logged -- --name preview-firefox-webkit-review -- bunx playwright test --config e2e/preview/playwright.preview.config.ts --project firefox --project webkit`, one Playwright worker.
- **Failure:** `page.waitForURL: NS_ERROR_NET_EMPTY_RESPONSE` in `signIn()` at line 118, called by the IPv6 case. The complete two-engine run reported 14 passed, one skipped, three failed and 14 not run in 38.9 s. The other two failures were WebKit's missing host shared libraries, not intermittent assertions.
- **Evidence:** `/tmp/orkestrator-test-run.OFFGqx/preview-firefox-webkit-review.log.gz` and `summary.json`. The preceding run in `/tmp/orkestrator-test-run.qXH2ZJ/` lacked both browser binaries and is installation evidence only.
- **Complete owner rerun:** `mise run test:logged -- --name preview-firefox-owner-review -- bunx playwright test --config e2e/preview/playwright.preview.config.ts e2e/preview/private-origin.spec.ts --project firefox` passed unchanged in 22.8 s (14 passed, one optional Vite HMR case skipped). Summary: `/tmp/orkestrator-test-run.5VpIqG/summary.json`.
- **Exact original command rerun:** After providing WebKit's missing libraries from the existing pinned Playwright image in its user-local browser cache, both projects passed in 47.8 s. Summary: `/tmp/orkestrator-test-run.a7jO4r/summary.json`. The optional Vite HMR cases remained disabled because no fixture directory was configured.
- **Assessment:** The unchanged complete-owner pass establishes intermittence. The cause of the empty response remains unconfirmed; no implementation, assertion, timeout or skip changed.

## Triage note (2026-11-15)

Not changed. Recorded failure: a Firefox sign-in `NS_ERROR_NET_EMPTY_RESPONSE`. The specs run through `e2e/preview/playwright.preview.config.ts` or `e2e/agent-testing/playwright.browser.config.ts`, which this pass did not change (shared configs; a global assertion budget could loosen latency rules like the banner delay). Not run. Stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** `mise run flaky:stale` reports the owning spec unchanged since the last observation; nothing on `main` at `922113751` targets this symptom.
- **Tried:** Not run in this sweep: Firefox and WebKit preview runs need their browser builds and host libraries prepared; the sweep spent its runs on cases reproducible at unit and component level.
- **Needed:** a recurrence with the gateway's response to the sign-in navigation (status and whether the connection was reset), to tell a proxy or ingress fault from a Firefox network error.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The IPv6 case passed 3/3 using Playwright Firefox and the disposable preview harness. `ORKESTRATOR_TEST_PREVIEW_VITE_DIR=/tmp/tmp.0yPWXGrB6P/vite mise run test:logged -- --name private --show-output -- bunx playwright test --config e2e/preview/playwright.preview.config.ts --project=firefox private-origin --repeat-each=3 --grep 'IPv6-only'` Need the ingress response or reset during a failing Firefox navigation.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The IPv6 case passed 45 of 45 on Firefox. The fault fixed for
[2880](2880-chromium-preview-ipv6-app-script-not-run.md) does not explain an
empty response: a wrong address family is answered, not dropped. Needs the
gateway's side of the connection from a failing run.
