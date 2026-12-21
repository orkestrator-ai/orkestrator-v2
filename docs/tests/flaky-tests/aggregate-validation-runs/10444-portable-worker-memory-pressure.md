# Timeouts on a 4 GiB portable worker

- **ID:** 10444
- **Status:** environmental
- **Date observed:** 2026-12-21
- **Base:** `ce24f806a0575ccbcde26b773fb7503fb40370da`

The shared worker had a quota of two CPUs, 4 GiB RAM and 4 GiB swap.
Both runs lost the interactive execution service for several minutes,
while the child test runners survived. The cgroup's swap use reached
4,294,701,056 bytes and memory pressure rose during the default suite.
The timing is consistent with the stalls, but does not establish a product
race. The runs were interrupted. No test deadlines or assertions changed.

## Default suite

`mise run test:logged -- --name resource-tests-all -- env ORKESTRATOR_TEST_HOST_WORKERS=2 ORKESTRATOR_TEST_HOST_MEMORY_MIB=2048 GOMAXPROCS=2 RAYON_NUM_THREADS=2 taskset -c 0,1 mise run test`
ran the workspace group with one worker. The guards and four of nine groups
passed, two groups failed and three did not run. In `apps/web/src/components/layout/AgentInfoButton.neutral-shapes.test.tsx`,
`a coded runtime notice leads with the shared title` timed out after
173892 ms against a 60000 ms deadline. The file passed alone with
`mise run test:logged -- --name worker-runtime-notice -- mise run test:files -- --parallel=1 apps/web/src/components/layout/AgentInfoButton.neutral-shapes.test.tsx`
in 0.3 s. Separate setup failures in the node-only and protocol tests
passed with zip and Python available, a 022 umask and no inherited shell
startup file or GitHub credentials.

## Component browser suite

`mise run test:logged -- --name resource-browser -- env ORKESTRATOR_VALIDATION_GRANTED_WORKERS=2 GOMAXPROCS=2 mise run test:browser`
had 49 passes, 2 failures, 2 interrupted, 6 skipped and 2391 not run.
In `e2e/AutoPipeline.spec.ts` on mobile Chromium, two tests exceeded
120000 ms. `a ticket whose confirmation began is read-only and can be confirmed again`
stalled in `page.screenshot` after fonts loaded. `confirmation finishes after leaving the tab without taking its selection`
stalled in `locator.click` after resolving the button.

All 15 passed in 79.4 s with
`mise run test:logged -- --name worker-auto-pipeline -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/AutoPipeline.spec.ts --project=mobile-chromium --workers=1`.
