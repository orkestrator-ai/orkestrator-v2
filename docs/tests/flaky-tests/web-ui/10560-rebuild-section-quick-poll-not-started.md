# Rebuild section: quick poll not yet started when the test reads it

- **ID:** 10560
- **Status:** open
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

## Recurrence, 2026-12-28 (`completed-work-wait`)

The same assertion on line 278 failed the same way (an empty list, after
13.23 ms) on branch `completed-work-wait-d9fb76a1d466-r1` at `bf9f19c3f`, base
`536a1a2e9`, in GitHub's `Tests (workspace)` job of run 52374976960.
`flaky:recurrence` verdict: open. The branch changes coordinator and control MCP
code, nothing under `apps/web`. It was the only failure in that job (web:
19,125 pass, 1 fail, 10 skip). The runner's one-file rerun passed
(`PASSED ALONE`, 390 ms), and so did the file alone on a 16-CPU x64 Linux host
(8 pass).
