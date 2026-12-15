# Self-improvement save-failure message not found in time under load

- **ID:** 10317
- **Status:** open
- **Test:** `Settings → Self-improvement > a switch flips before the save answers and rolls back when it fails (ui-performance 2006, FB-10a)`
- **File:** `apps/web/src/components/settings/SelfImprovementSettings.test.tsx:293`

## Observation (2026-12-13)

- **Base:** `7b778826866dfece4c650a7f6c090b4ac4b19cc0`
- **Branch:** `cross-machine-build-bb168b40b385-r1` at `cc0f0500c`, ticket
  admission and Linear board move changes. It does not touch the
  self-improvement settings view or its test.
- **Command:** the Address Findings rerun of
  `mise run test:logged -- --name review-default-tests -- mise run test`,
  workspace group (contention-tolerant) run alongside the root and bridge
  groups and another worktree's suite. The web package reported 17,559
  tests: 17,548 pass, 10 skip, 1 fail (555.6 s).
- **Failure:** after the rejected save rolled the switch back,
  `await screen.findByText("Could not save the setting. Try again.")` timed
  out (test 1,190.75 ms; `findByText` uses Testing Library's default 1,000 ms
  wait). React logged "not wrapped in act(...)" warnings for the component
  around the failure.
- **Isolated rerun:** the aggregate runner's own rerun of the file passed
  13 of 13 in 688 ms (artifacts in `/tmp/orkestrator-test-run.h6xTai`). The
  previous full run of the same suite on this branch passed this file.
- **Hypothesis:** the message renders after the rejected save settles and
  the component re-renders; under parallel load that can take longer than the
  default wait after the rollback `waitFor` already spent part of the
  budget. Not reproduced.
