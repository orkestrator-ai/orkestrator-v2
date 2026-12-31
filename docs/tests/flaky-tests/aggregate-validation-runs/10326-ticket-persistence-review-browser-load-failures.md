# Ticket persistence review: component-browser failures under host load

- **ID:** 10326
- **Status:** resolved
- **Date observed:** 2026-12-14

No existing index entry matched these tests; this records a new case, not a
counted recurrence.

## Observation

- **Branch:** `backend-ticket-persistence-5d72a76aa6ae-r1` (Backend ownership
  04, Kanban ticket persistence), base `7b7788268`, tested commit
  `b047c4c33`. The branch does not change mail tiles, transcript
  annotations or transcript arrival.
- **Original command:**
  `ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=6000000 mise run test:logged -- --name browser -- mise run test:browser`,
  five Playwright workers, while other worktrees' aggregate runs shared the
  host. 2,342 tests: 2,170 passed, 168 skipped, 4 failed (41.7 min).
- **Failures:**
  1. `e2e/MailTiles.spec.ts:92` `find reveals a match below the mail preview
     and restores the saved expansion choice`: the predicate at line 126
     stayed `false` for 30 s.
  2. `e2e/NativeTranscriptAnnotations.spec.ts:42` `Enter in an annotation
     comment returns to the draft and the next Enter sends`: the `Message
     Codex` composer stayed not empty for 30 s after Enter (line 84).
  3. The same file's `Escape …` variant, the same assertion and timeout.
  4. `e2e/TranscriptArrival.spec.ts:288` `content updates and another append
     preserve an active entrance and following`: 4 animating samples where
     more than 4 were required (line 334).
- The public-site suite did not run, because `test:browser` chains it after
  the component suite with `&&`.

## Isolated rerun

```sh
mise run test:logged -- --name browser-failed-alone -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 e2e/MailTiles.spec.ts e2e/NativeTranscriptAnnotations.spec.ts e2e/TranscriptArrival.spec.ts
```

Passed (111.5 s), every test in the three files.

## Assessment

Common cause unconfirmed. The TranscriptArrival failure counts animation
frames sampled during an entrance, which a starved renderer produces fewer
of. The two annotation failures waited the full 30 s for a send to clear the
composer, which is longer than load alone usually explains and is worth
checking in the trace on recurrence.

## Next evidence

On recurrence, keep the Playwright traces (`output/playwright/test-results/`)
for the annotation cases and check whether the held send was dispatched.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. The five-worker Chromium batch reproduced the mobile
Enter failure. See the recurrence below. MailTiles and TranscriptArrival had no
failures. The single annotation miss gives no evidence for changing the group
deadline. The 17-spec Chromium run used five workers and zero retries (223 passed,
32 skipped, one failure in 10326).

## Recurrence (2026-12-16)

On Linux at base `fc552f5`, the recurrence check against origin/main reported
open. The first browser attempt lacked the Chromium executable at launch.
After it was available, the following selection completed in 217 s.

```sh
ORKESTRATOR_E2E_PORT=26853 mise run test:logged -- --name batch2 -- bunx playwright test --config e2e/playwright.config.ts --workers=5 --retries=0 --reporter=dot e2e/{DiffBase,DiffViewerMobile,ended-agent,EnvironmentAttention,EnvironmentNetworkPolicy,MailTiles,NativeTranscriptAnnotations,TranscriptArrival,SidebarMotion,CoordinatorActions,CloseRetention,PaneBreakpoint,NativeChatShellDockNotice,CompactRepositoryPopover,design-service-client,CodexSubagentCards,PullRequestTranscriptPane}.spec.ts
ORKESTRATOR_E2E_PORT=26854 mise run test:logged -- --name annotation --show-output -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output=output/annotation-isolated e2e/NativeTranscriptAnnotations.spec.ts
```

The sole failure was mobile Chromium, “Enter in an annotation comment returns
to the draft and the next Enter sends”, line 84. The composer stayed nonempty
for 30 s. The unchanged owner passed 6/6 alone in 19.9 s. The trace shows
the focus assertion, pre-send counter read and keyboard press followed by the
failed empty check. The post-send counter read is **after** that assertion,
so the trace cannot establish dispatch. Capture the fixture's dispatch count
on failure alongside focus and draft state. No owner assertion changed.
Local log: `/tmp/orkestrator-test-run.n8IyEi/batch2.log.gz`.

## Recurrence (2026-12-21)

- **Base:** `689ae27c2059fe5664834304fe7c064b526186fb`;
  `mise run flaky:recurrence -- 10326 --base 689ae27c2059fe5664834304fe7c064b526186fb`
  reported the case open and asked for this entry.
- **Command:** `mise run test:logged -- --name browser -- mise run test:browser`
  on the touch composer gap branch at `60b8a331a`, Linux host, load average
  about 55 to 60: 1 failed, 177 skipped, 2262 passed in 26.5 min.
- **Failure:** `[desktop-chromium] find reveals a match below the mail preview and restores the saved expansion choice`
  (`e2e/MailTiles.spec.ts:92`): the predicate polled at
  `MailTiles.spec.ts:126` stayed false for 30 s. The mobile case passed in
  the same run.
- **Rerun:** the complete owner alone with retries off passed:
  `mise run test:logged -- --name mailtiles-alone -- bunx playwright test --config e2e/playwright.config.ts e2e/MailTiles.spec.ts --retries=0`
  (exit 0, 24.7 s).
- **Status:** stays `open`; the branch changed only a coarse-pointer CSS rule
  and the TranscriptPaging spec and fixture, and no MailTiles code or test
  changed.

## Recurrence (2026-12-22)

- **Base:** `9c4813aef52dfa92cbbc2152de970596e131e484`;
  `mise run flaky:recurrence -- 10326 --base 9c4813aef52dfa92cbbc2152de970596e131e484`
  reported the case open and asked for this entry.
- **Command:** `mise run test:browser` in review preparation of
  `coordinator-hooks-432128667320-r1` at `70867b4de`, Linux host: 10 failed,
  179 skipped, 2285 passed in 32.2 min.
- **Failure:** `[desktop-chromium] find reveals a match below the mail preview and restores the saved expansion choice`
  (`e2e/MailTiles.spec.ts:92`): the predicate at line 126 stayed false for
  30 s, on the first attempt and on the retry. The mobile case passed.
- **Rerun:** at `10fb90a61` the complete owner alone, two workers, passed
  12/12 (19.3 s):
  `bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/MailTiles.spec.ts --workers=2`.
- **Status:** stays `open`. The third record of this one case, desktop only
  since 2026-12-21, so it is worth a case of its own if it is investigated.

## Recurrence (2026-12-23)

- **Base:** `0fc289553933619d741a145f9b25f690f543647b`;
  `mise run flaky:recurrence -- 10326 --base 0fc289553 --registry-ref origin/main`
  reported the case open.
- **Command:** the component suite in two shards of three workers each on
  `keep-awake-toggle-900a12e06478-r1` at `104d44435`, Linux host, load average
  about 25 to 45.
- **Failure:** `[desktop-chromium] find reveals a match below the mail preview and restores the saved expansion choice`
  (`e2e/MailTiles.spec.ts:106`): the predicate polled at line 140 stayed false
  for 30 s. The mobile case passed.
- **Rerun:** the complete owner alone with one worker passed (90 s).
- **Status:** stays `open`; the branch changed no mail or find code.

## Recurrence 2026-12-23 (worker settings layout review, address findings)

`responsive-machine-settings-d9089790791c-r1` at `b8d0cab79`, merge base
`0fc289553`. The branch changes the machine settings popup, not the transcript.
Mobile `e2e/TranscriptArrival.spec.ts:260` "a live authentication failure grows
its notice and recovery card in one track" sampled 2 animating frames where
`:281` needs more than 4, in shard 3/3 of the mobile suite (two workers, three
shards at once, no retries, host load about 15 on 12 cores). The same test
passed in an earlier complete mobile run and in a rerun of the shard, and the
complete owner passed with one worker (24 passed, 2.0 min).
`mise run flaky:recurrence -- 10326 --base
0fc289553933619d741a145f9b25f690f543647b --registry-ref origin/main` reported
`open`. No assertion, deadline, retry or skip changed.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `find reveals a match below the mail preview and restores the saved expansion choice` | `e2e/MailTiles.spec.ts` | Fixed: [10836](../web-ui/10836-mail-tiles-find-scroll-undone.md) |
| `Enter in an annotation comment returns to the draft and the next Enter sends` | `e2e/NativeTranscriptAnnotations.spec.ts` | Passed four repeats per project under load. |
| `Escape in an annotation comment returns to the draft and the next Enter sends` | `e2e/NativeTranscriptAnnotations.spec.ts` | Passed four repeats per project under load. |
| `a live authentication failure grows…`; `content updates and another append…` | `e2e/TranscriptArrival.spec.ts` | Own case: [0382](../web-ui/0382-component-browser-parallel-load.md) (open). |

Closed: nothing in this file is left without an owner.
