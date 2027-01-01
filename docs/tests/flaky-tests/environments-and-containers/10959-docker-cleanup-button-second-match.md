# Docker tab cleanup test: another profile's container adds a second button

- **ID:** 10959
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `Global settings opens the Docker tab and reviewed cleanup`
- **File:** `e2e/agent-testing/container-rebuild-cycle.spec.ts`
- **Command:** `mise run test:agent:browser:isolated` in the Test step of a review of
  `23a195d54`, merge base `e8955630f`, on a shared 16-core Linux host.
- **Failure:** strict mode violation at line 86: `getByRole('button', { name: /Review
  cleanup/ })` matched two buttons.

## Resolution (2026-12-31)

- **Root cause:** in the test. The Docker tab always has "Review cleanup…". It adds
  "Review cleanup (n)" while the host has an Orkestrator container that no environment
  claims. Docker is shared, so another run's container can appear there. It did not last:
  the page captured after the failure lists no container and has one button.
- **Fix:** the test clicks "Review cleanup…" by its whole name.
- **Reproduced:** no. The error names both buttons, and `DockerSettings.tsx` shows when
  the second one appears.
- **Stress:** none run.
