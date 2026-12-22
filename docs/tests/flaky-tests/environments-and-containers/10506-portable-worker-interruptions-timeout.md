# Portable worker interruptions check exceeds its 60 s budget under load

- **ID:** 10506
- **Status:** open
- **Test:** `ork-worker works against a fake engine: interruptions`
- **File:** `tests/unit/portable-worker.integration.test.ts`

## Observation (2026-12-22)

macOS arm64, merge base `222101322`. The branch does not touch the test, its
scripts or `worker.sh`.

`mise run test:full` (nine groups; the contention-sensitive root group ran with
one worker beside the workspace and bridge groups) reported the case failed
after 60,140 ms: "this test timed out after 60000ms", with one dangling process
killed. The group's counts were 139 pass, 1 fail, 1 skip across 6 files.

The complete owner,
`bun test tests/unit/portable-worker.integration.test.ts --only-failures`,
then passed beside a few focused suites: 4 pass, 1 skip, 109.5 s. The part run
directly (`sh tests/unit/portable-worker/check.sh interruptions`) passed twice,
in 32.8 s and 32.0 s.

A second `mise run test:full` on the same host and base, later that day, timed
out the same case at 60,153 ms with the same group counts.

## Hypothesis

Load, not a hang. The part runs ten scenarios at once, each killing and
rerunning the launcher around every Docker call, and used about 117 CPU-seconds
of shell processes in 32 s. Half the budget is gone on a free host, so a busy
one can exceed it. Not reproduced under controlled load yet.
