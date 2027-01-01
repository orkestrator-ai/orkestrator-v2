# Graph mock browser page closes during startup

- **ID:** 1315
- **Status:** open
- **Date observed:** 2026-10-30
- **Test:** `Graphs designer starts a mock run: no provider, no pull request, would-have-run records`
- **File:** `e2e/agent-testing/graph-designer-mock.spec.ts:60`

The focused graph-spec run on the disposable `graphs-switch-off-regression`
profile failed before opening the designer. `ensureProjectExpanded` was waiting
for the fixture project's Expand/Collapse control when Playwright reported
`Target page, context or browser has been closed`. The other three scenarios,
including the switch-off regression, passed. The cause is unconfirmed.

The complete unchanged owner passed alone (exit 0, 26.1 s):

```sh
ORKESTRATOR_AGENT_TEST_PROFILE=graphs-switch-off-regression mise run test:logged -- --name graph-mock-owner -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts graph-designer-mock.spec.ts --workers=1
```

The original command selected `graph-designer.spec.ts`,
`graph-designer-editing.spec.ts` and `graph-designer-mock.spec.ts` with one worker
and the same profile. Failure log: `orkestrator-test-run.Py4Ecz/graph-browser-owners.log.gz`
under the host temporary directory; sanitized browser artifacts:
`output/agent-testing/graphs-switch-off-regression/browser/artifacts/`.
No assertion, timeout or skip changed for this startup failure.

## Triage note (2026-11-15)

Not changed. The owner is an `e2e/agent-testing` spec run through `playwright.browser.config.ts`, which this pass left alone because the config is shared with other groups' specs (a global assertion budget could loosen latency checks they rely on); no safe spec-local signal was identified without a live agent-testing profile. Stays `open`; Playwright agent-testing suites were not run.

## Triage note (2026-11-15, after the config change)

Follow-up: `playwright.browser.config.ts` now sets `expect: { timeout: 30_000 }` (its `timeout: 120_000` was already in place), but this case stays `open`: the recorded failure is a closed browser target, not an expired wait.

## Investigation (2026-12-08)

Stays `open`. No fix on `main`: `mise run flaky:stale -- --group web-ui`
reports the owner unchanged since the last observation, and the case cites no
commit. The recorded failure is a page closed under `ensureProjectExpanded`
before the designer opened; no change to that startup path was found.
The owner was run once in this session on fixture profile `flaky9dd-webui` (`NODE_ENV= ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run dev:test --profile flaky9dd-webui --fixture --headless --no-agent-credentials --agent-platforms claude`) with
`ORKESTRATOR_AGENT_TEST_PROFILE=flaky9dd-webui ORKESTRATOR_AGENT_TEST_RUN_ID=flaky9dd-webui-a mise run test:logged -- --name flaky9dd-agent-specs -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/cli-ui.spec.ts e2e/agent-testing/graph-designer-editing.spec.ts e2e/agent-testing/graph-designer-mock.spec.ts e2e/agent-testing/graph-run-view.spec.ts --workers=1 --retries=0`.
That run says nothing about this case. This session's user cannot reach the
Docker daemon (`docker info` exit 1), so the app opened its modal "Docker
permission required" dialog. Every graph test timed out in
`ensureProjectExpanded` behind that dialog. Both `cli-ui` tests failed
earlier with `orkestrator project list printed no envelope (1)`, which was
not investigated (7 failed, 4 skipped). The profile
was stopped and reset with `dev:stop`/`dev:reset`. Needed: a run of the
unchanged owner on a host session with Docker access, or through
`mise run test:agent:browser:isolated`.

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. `docker info` reported permission denied.
Both attempts missed the project button while the Docker permission dialog hid the workspace. The mock journey now explicitly chooses Continue without Docker, sharing the graph editing handler. The historical page closure did not recur. Capture browser process exit and profile teardown timing when the page closes to locate the cause.

The first four-journey run passed 2 and failed 6 in 8.9 minutes
(`/tmp/orkestrator-test-run.nO6XIW/wlive.log.gz`). The fresh invocation
after the shared handler change passed 8/8 in 262.9 seconds, including
2/2 for this case. The local profile was stopped and reset. This case
stays open because the original symptom was not reproduced.

```bash
# Start in a separate terminal with the CLI built and a fresh profile name.
export ORKESTRATOR_HOST_REACHABILITY_CHECK=off
env -u NODE_ENV mise run dev:test --profile wui500221 --fixture --no-agent-credentials --no-host-seed --agent-platforms codex --headless
# In the test terminal after dev:status reports ready
export ORKESTRATOR_HOST_REACHABILITY_CHECK=off
env -u NODE_ENV ORKESTRATOR_AGENT_TEST_PROFILE=wui500221 ORKESTRATOR_AGENT_TEST_RUN_ID=wui500221-b mise run test:logged -- --name wlocal -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/{cli-ui,graph-designer-editing,graph-designer-mock,graph-run-view}.spec.ts -g 'CLI changes reach|builds the design bake-off|starts a mock run|lists the environment' --workers=1 --retries=0 --output=output/playwright/wlocal --repeat-each=2
```

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

**Not run.** The case needs the real Electron stack. `mise run dev:test
--headless` could not start it here: `electron: error while loading shared
libraries: libgtk-3.so.0`. It stays open because it was not tested; nothing
here says whether it still fails.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The owner passed 7 of 7. The page closed once, on 2026-10-30, with no browser log.
Needs the browser's exit reason from a recurrence.
