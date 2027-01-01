# A fixed date used as "the future" has passed

- **ID:** 11051
- **Status:** resolved
- **Date observed:** 2027-01-01
- **Test:** `disk usage hook reconciliation > initial skips loading and replacement snapshots update expanded rows`
- **File:** `apps/web/src/components/disk-usage/EnvironmentDiskUsageBreakdown.test.tsx`;
  the same mistake in `apps/backend/src/core/coordinator/notice-hierarchy.test.ts`
- **Failure:** `expect(received).toBe(expected)`: the first snapshot is still shown.
- **Command:** the `Tests (workspace)` job of CI run 53059206154, and
  `mise run test:files -- apps/web/src/components/disk-usage/EnvironmentDiskUsageBreakdown.test.tsx`
  on base commit `e3d17c5ca` (7 pass, 1 fail).

This is not a flake. It fails alone, every time and on every branch, from
2027-01-01T00:00:00Z. It is recorded here because this is where a person looks
when a test starts failing and nothing in the code changed.

## Resolution (2027-01-01)

- **Root cause:** the first snapshot was made with `new Date()` and the newer
  one had the fixed date `2027-01-01T00:00:00Z`. The hook keeps the later
  `measuredAt`. Once that date passed, the "newer" snapshot was the older one
  and the hook rightly refused it. The product code was correct.
- **Fix:** both snapshots have fixed dates in a known order. The test also
  offers the older one again and checks that it is refused.
- **Also fixed:** 25 tests in `notice-hierarchy.test.ts` failed with the clock
  five years ahead. A usage limit that resets on 2030-01-01 had to be ahead of the real
  clock, and an account switch dated that day had to be recent. Both now come
  from one base time read when the file loads.
- **Reproduced:** yes. The disk usage test failed on the day itself and with
  the clock 60, 400 and 1,826 days ahead. Both files now pass with it 400 days
  back, unchanged, and 60, 1,826 and 2,600 days ahead.
- **Stress:** not run; nothing here depends on load.

## Writing such a test

- When only the order matters, use two fixed dates and never `new Date()` for
  one of them.
- When the product compares with the real clock, pass it a fixed `now` if it
  takes one. If it does not, make every date from one base time
  (`const STARTED_AT = Date.now()`).
- Do not move the date to a later year. That only postpones the failure.

## What was checked

The search covered `*.test.ts(x)` and `*.spec.ts(x)` for written dates from 2027
on and for numbers that are such a time in seconds or milliseconds. It found 66
Bun test files. All ran with the clock 60 days ahead. All but the scheduler file
described below ran 1,826 days ahead, and all but it and the steer file ran
2,600 days ahead (February 2034). Only the two files above needed a fix.

| Near date | Why it is safe |
| --- | --- |
| `session-manager-prompt-provider-refusal.test.ts`, 8 and 10 January 2027 | The reset times are only copied to the session. |
| `session-manager-prompt.test.ts`, 15 January 2027 | The reset time is only written into a message. |
| `usage-history-record.test.ts`, 1 January 2027 | It is compared with a fixed observation day. |
| `event-reducer.test.ts`, 15 January 2027 | It checks the conversion from seconds to a date. |
| `session-title-index.test.ts`, 1 January 2027 | It is compared with other fixed dates. |
| `transcript-projection.test.ts`, `pipeline-transcript.test.ts`, `opencode-pipeline-transcript.test.ts`, 15 January 2027 | They check the conversion from milliseconds to a date. |

For dates in the recent past, 142 files that hold a date from October 2026 on
and also read the real clock, without faking it, ran with the clock 400 days
ahead. Only the disk usage test failed because of a date. Four of them hold only
opt-in live tests, which were skipped.

Not checked by running: about 800 other files with dates from October to
December 2026, and the browser specs. Dates before October 2026 were not searched.

## Moving the clock for one test run

Do not change the computer's clock. The runs above loaded a small library with
`LD_PRELOAD` that adds an offset to `clock_gettime`, `gettimeofday` and `time`
in the test process and its children. Run `bun scripts/test-files.ts` under it
directly, not `mise`, so that no shared queue or cache sees the false time.

File times, process start times and certificates stay real, so some tests fail
for that reason alone. To tell the two causes apart:

1. Run the failing file again only two days ahead. This is a hint, not proof. A
   pass there points to a date between the two offsets. A failure there suggests
   the shift itself, but a date that passes within those two days fails the same
   way: on 31 December, this record's 1 January date fails both 2 and 60 days
   ahead.
2. Before ruling out a fixed date, find the dates the test uses and run the file
   with the clock just before and just after each one that lies between now and
   the failing offset. Count any limit the product adds, such as a 24-hour age.
   A pass before and a failure after means that date is the cause. The same
   failure on both sides means that date is not.

The other failures in these runs were put down to the shift itself. This record
has no run on both sides of a date for them, so a date that passed in the first
two days is not ruled out there.

`host-test-scheduler-waiting.test.ts` hung under the library, and one case in
`steer-inactive-live-support.test.ts` met a certificate that had "expired"; both
files pass with only JavaScript's `Date` moved 60 and 1,826 days.
