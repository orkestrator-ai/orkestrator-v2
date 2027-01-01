# CLI/UI startup connection error during merge validation

- **ID:** 0511
- **Status:** open
- **Date observed:** 2026-10-21
- **Test:** `CLI changes reach an open renderer and survive a reload`
- **File:** `e2e/agent-testing/cli-ui.spec.ts:169`
- **Original command:** `mise run test:logged -- --name merge-isolated-browser -- mise run test:agent:browser:isolated`
- **Worker configuration:** one Playwright worker in the disposable `qa-browser-0a303d2e-7ff` profile; aggregate and component browser validation also ran on the host.
- **Failure:** the test exceeded 120000 ms waiting for the Expand/Collapse project origin button. The retained accessibility snapshot showed the app's “Orkestrator couldn’t connect” startup screen instead.
- **Suite counts:** 28 passed, 38 skipped, one failed across 67 cases (9.1 minutes); the runner stopped and reset its profile.
- **Isolated rerun:** a fresh `merge-cli-4f3a7998` fixture profile was started with `mise run dev:test --profile merge-cli-4f3a7998 --fixture --no-agent-credentials --agent-platforms codex`. `ORKESTRATOR_AGENT_TEST_PROFILE=merge-cli-4f3a7998 ORKESTRATOR_AGENT_TEST_RUN_ID=merge-cli-4f3a7998 mise run test:logged -- --name merge-cli-ui-owner -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/cli-ui.spec.ts` passed the unchanged owning file (exit 0, 6.4 seconds logged). The profile was then stopped and reset with the matching `dev:stop`/`dev:reset` commands.
- **Evidence:** `orkestrator-test-run.xV00m4/merge-isolated-browser.log.gz` under the host temporary directory; failure artifacts under `output/agent-testing/qa-browser-0a303d2e-7ff/browser/`.
- **Hypothesis:** intermittent renderer startup/connection failure before any CLI mutation. Concurrent validation was active, but the cause is unconfirmed. No implementation, assertion, timeout or skip changed.

## Triage note (2026-11-15)

Not changed. The owner is an `e2e/agent-testing` spec run through `playwright.browser.config.ts`, which this pass left alone because the config is shared with other groups' specs (a global assertion budget could loosen latency checks they rely on); no safe spec-local signal was identified without a live agent-testing profile. Stays `open`; Playwright agent-testing suites were not run.

## Triage note (2026-11-15, after the config change)

Follow-up: `playwright.browser.config.ts` now sets `expect: { timeout: 30_000 }` (its `timeout: 120_000` was already in place), but this case stays `open`: the test already exceeded the 120 s budget, on the app's "couldn't connect" startup screen; a wrong state, not a short deadline.

## Investigation (2026-12-08)

Stays `open`. No fix on `main`: since the last observation the owner changed
only in `5e04db61d` (label casing: "Repository settings", "Continue without
…"). Nothing changed the renderer's "Orkestrator couldn't connect" startup
path that the failure showed.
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
The first attempt lacked the packaged CLI client and printed no project envelope. After `mise run test:logged -- --name wclient -- mise run build:cli`, the next attempt reached the renderer but a Docker permission dialog intercepted the project click. The local journey now chooses Continue without Docker using the same handler as graph editing. It needs no container. The historical connection-error screen did not recur. Capture the first failed gateway request and backend readiness on that screen to distinguish startup from transport failure.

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

- **Hypothesis:** the page lost one of its modules while loading, for example through
  the network changes of
  [2340](../aggregate-validation-runs/2340-chromium-network-changed-under-docker-churn.md).
  Dropping one inner module of the app on a real profile gives the recorded
  "Orkestrator couldn't connect" screen, which does not reload by itself.
- **Why it stays open:** that shows what the screen looks like after a lost module,
  not why the recorded load failed. The recorded run kept no network log, and a
  backend that does not answer in time shows the same screen.
- **If the hypothesis is right**, `8c8f865e2` (#1812, 2026-11-05) removed the trigger
  after this observation: the shared browser fixture fetches modules outside
  Chromium.
- **Not run:** the owner, which needs the built CLI.
- **Needed:** a failing run's network log. A module request that ended in
  `ERR_NETWORK_CHANGED` confirms the hypothesis; a first gateway request that
  failed or never finished rules it out.
