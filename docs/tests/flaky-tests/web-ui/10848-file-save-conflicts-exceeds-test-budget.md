# File save conflict browser journey ran out its 120 s test budget

- **ID:** 10848
- **Status:** open
- **Date observed:** 2026-12-31
- **Test:** `file save conflicts preserve both versions through comparison, recovery and navigation`
- **Owning file:** `e2e/agent-testing/file-save-conflicts.spec.ts:27`
- **Base commit:** `e8955630f` (seen on `transcript-scroll-fixes-41f050db1526-r1` at `860ce19dd`)
- **Host:** Linux, 16 cores, no access to the Docker socket

## Observation

A build pipeline's Test step ran `mise run test:agent:browser:isolated`: three
profiles side by side, one worker each. This case ended after 156 s with
`Test timeout of 120000ms exceeded`. Its profile finished with 35 passed,
146 skipped and this one failed.

The report names no step. The page snapshot shows no environments, and the
screenshot shows the case's second environment gone and its first one being
removed, so the clean-up in `finally` was running. Whether the body had passed
by then is not known: an error thrown in it would have been hidden by the
timeout. The trace exceeded the sanitizer's 64 MiB limit and was removed.

Load was not recorded at the failure. The page showed the CPU at 100%, and the
15-minute average was 82 when the run had just ended.

## Rerun

The whole owning file passed alone on a fresh `--fixture --headless
--no-agent-credentials --agent-platforms codex` profile, one worker, load
average 34 to 50. This case took 39.1 s and the file's other case 26.7 s.

```sh
bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts --workers=1 e2e/agent-testing/file-save-conflicts.spec.ts
```

## Assessment

The branch changes transcript scrolling, and this case opens files, not a
transcript. A slow host is the likely cause, not a proved one. The capped file
tree journey ran out the same budget in
[2930](../previews-annotations-and-gateway/2930-capped-file-tree-exceeds-test-budget.md).
No test, wait or budget was changed.

The run used the suite's old module route, which made three Playwright calls for
each module and slowed every page load on a busy host.
[10725](10725-graph-node-click-outside-the-canvas.md) measured and replaced it, and
is a likely cause here too. This case stays open until it is repeated under load
with the new route.
