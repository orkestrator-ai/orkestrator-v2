# Sidebar render count: extra commits under aggregate load

- **ID:** 10552
- **Status:** open
- **Date observed:** 2026-12-22
- **Base:** `27af89592f8991677eaad066eafa124a015a9544`.
- **Observed head:** `database-rollback-853b47ae3c68-r1` at `4a396923d`. The
  branch changes no file under `apps/web`.
- **File:** `apps/web/src/components/sidebar/HierarchicalSidebar.render-count.test.tsx`
- **Test:** `one environment's field change re-renders only its row (activity mode)`
- **Failure:** `expect(sidebar.commits()).toBe(1)` at line 156 received 3, after
  2,050 ms. The changed row had rendered once and no other row had.
- **Original command:** `mise run test:full`, in the contention-tolerant
  workspace group (6 worker slots) on Linux with 12 CPUs, a load average of
  about 20 and other worktrees' suites running.
- **Suite counts:** one of two failures in the web package. The other,
  `startup-closure.test.ts`, was a real failure of this base, fixed on main.
- **Isolated rerun:** `bun test src/components/sidebar/HierarchicalSidebar.render-count.test.tsx`
  in `apps/web` passed, 3 of 3, with one commit in both modes.

## Hypothesis

Unconfirmed. The count covers every commit of the sidebar between the change
and the assertion, so a commit from a timer or a late asynchronous read started
by the first render would be counted when a slow host delays it past the
baseline. No row rendered again, so the extra commits came from elsewhere in the
sidebar.

**Next evidence:** which component the two extra commits belong to.
