# Ubuntu lost the Electron target while closing DevTools

- **ID:** 10369
- **Status:** open
- **Test:** `a real window sends its startup markers to the main process and none of its logger lines`
- **File:** `e2e/agent-testing/renderer-log-boundary-electron.spec.ts:345`

## Observation (2026-12-15)

PR #2843, base `36cd8cd68`, [job 152561835311](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/49550132526/job/152561835311), Ubuntu Xvfb, one worker. 24 passed, one failed in 2.8 min. The third repetition reported `electronApplication.evaluate: Target page, context or browser has been closed` at the call closing DevTools after inspector capture.

```sh
xvfb-run -a mise run test:logged -- --name native-menu-linux -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts application-menu-electron.spec.ts electron-cleanup.spec.ts renderer-log-boundary-electron.spec.ts --repeat-each=5 --retries=0
```

The following two repetitions succeeded. Ubuntu job 153136531196 on #2852 also reported `PASS native-menu-linux (187.2s, 5239 output bytes)` on December 16 with the same spec. This differs from the destroyed-window exception in 9939 and the quit deadline in 9984. The log does not establish whether the process exited or its debugging connection closed. Preserve the failure and collect the main-process exit code and signal if it recurs. No isolated rerun on beelink2 because this host lacks Xvfb and a shared display cannot be used.
