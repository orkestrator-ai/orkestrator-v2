# Attention page test: the cursor's timestamp spells the forbidden text

- **ID:** 10456
- **Status:** resolved
- **Date observed:** 2026-12-22
- **Test:** `attention.list > pages with three-byte names and 36-character IDs stay within fixture budgets`
- **File:** `apps/backend/src/core/public-api/public-api-attention.test.ts:404`
- **Base commit:** `370b5d043`
- **Original command:** `mise run test:logged -- --name full-default -- mise run test` (Linux container, default worker plan).
- **Failure:** `expect(JSON.stringify(largest.page)).not.toContain("xxxx")` failed after 102.76 ms. The page's cursor was `att2-mxxvs3vn-mxxxx9nm-0mxxxx8vg-d53149cef99f3930`; no interaction body was in the page.
- **Suite counts:** the run had 13 failing files. The others needed `zip` or `python3`, which this container lacks, failed under its `077` umask, or (one) came from the branch and was fixed.
- **Isolated rerun:** the aggregate runner's own rerun passed (1.6 s), and `mise run test:files` on the file later passed (8 tests).
- **Changed code:** the branch changes which model a Claude launch names; nothing in the attention page.
- **Cause:** the test looks for `xxxx` to prove the 4,096-character `x` body is left out, but the cursor carries times in base 36. Each time the clock's digits contain `xxxx` the assertion matches the cursor. Which run hits it depends only on the time, not on load.
- **Suggested fix:** look for a run of `x` longer than a base-36 time can be, such as `"x".repeat(16)`, or leave the cursor out of the text searched.

## Resolution (2026-12-30)

- **Root cause:** the test looked for `xxxx` anywhere in the page, and the
  page's cursor carries times in base 36. At some moments those digits are
  `xxxx`.
- **Fix:** the test leaves the cursor out of the text it searches and still
  looks for `xxxx`, so a short excerpt of the body fails it as before.
- **Reproduced:** yes — the recorded cursor
  `att2-mxxvs3vn-mxxxx9nm-0mxxxx8vg-d53149cef99f3930` fails the old check and
  is not searched by the new one, by reading. The clock was not set back to
  that moment.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 --
  bun test <file> --parallel=2 --only-failures` passed 10 of 10
  with an earlier form of the check, which looked for 32 `x` in the whole page.
  The present form was not stressed.
