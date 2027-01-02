# Coordinator usage: the agent information popover still loading when the one-second wait ends

- **ID:** 11173
- **Status:** open
- **Date observed:** 2027-01-02
- **File:** `apps/web/src/components/layout/AppShell.test.tsx`
- **Test:** `does not refresh open coordinator usage when unrelated pane state changes`
- **Base commit:** `1f263547fe7defe813a4c20d81a9e0afe8102499`, branch
  `browser-test-failures-4976838e2338-r1` at `7fac44f7f`. The branch has the same
  `components/layout/` files as that base.
- **Original command and worker configuration:** `mise run test:files` with this file and
  nine others, while `mise run typecheck`, `mise run lint` and a one-profile
  `mise run test:agent:browser:isolated` ran on the same 16-core Linux host.
- **Failure:** `expect(received).toBeGreaterThan(expected)`, expected more than 0,
  received 0, at the `waitFor` on the first usage refresh, after 1,410 ms for the whole
  test.
- **Suite counts:** 265 tests in 10 files: 264 passed, 1 failed.
- **Isolated rerun:** `mise run test:files -- apps/web/src/components/layout/AppShell.test.tsx`
  passed 5 of 5 (45 tests each).
- **Hypothesis:** not reproduced. The popover that asks for the refresh loads with a
  dynamic `import()` on its first opening (`preloadAgentInfoPopover` in
  `AgentInfoButton.tsx`), and this file never loads it beforehand. The wait, Testing
  Library's default of one second, then also covers loading that module on a busy host.
  Case [11072](11072-remote-rebuild-first-dialog-load.md) had the same shape.
- **Suggested fix:** call `preloadAgentInfoPopover()` before the file's first test, after
  showing that a held import causes this failure. No longer wait is needed.
