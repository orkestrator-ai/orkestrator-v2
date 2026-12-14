# Ticket persistence review: component-browser failures under host load

- **ID:** 10326
- **Status:** open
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
