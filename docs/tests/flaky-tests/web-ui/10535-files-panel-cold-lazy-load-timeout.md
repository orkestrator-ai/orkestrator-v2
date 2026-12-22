# Files panel: the cold lazy load outlasts the default wait under load

- **ID:** 10535
- **Status:** open
- **Date observed:** 2026-12-22
- **Base:** `5892f4afa287569e71d7b1e779041991ba499b2f`.
- **Observed head:** `node-registry-warning-282563342ce3-r1` while merging that
  base into `a2ac4847c`; the wrapper and test files matched the base.
- **File:** `apps/web/src/components/layout/shell-lazy-features.test.tsx`
- **Test:** `features loaded on demand (3003, LA-7) > the files panel shows its placeholder while cold, then the panel`
- **Failure:** `expect(received).toBe(expected)`, expected `true`, received
  `false`, after 1,385 ms: the `Loading files panel` placeholder was still
  shown when `waitFor` gave up.
- **Original command:** `mise run test:files --` with this file,
  `LazyCommandHandoverDialog.test.tsx`, `federation-ui.test.tsx`,
  `startup-closure.test.ts` and `tests/unit/component-fixture-server.test.ts`,
  run beside `mise run format:check`, `mise run lint` and `mise run typecheck`
  on macOS arm64, with a host load average of about 46.
- **Suite counts:** 113 passed and 2 failed of 115. The other failure was
  `LazyCommandHandoverDialog.test.tsx` (1,191 ms, the same cold load), changed
  in the same branch to await the import itself.
- **Isolated rerun:** `mise run test:files -- apps/web/src/components/layout/shell-lazy-features.test.tsx`
  passed, 6 of 6.

## Hypothesis

Unconfirmed. This is the file's first test, so its `waitFor` covers the cold
import of the whole `shell-features.ts` module graph with Testing Library's
default 1 s timeout. A busy host can take longer than that to transpile and
evaluate the graph. Awaiting `import("@/components/layout/shell-features")`
inside `act` after the placeholder assertion would keep the cold check and
remove the timer. Reproduce it under `scripts/test-under-contention.ts` first.
