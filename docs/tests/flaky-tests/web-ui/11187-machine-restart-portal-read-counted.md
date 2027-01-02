# Machine restart: the portal's own read was counted as a request (`MachineRestartSection.test.tsx`)

- **ID:** 11187
- **Status:** resolved
- **Date observed:** 2027-01-02 (twice)
- **Base:** `1f263547f` (CI run 53227178894, on `main` itself) and CI run
  53232030501 (pull request #3246, which does not touch this code; its merge
  base was not looked up). Job `Tests (workspace)` both times.
- **Test:** `a waiting restart can be cancelled`
- **File:** `apps/web/src/components/settings/machines/MachineRestartSection.test.tsx`
- **Command:** the web package's `test:workspace`.
- **Failure:** `expect(asked).toEqual([["cancel_host_restart", …]])` also received
  `["undefined", {}]` once before and once after that entry (1051 ms and 1021 ms).
- **Isolated rerun:** the runner's lone rerun of the file passed both times (536 ms
  and 852 ms).

## Resolution (2027-01-02)

- **Root cause:** the call is `get_node_summaries {"nodeIds":["bk_leaf"]}`, sent by
  `PortalStore.readNodes` (`apps/web/src/lib/portal/portal-store.ts`).
  `request_host_restart` and `cancel_host_restart` are routed writes, and 100 ms
  after one succeeds the store reads that machine again (`scheduleRefresh`). That is
  what the app should do. The stand-in `host()` ignored the command's name, so it
  recorded this read, which has no routed `command`, as `"undefined"`.
  - The entry before the cancellation was scheduled by an **earlier test of the same
    file**: nothing stopped the store's timer when a test ended.
  - The entry after it was scheduled by the test's own cancellation. It is there on
    every run, but the test is normally over within 100 ms.
  - The store's first read carries no arguments, so the stand-in threw and recorded
    nothing. That is why only a later refresh shows.
- **Not another file:** with the scheduling test logged, all 8 refreshes that fired
  during this file's tests, in 12 runs of its folder (12 files, `--parallel=2`),
  had been scheduled by this file. The other files matter only as load.
- **Fix:** the stand-in answers the store's two reads by name and refuses a command
  it does not know. A caller may swallow that error, so `afterEach` also fails with
  the command's name. `PortalStore.cancelScheduledRefresh()` stops the timer
  and drops what it was to read, so no later read takes it along, and `afterEach`
  calls it. Tests that only counted requests, or did not look at them, now
  compare them by name.
- **Reproduced:** yes, with the unchanged file, from `apps/web`. The starved runs
  printed the recorded difference exactly.

  | Condition | Before | After |
  | --- | --- | --- |
  | Alone, no added load | 0 of 40 failed | not repeated |
  | `bun test ./src/components/settings/machines --parallel=2` | 2 of 15 | 0 of 15 |
  | `bun ../../scripts/test-under-contention.ts --burners 2 -- bun test <file>` | 9 of 15 | 0 of 30 |
  | the same with `--burners 6` | 15 of 15 | 0 of 30 |

  The failures before the fix were spread over five tests of the file. The host has
  18 cores and its load average was between 18 and 40, most of it from other work.
- **On purpose:** `what the portal reads again after a restart was cancelled is not
  taken for a request` waits for that read. With the old stand-in it failed 5 of 5
  with `["undefined", {}]`.
- **Guarded:** `apps/web/src/lib/portal/portal-store.test.ts` checks that a cancelled
  read neither happens nor joins the next one. Two tests in the owning file check that
  its teardown cancels the read and names an unknown command.
- **Stress:** the "After" column above, measured when `cancelScheduledRefresh()` only
  stopped the timer. The full web suite was not run for this record.
