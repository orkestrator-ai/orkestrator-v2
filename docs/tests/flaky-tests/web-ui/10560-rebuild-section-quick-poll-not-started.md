# Rebuild section: quick poll not yet started when the test reads it

- **ID:** 10560
- **Status:** resolved
- **Date observed:** 2026-12-22
- **Base:** `8ae5a2a96e7facd8d803bd20a21c228fb848dc1a`.
- **Observed head:** `database-rollback-853b47ae3c68-r1` at `f525ec35e`. The
  branch does not touch the section, its test or the coordinated poll.
- **File:** `apps/web/src/components/environments/EnvironmentRebuildSection.events.test.tsx`
- **Test:** `environment rebuild section lifecycle events > keeps the quick poll when the event subscription fails`
- **Failure:** line 278 expected the started poll delays to contain 2000 and
  received an empty list, after 28.64 ms.
- **Original command:** `mise run test:full`, in the contention-tolerant
  workspace group (6 worker slots) on Linux with 12 CPUs and a busy host.
- **Suite counts:** 51,079 pass, 1 fail, 179 skip across 3,563 files.
- **Isolated rerun:** the runner reran the owning file alone and it passed (540 ms).
  The same test passed in the full run of `dd54e3c6d` earlier that day.

## Hypothesis

Unconfirmed. The test waits for the rebuild's text and then reads the recorded
polls at once. The poll starts from an effect, and no poll of any delay had been
recorded, so the read probably came before that effect ran. It is not known
whether 10490, in the same file, has the same cause.

**Next evidence:** whether waiting for the first recorded poll, instead of for
the text, removes the failure under a reproduced load.

## Reproduced, 2026-12-23

On base `0fc289553`, with this test unchanged, CPU contention reproduces the
failure. From `apps/web`,
`bun ../../scripts/test-under-contention.ts -- bun test ./src/components/environments/EnvironmentRebuildSection.events.test.tsx --rerun-each=150`
failed this test in 65 of 150 runs, each with `Received: []`, and no other test
in the file.

This supports the hypothesis above.
[10490](10490-environment-rebuild-hidden-poll-read-count.md) had that cause and
was fixed by waiting for the poll to start. The same wait has not been tried
here, so this case stays open.

## Recurrence, 2026-12-23 (`update-backend-tests`)

- **Branch and base:** `update-backend-tests-ca95bffad3cc-r1` at `675fc0954`,
  base `0fc289553`. `flaky:recurrence` verdict: open.
- **Command:** `mise run test` on a 12-CPU x64 Linux host, load average 36 just
  before it started.
- **Failure:** the same assertion, expected to contain 2000 and received an
  empty list (19.49 ms). Case 10490's test, fixed on this branch, passed in the
  same run.
- **Isolated rerun:** the runner's one-file rerun passed (`PASSED ALONE`,
  1.4 s).

## Recurrence, 2026-12-23 (`machine-mentions`)

The same assertion on line 278 failed the same way (an empty list, after
83.43 ms) on branch `machine-mentions-40f3ab0c5acd-r1` at `92900b8da`, base
`0fc289553`. The branch does not touch the section, its test or the coordinated
poll. It was the only failure in the contention-tolerant workspace group of
`mise run test` (web: 18,722 pass, 1 fail, 10 skip), on a Linux host with 12 CPUs
where other worktrees held up to 19 of 12 worker slots. The run hit its 30-minute
deadline before the runner reached its isolated rerun. The unchanged owning file
then passed alone three times (8 pass each) with `mise run test:files`.

## Recurrence, 2026-12-24 (`chart-display-issue`)

The same assertion on line 278 failed the same way (an empty list, after
57.19 ms) on branch `chart-display-issue-a595cdefba6a-r1` at `ee159146f`, base
`ab6d099b4`, in the contention-tolerant workspace group of the review
preparation's `mise run test` on macOS (Apple M5 Pro, 18 CPUs).
`flaky:recurrence` verdict: open. The branch changes chart validation and
coordinator prompt text, not the section, its test or the coordinated poll. The
runner's one-file rerun passed (`PASSED ALONE`, 973 ms).

## Recurrences, 2026-12-28 (three GitHub runs in a row)

The same assertion on line 278 received an empty list in the
`Tests (workspace)` job of three consecutive CI runs, all on base `536a1a2e9`.
`flaky:recurrence` verdict: open. It was the only failed test in each job's
log, and the runner's one-file rerun passed each time (`PASSED ALONE`). Neither
pull request changes the section, its test or the coordinated poll.

| Run | Pull request | Head | Failed after | Alone |
| --- | --- | --- | --- | --- |
| 52374976960 | #3058 | `bf9f19c3f` | 13.23 ms | 390 ms |
| 52379133258 | #3058 | `238ca8cf1` | 18.12 ms | 524 ms |
| 52384457172 | #3060 | `857b18725` | 19.75 ms | 497 ms |

#3058 is branch `completed-work-wait-d9fb76a1d466-r1`, which changes coordinator
and control MCP code, nothing under `apps/web`. In run 52374976960 the job's web
suite counted 19,125 pass, 1 fail, 10 skip, and the owning file also passed alone
on a 16-CPU x64 Linux host (8 pass).

## Resolution (2026-12-28)

- **Root cause:** the hypothesis above, now confirmed. The test waited for the
  rebuild's text and then read the recorded polls at once. React commits the
  text before it runs the passive effect that calls `startCoordinatedPoll`, so
  on a starved host the list was still empty. The section is not at fault: that
  effect starts a poll for every running rebuild, with or without a live
  subscription.
- **Fix:** the test now waits until the quick poll has started, and only then
  checks that the slow backstop poll has not. Both assertions are kept. The
  file's other tests were read for the same pattern; none reads the polls
  before waiting for one.
- **Reproduced:** yes, in two ways.
  - Injected delay: with the poll's start held back 60 ms in a temporary copy of
    the section, the old test failed 10 of 10 with the recorded error and the
    fixed test passed 10 of 10.
  - CPU contention, whole file, on a 16-CPU x64 Linux host: the old test failed
    7 of 150 runs with the command above, and 7 of 300 when split over four
    cores as below. Every failure was this test with an empty list. The rate is
    lower than the 65 of 150 measured on 2026-12-23.
- **Still catches the fault:** the fixed test failed 10 of 10 against each of
  three broken temporary copies of the section: one that treats the failed
  subscription as live, one that starts no poll without a subscription, and one
  that starts the quick poll and then moves to the slow one.
- **Stress:** from `apps/web`,
  `bun ../../scripts/test-under-contention.ts --core <N> -- bun test ./src/components/environments/EnvironmentRebuildSection.events.test.tsx --rerun-each=75`,
  run at the same time on cores 12, 13, 14 and 15, passed 300 of 300 runs of the
  whole file after the fix.
