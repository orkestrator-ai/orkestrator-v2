# Claude two-reviewer resend: the second reviewer's resend never reached the model under load

- **ID:** 9968
- **Status:** resolved
- **Date observed:** 2026-11-17
- **Test:** `automatic switching on the pinned claude > two reviewers on one bridge each continue once, still read-only`
- **File:** `apps/backend/tests/account-switch-claude-live.test.ts` (scenarios in
  `apps/backend/tests/account-switch-resend-suite.ts`, runner
  `apps/backend/tests/account-switch-resend-runner.ts:89`, wait in
  `apps/backend/tests/account-switch-stack-host.ts:172`)
- **Observed from:** branch `update-sdks-agents-05fcb748288d-r1`, base
  `ec7178707`, during the Claude Code 2.1.326 / Agent SDK 0.3.326 bump, with
  the pinned 2.1.326 CLI and Codex 0.169.0 from the worktree
  (`ORKESTRATOR_POLICY_CLAUDE_PATH`, `ORKESTRATOR_POLICY_CODEX_PATH`).

## Failure

`mise run verify:accounts:resend-live` (both platform files,
`--parallel=2`, on a Linux host where other agents were running their own
checks): 19 passed, 1 failed in 123.34 s. The scenario failed after
123,318.86 ms with:

```text
Timed out waiting for both reviewers' resends:
[{"account":"soonest","refused":true,"resendTurn":false,"stoppedPromptCopies":1},
 {"account":"soonest","refused":true,"resendTurn":false,"stoppedPromptCopies":1},
 {"account":"later","refused":false,"resendTurn":true,"stoppedPromptCopies":1},
 {"account":"later","refused":false,"resendTurn":false,"stoppedPromptCopies":1},
 {"account":"later","refused":false,"resendTurn":false,"stoppedPromptCopies":1},
 {"account":"later","refused":false,"resendTurn":false,"stoppedPromptCopies":0}]
```

Both reviewers were refused on the first account, the bridge was replaced
(`replacing bridge: the active agent account changed`), and one reviewer's
resend reached the scripted model on the next account. The other reviewer's
resend did not arrive within the host's 120 s wait. The scenario host keeps
only the last 4,000 characters of its output, which showed no bridge health
or port error.

## Isolated reruns

- The scenario alone (`bun test --cwd apps/backend
  ./tests/account-switch-claude-live.test.ts --preload ../../tests/setup-node.ts
  --parallel=1 --test-name-pattern "two reviewers"`): passed in 25.8 s.
- The owning file alone (same command without the pattern): 10 of 10 passed
  in 28.2 s, the two-reviewer scenario in 27.5 s.

## Hypothesis

Load: the failing run shared the host with the Codex file and with other
agents' checks, and every Claude scenario took about four times as long as
alone. Not shown to be a product race. A slow host could still reach the same
gap if the second reviewer's resend is queued behind the first one on the
replacement bridge, so a recurrence should keep the full host output (raise
the 4,000-character tail) before raising any budget. Compare
[9967](9967-codex-account-switch-bridge-health-under-load.md), the Codex
file's load flake in the same suite, whose recorded cause is different (the
bridge never answered health, or could not bind its port).

## Recurrence on the Codex file, and a sweep (2026-12-08): still open

- **Recurrence (recorded first in 9967):** CI run 46490581041, job
  142101943109 "Tests (backend)", a push to `main` at `d7ecb7b91` on
  2026-11-30. `automatic switching on the pinned codex > two reviewers on one
  bridge each continue once, still read-only` failed after 134,053.26 ms
  (24,202 passed, 1 failed) with this case's symptom: both reviewers were
  refused on `soonest`, the bridge was replaced, and one resend turn reached
  `later`. The runner's rerun of the file alone passed (42.8 s).
  `mise run flaky:recurrence -- 9968 --base d7ecb7b91 --registry-ref
  origin/main` answered `open`. This case now covers the scenario on both
  platforms. The test name above names the Claude file.
- **What the two failures share:** in both, the reviewer whose resend
  "never arrived" was still sent something on the new account. After the one
  resend turn there are further `later` calls with `resendTurn: false` (three
  on 2026-11-17, two on 2026-11-30). On 2026-11-17 two of them carried the
  stopped prompt once (`stoppedPromptCopies: 1`), so that session continued
  its conversation. The host recognises a resend only by the last user
  message: the native marker, or a workflow's own continuation wording. Those
  calls ended with something else. So the second reviewer may have been
  continued another way (the 2026-11-30 output shows the coordinator's mail
  inject answered `outcome=retry reason=rejected` repeatedly in that window).
  Its resend may also have been dropped or merged. The evidence cannot tell
  which.
- **Change: the evidence now says which.** Each call in the scenario's
  evidence (`StackEvidence.calls`, `apps/backend/tests/account-switch-stack.ts`,
  filled in by `account-switch-stack-host.ts`) gains `lastUser`, the kind of
  its last user message: `resend-marker`, `workflow-resend`, `refused`,
  `stopped-prompt` (a previously refused prompt sent again verbatim), `other` or
  `none`. It also gains `userMessages`, the count. Both are content-free, and
  the wait's timeout prints them. A failed scenario now reports up to 24,000
  characters of the host's stdout and, separately, of its stderr
  (`scenarioFailureOutput` in `account-switch-evidence.ts`). The old
  report was the last 4,000 characters of both joined, which held none of the
  backend's resend decisions. No assertion, budget or skip changed.
- **Not reproduced:** with the pinned CLIs downloaded into the worktree (see
  9967's 2026-12-08 section), one copy of the
  `verify:accounts:resend-live` command passed (72.6 s). Two copies at once
  failed 18 scenarios, all with 9967's failed bridge start (empty call
  lists), none with this symptom.
- **Needed to close:** one recurrence with the new `lastUser` kinds and the
  longer tails. `other` on the second reviewer's later calls would mean its
  session was continued by another message (mail or a workflow nudge) instead
  of the resend. That would be a product race between the resend and other
  input to the same tab, to fix in the backend. `stopped-prompt` would mean
  the resend went out without its marker.


## Recurrence on 2026-12-08 (contention-split run)

The contention-split branch's `mise run test:logged -- --name full-tests --
mise run test:full` run started at `ec209c186` against merge base
`78220966c8f5c806e514d158d69c27fb15e96361`. The sensitive workspace group
reserved four slots. The backend reported 4,472 passed, two failed and
187 skipped across 282 files in 856.81 s. This scenario failed in
124,246.03 ms with `Timed out waiting for both reviewers' resends`. Both
reviewers reached the first account and only one resend reached the second.
The workspace output was captured under `orkestrator-test-run.GKbbhR`.

`mise run flaky:recurrence -- 9968 --base 78220966c8f5c806e514d158d69c27fb15e96361`
confirmed this is a recurrence of the open case. The complete owner passed
alone, 10 of 10 tests in 47.31 s, with:

```sh
mise run test:logged -- --name claude-account-switch-owner --show-output -- mise run test:files -- ./apps/backend/tests/account-switch-claude-live.test.ts
```

This run does not establish why the second resend missed the deadline.
The same backend group also had the Codex all-accounts-out assertion
tracked in [10183](10183-codex-all-accounts-out-resend-missing.md).

## Resolution (2026-12-16)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`.
Used `mise run download:claude` and `mise run download:codex`, temporary
homes and the scripted loopback provider. The recurrence check returned open.

- **Root cause:** The first reviewer hit its limit while its sibling was
  running, so the switcher returned `wait`. The sibling then got `resend`
  and replaced the bridge. The replacement reported the first session as
  idle, losing the error that triggered the next check. The branch runner
  sent a missing-result reminder instead. Coordinator mail also launched
  a separate CLI whose mode polluted the reviewer's launch evidence.
- **Fix:** The provider exposes the switcher's existing bounded wait by
  request ID. The branch runner rechecks that exact stop on settled idle,
  preserving the switcher's limits and the submitted-result check. A new
  request has no such proof. A Multi Review review round's first fix pass
  applied the same recheck (`pendingUsageLimitStop` in
  `apps/backend/src/core/usage-limit-pending.ts`) to Multi Review steps,
  build-pipeline consolidation and build-pipeline stage sessions. On every
  path a `stop` still accepts a result the turn already submitted and fails
  only without one, and a `resend` with a submitted result delivers queued
  worker mail before accepting it. The fixture counts launches from the observed
  environment bridges and requires evidence on both accounts.
- **Reproduced:** yes. One of four reviewer panels in the two-copy run
  described in 9967 failed (Claude, 187.9 s). Both calls were refused and
  only one later call was a workflow resend. Claude alone passed 10/10.
  Temporarily delaying the second Claude refusal by 3,500 ms in
  `startScriptedProvider` reproduced it alone (0/1, 121.4 s). Status and
  verdict tracing showed wait, replacement, idle and a reminder. The new
  graph test failed before the runner fix because there was no second
  decision. With the fix both resends arrived. The mode check then caught
  the coordinator launch (0/1). With scoped evidence the delayed panel
  passed on both platforms (2/2), including four Claude launches in
  `dontAsk` mode. The injection and tracing were removed.
- **Stress:** The final seven-file check passed 940/940 including five runs of
  the graph regression. The final background runs passed all four panels.

```sh
mise run test:logged -- --name switch-focused-final --show-output -- bun scripts/test-under-contention.ts --burners 3 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/graph/node-agent.test.ts ./src/core/agent-accounts/auto-switch.test.ts ./src/core/native-agent/workflow-account-handoff.test.ts ./src/core/native-agent/usage-limit-resend.test.ts ./tests/account-switch-evidence.test.ts ./src/core/review/fanout-usage-limit.test.ts ./src/core/agent-accounts/auto-switch-five-hour.test.ts --parallel=3 --only-failures --rerun-each=5
```

Run these two commands concurrently from the repository root. Both passed
20/20 with no skips (165.0 s and 166.5 s) after the fixes.

```sh
export ORKESTRATOR_POLICY_CLAUDE_PATH="$PWD/binaries/claude" ORKESTRATOR_POLICY_CODEX_PATH="$PWD/binaries/codex"
mise run test:logged -- --name switch-final-a --show-output -- taskpolicy -b env -u NODE_ENV bun test --cwd apps/backend ./tests/account-switch-claude-live.test.ts ./tests/account-switch-codex-live.test.ts --preload ../../tests/setup-node.ts --parallel=2 --only-failures
mise run test:logged -- --name switch-final-b --show-output -- taskpolicy -b env -u NODE_ENV bun test --cwd apps/backend ./tests/account-switch-claude-live.test.ts ./tests/account-switch-codex-live.test.ts --preload ../../tests/setup-node.ts --parallel=2 --only-failures
```
