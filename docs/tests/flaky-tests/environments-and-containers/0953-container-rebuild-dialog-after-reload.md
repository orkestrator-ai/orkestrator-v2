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
  (full-network fixture, a 16-core x64 Linux machine).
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

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

Not run in the sweep: the restricted Docker fixture did not start on this host. It did
later that day, at `9beaa95ad` ([0506](0506-container-settings-rebuild-operation-pending.md)),
and this case passed once. One pass is no evidence that the cause is gone, so the case
stays open. Still needed: a failing run under load with the post-reload recovery-copy
result and its render time.

## Failed reads looked like an empty list — 2026-12-31 (stays open; one cause fixed)

- **Recurrence:** 2026-12-31, `mise run test:agent:docker:isolated` on a very
  busy machine. The page had shown the new copy and the operation had settled
  before the reload. After it, `Before a rebuild` was not visible within 15 s,
  and the page showed neither the list nor `Checking recovery copies…`, so the
  read had ended. The backend log and the trace were not kept.
- **Defect:** Container settings turned a failed `list_recovery_copies` into
  "no list" and drew nothing, exactly as for an empty one. It read again only
  when the lifecycle revision changed, which a settled operation never does.
  One lost request therefore hid the copies until the settings were reopened.
- **A cause, reproduced:** on Linux, Chromium aborts requests in flight with
  `net::ERR_NETWORK_CHANGED` when a Docker network or container interface
  appears or disappears
  ([2340](../aggregate-validation-runs/2340-chromium-network-changed-under-docker-churn.md)).
  The suite fetches modules outside Chromium for that reason, but commands
  still go through it, and the isolated Docker run has a second shard starting
  and removing containers. Measured on `a5d1ed3e8`, Linux x86_64, rootful
  Docker 29.10.1, with the restricted fixture and one recovery copy, opening
  the Container section repeatedly:

  | Code | Docker networks created and removed meanwhile | Opens | With an aborted list read | Copies missing after 3 s |
  | --- | --- | --- | --- | --- |
  | before | no | 3 | 0 | 0 |
  | before | yes | 8 | 2 | 2 |
  | after | yes | 22 | 4 | 0 |

  Both misses showed the recorded page: no list and no `Checking recovery copies…`.
  Development React mounts the section twice, so each open sends two list
  reads and only the second one's answer is used.
- **Sizes, checked:** the backend answers without a size when `docker system
  df` or `docker ps --size` fails, so measuring does not fail the read. It does
  keep the request open longer (about 250 to 350 ms against 40 to 90 ms here,
  and up to minutes on a busy Docker), and so more exposed to an abort.
- **Fix:** the list is read without sizes first, and the sizes in a second
  read whose failure leaves the copies listed. A failed list read is shown,
  offers **Try again** and is retried after 2, 5, 15 and 30 s; a list already
  shown stays. The first retry falls inside the test's unchanged 15 s wait.
- **Still unknown:** whether the 2026-12-31 read was aborted this way, failed
  for another reason or came back empty. The 2026-10-25 observation was on
  macOS, where Docker's interfaces are not the host's, so this cause does not
  explain it.
- **What a new failure shows:** the assertion's error lists every
  `list_recovery_copies` read of the page since the reload with its time and
  result (network error, HTTP status and error text, or revision and copies),
  what the page showed, and what the backend answers at that moment
  (`e2e/agent-testing/recovery-copy-reads.ts`). It waits at most 15 s for each
  of the last two, and the page's part is also a `recovery-copy-reads`
  annotation. A passing run in which a read failed carries that annotation too. An answer with 0 copies
  while the backend lists one points at the backend; reads that all failed
  name their error.
