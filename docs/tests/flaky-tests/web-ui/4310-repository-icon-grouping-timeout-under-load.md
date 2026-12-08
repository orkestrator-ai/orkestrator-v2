# Repository icon spec's project grouping case timed out once under host load

- **ID:** 4310
- **Status:** resolved
- **Date observed:** 2026-11-04
- **Test:** `project grouping keeps the icon at the row's leading edge` (`mobile-chromium`)
- **File:** `e2e/RepositoryIconAlignment.spec.ts:157` at the time of the failure

The first run of the owning file on branch `align-repo-icons-1f0b22955656-r1`
failed this one case with a bare `Test timeout of 30000ms exceeded.`, naming no
pending action. The page snapshot in its error context showed the fixture fully
rendered with its sort control on `By project`, so the page had loaded. The host
load average was between 48 and 85 a few minutes later. The cause is
unconfirmed. Its trace was overwritten by the next run before anyone read it.

```sh
ORKESTRATOR_E2E_PORT=14871 mise run test:logged -- --name repo-icon-alignment -- bunx playwright test --config e2e/playwright.config.ts RepositoryIconAlignment
```

That run: 13 passed, 1 failed, 40.7 s in total. The case passed in every later
run of the owning file: the same command with `--repeat-each=5` (70 of 70), once
more straight after clearing `node_modules/.vite` (14 of 14, 13.3 s), so a cold
Vite dependency cache alone does not reproduce it, then `--repeat-each=3` and
`--repeat-each=10` (140 of 140) after the changes below.

The `--repeat-each=3` run had one failure in a different case, `the activity ring
moves neither the icon nor its label, and stays centred` (41 of 42). That one is
not a flake and has a known cause, now fixed: the fixture wrote the activity
store directly, and the store's first read could land afterwards and clear it.
The fixture now serves the state from its fake backend.

At the time, a file-wide `beforeEach` opened the repository grouping page before
this case navigated to its own URL, so it and its machine grouping sibling were
the only cases with two navigations in their 30 s budget. That navigation was
removed afterwards because it served no purpose. There is no evidence that it
caused the timeout, so this case stays open until the timeout is seen again or
explained. No assertion, timeout or retry was changed for it.

## Triage note (2026-11-15)

Class A candidate (Playwright's default 5 s assertion / 30 s test deadline expiring on a loaded host). Not changed. The fix would be hang-watchdog defaults in `e2e/playwright.config.ts` (`expect.timeout` and `timeout`), but that config is shared with every group's component browser specs, so it is left for a separate decision rather than changed in a per-group sweep. Not reproduced; the browser suite was not run. Stays `open`.

## Triage note (2026-11-15, after the config change)

Follow-up: the hang-watchdog defaults this note deferred have now landed (`e2e/playwright.config.ts`: `timeout: 120_000`, `expect: { timeout: 30_000 }`), but this case stays `open`: the bare `Test timeout of 30000ms exceeded` named no pending action and the page snapshot showed the fixture rendered, so it is not established that the test was waiting on a real signal; cause unclear.

## Resolution (2026-12-08)

- **Root cause:** not established; the timeout named no pending action. The
  case and the behaviour it covered no longer exist.
- **Fix:** removed on main by `0237134fd5` (#2479, 2026-11-19, EL01
  repository environment list). It replaced the multi-machine sidebar's
  By machine, By project and By repository groupings with one repository list,
  migrated stored `project` and `machine` groupings, and rewrote
  `e2e/RepositoryIconAlignment.spec.ts` around the list's headings. The
  `project grouping keeps the icon at the row's leading edge` case (and its
  machine sibling), which loaded `/sidebar-drag?groups=1&merged=1&alignment=1`
  in project grouping, went with it; nothing in the suite asserts that
  grouping any more. `49ff24513` later changed only the heading-icon offset
  check. The suite's 120 s test budget from `6302f96c6` also replaced the 30 s
  default this case exceeded.
- **Reproduced:** no — the test was deleted with the feature, so there is
  nothing left to reproduce against.
- **Stress:** the current owner,
  `mise run test:logged -- --name flaky-4310-contention -- bun scripts/test-under-contention.ts --core 10 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-4310 e2e/RepositoryIconAlignment.spec.ts --repeat-each=10`,
  passed (exit 0, 500.6 s, 60 cases: three cases on both projects, ten times).
