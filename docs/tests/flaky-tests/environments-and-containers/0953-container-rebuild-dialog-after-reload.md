# Docker rebuild dialog after reload

- **ID:** 0953
- **Status:** open
- **Date observed:** 2026-10-25, during container security validation.
- **Renumbered:** originally filed as 0887, a number [aggregate case 0887](../aggregate-validation-runs/0887-live-provider-review-validation.md) already held; renumbered to 0953 on 2026-10-26 (todo 0166 branch). The observation below is unchanged.
- **Test:** `Docker fixture rebuild keeps running while another environment is open and rehydrates`
- **File:** `e2e/agent-testing/container-rebuild-cycle.spec.ts`

`Docker fixture rebuild keeps running while another environment is open and rehydrates`
failed in `mise run test:agent:docker` because `Before a rebuild` was not visible
within 15 seconds after reloading and reopening the container section.
The unchanged owning specification passed alone in 31.3 seconds against the
same disposable `security-review` profile:

```bash
ORKESTRATOR_AGENT_TEST_PROFILE=security-review ORKESTRATOR_AGENT_TEST_DOCKER=1 mise run test:logged -- --name docker-rebuild-isolated -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/container-rebuild-cycle.spec.ts
```

The aggregate had 11 passing, 2 failing and 3 skipped scenarios. Its other
failure was a deterministic annotation filename expectation, unrelated to this
intermittent dialog observation. No timeout or assertion was relaxed.

Aggregate evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.sCziks/summary.json`.
Passing isolated output was removed by the logged runner.

## Triage note (2026-11-15)

Left `open` by the Playwright default-deadline triage. The recorded failure is the spec's own 15 s wait for `Before a rebuild`, smaller than the new default and not changed by the 2026-11-15 config change.

## Flaky sweep — 2026-12-08 (stays open; a related race fixed)

- **Base and profile:** as in [0506](0506-container-settings-rebuild-operation-pending.md#flaky-sweep--2026-12-08-stays-open-guard-added)
  (full-network fixture, beelink).
- **A related race, reproduced:** the test counted `Before a rebuild` copies
  2 s after opening the section, from the page. A second run on the same
  profile failed: the count read 0 while the section was still loading, and
  after the rebuild the page showed 2, the earlier run's copy and the new one.
  The error was `toHaveCount` "Expected: 1, Received: 2", logged 457 times.
  The test now counts `rebuild-source` copies from the backend
  (`list_recovery_copies`) instead of the page, and the fixed 2 s sleep is
  gone. The assertion that the page shows exactly one more copy is unchanged.
- **The recorded symptom:** `Before a rebuild` was not visible within 15 s
  after the reload. That was not reproduced: both files passed 15 of 15 with
  `--repeat-each=3` after the change. The test now also waits for the
  rebuild's lifecycle operation to settle before reloading, so the reload
  reads the finished record. Whether an unfinished operation slowed the
  recorded post-reload read is unproven.
- **Needed:** the Docker suite under load on a host where the restricted
  fixture starts.

## Investigation (2026-12-16, stays open)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4, Git 2.55.0.

Checked the rebuild spec’s backend copy count, operation settlement and reload. The
pre-reload count has to increase by one, but the post-reload assertion still depends on
rendering a copy within 15 s. No evidence here that the copy is missing or that
rendering alone is slow. No live rerun because this profile creates a Docker network and
replaces a runtime. Needs a restricted fixture run under load with the post-reload
recovery-copy result and render time recorded together.
