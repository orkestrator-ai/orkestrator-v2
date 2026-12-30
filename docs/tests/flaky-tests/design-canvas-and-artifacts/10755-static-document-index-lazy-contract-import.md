# Find's static-document index read nothing before its contract had loaded

- **ID:** 10755
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Base commit:** `662147b8e` on the compact test list branch
- **Test:** `when the index reads > only while Find is searching; closing it stops the session`
- **File:** `apps/web/src/components/chat/static-document-search-index.hook.test.tsx`
- **Original command:** `mise run test:files -- <12 files>`, a pipeline Test step
- **Worker configuration:** four Bun workers, eight `apps/web` files
- **Failure:** `expect(reads.sort()).toEqual([...])` expected two publication ids and received `[]` after 10.95 ms.
- **Suite counts:** 63 passed, one failed in 13.26 s.
- **Isolated rerun:** `mise run test:files -- apps/web/src/components/chat/static-document-search-index.hook.test.tsx` passed (13 tests). Repeated alone in fresh processes, the test also failed: 2 of 30.

## Resolution (2026-12-30)

- **Root cause:** the index reads through the `transcripts` contract, which
  `lazy-domain-api.ts` imports on the first call in a process. The test waits
  with `flush()`, 30 microtask turns, which a cold import can outlast. Later
  tests in the file usually find the contract loaded. Same cause as
  [6561](../native-agents-and-transcripts/6561-native-tab-unrelated-field-render-count.md).
- **Fix:** the test imports the contract statically, so it is loaded before the
  first read. No assertion changed.
- **Reproduced:** yes — a temporary 50 ms top-level `await` in the contract
  module failed this test and seven others in the file in 3 of 3 runs; with the
  fix all 13 passed in 3 of 3 under the same delay.
- **Stress:** `bun test ./src/components/chat/static-document-search-index.hook.test.tsx --parallel=1 -t "only while Find"`
  in `apps/web`, six fresh processes at a time: 28 of 30 passed before the fix,
  120 of 120 after.
