# Graph run view page stays blank after a reload under host load

- **ID:** 3610
- **Status:** open
- **Date observed:** 2026-11-03
- **Test:** `the Graphs designer lists the environment's runs from the backend`
- **File:** `e2e/agent-testing/graph-run-view.spec.ts:48`

During the to-do 2922 task 4 work (branch `sidebar-environment-3c8942d7b108-r1`,
based on `main` at `7b48c23fb`), a focused run of the graph journeys on the
disposable `graph-sidebar-2922` profile (`dev:test --fixture
--no-agent-credentials --agent-platforms codex --headless-electron`) failed this
case in `ensureProjectExpanded`: the fixture project's Expand/Collapse control
never appeared within 30 s after `page.reload()`. The failure screenshot is an
empty dark page and the error-context snapshot is empty, so the renderer had not
mounted. A throwaway probe on the same profile minutes earlier reached the
renderer's "Orkestrator couldn't connect" alert after a reload. The host load
average was about 56 (about ten builds running on a 16-core x64 Linux machine). The cause is
unconfirmed; host load starving the gateway or Vite during startup is the
working hypothesis.

The same case passed in the previous run of the same command, and the complete
owner passed alone straight afterwards (exit 0; the file's opt-in restart case
skips without `ORKESTRATOR_AGENT_TEST_GRAPH_RESTART=1`):

```sh
ORKESTRATOR_AGENT_TEST_PROFILE=graph-sidebar-2922 ORKESTRATOR_AGENT_TEST_RUN_ID=graph-sidebar-2922 mise run test:logged -- --name graph-run-view -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/graph-run-view.spec.ts --workers=1 --retries=0
```

The original command selected `graph-designer.spec.ts`, `graph-run-view.spec.ts`
and `graph-designer-editing.spec.ts` with `--workers=1 --retries=0` on the same
profile: 5 passed, 1 failed (this case, 34.2 s), 1 skipped. Sanitized browser
artifacts were under `output/agent-testing/graph-sidebar-2922/browser/artifacts/`
in that worktree. No assertion, timeout or skip changed for this failure.

## Renderer error ring review — 2026-11-11

Branch `renderer-error-ring-e3a48fce2746-r1` (to-dos 6300 and 6301), base
`498b68766`; `mise run flaky:recurrence -- 3610 --base 498b68766` reported
`open`. The spec and the Graphs designer are unchanged on the branch. Review
preparation's `mise run test:agent:browser:isolated` failed this case:
`locator('[data-graph-designer]')` was not visible within 5 s. The case alone on
fresh credential-free profile `e3a4-ring-r1` (`--agent-platforms claude`,
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off`) passed:
`mise run test:logged -- --name agent-browser-owners -- mise run test:agent:browser -- e2e/agent-testing/browser-gateway.spec.ts:2859 e2e/agent-testing/graph-run-view.spec.ts:48`
(the two `browser-gateway` cases in that run are recorded in 0484). No assertion,
timeout or skip changed.

## Triage note (2026-11-15)

Not changed. The owner is an `e2e/agent-testing` spec run through `playwright.browser.config.ts`, which this pass left alone because the config is shared with other groups' specs (a global assertion budget could loosen latency checks they rely on); no safe spec-local signal was identified without a live agent-testing profile. Stays `open`; Playwright agent-testing suites were not run.

## Triage note (2026-11-15, after the config change)

Follow-up: `playwright.browser.config.ts` now sets `expect: { timeout: 30_000 }` (its `timeout: 120_000` was already in place), but this case stays `open`: the first failure is a page that stayed blank for the helper's whole 30 s wait after `page.reload()` (the renderer never mounted), a wrong state; only the 2026-11-11 5 s `[data-graph-designer]` wait is covered by the new default.

## Investigation (2026-12-08)

Stays `open`. No fix on `main`: `mise run flaky:stale -- --group web-ui`
reports the owner unchanged since the last observation, and the commits it
cites (`7b48c23fb`, `498b68766`) are only the observation bases. Neither
blank-renderer failure after `page.reload()` is explained.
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
Both attempts timed out clicking the project after reload with the Docker permission dialog over the sidebar. The local run list journey now chooses Continue without Docker, sharing the graph editing handler. The historical blank document did not recur. A failing reload needs the document and module response statuses plus the first renderer error to identify why the app did not mount.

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

## Review follow-up (2026-12-16)

Multi Review noted that the 8/8 run above filtered `graph-run-view` to the
list journey, the only one that registered the handler. The launch and
approval journeys (`a graph launched from Run graph…`, `a human approval
waits…`) failed in `ensureProjectExpanded` after reload during review
validation. Every journey in the file uses local environments, so the
handler now sits in the file's `beforeEach`.

On a host where `docker info` is denied, profile `gr-run-view-500221`
(`mise run dev:test --fixture --no-agent-credentials --headless`), the
complete file passed with `--repeat-each=2` (exit 0) and again once more:
3 passed, 1 skipped (the opt-in profile-restart journey). A probe with the
handler removed failed the launch journey in `ensureProjectExpanded`. Its
screenshot shows the overlay was the "Docker permission required" dialog.
The profile was stopped and reset. This case stays open because the
original blank-document symptom was not reproduced.

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

**Not run.** The case needs the real Electron stack. `mise run dev:test
--headless` could not start it here: `electron: error while loading shared
libraries: libgtk-3.so.0`. It stays open because it was not tested; nothing
here says whether it still fails.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

- **Hypothesis:** the reloaded page lost its entry module, for example through the
  network changes of
  [2340](../aggregate-validation-runs/2340-chromium-network-changed-under-docker-churn.md).
  A page whose entry module is dropped stays blank for good, as recorded: it has
  nothing left to run.
- **Why it stays open:** that reproduces the symptom, not the recorded failure. The
  2026-11-03 run kept no network log, so a gateway or Vite server starved by the
  load of 56 is not ruled out.
- **If the hypothesis is right**, `8c8f865e2` (#1812, 2026-11-05) removed the trigger
  after this observation: the shared browser fixture fetches modules outside
  Chromium.
- **Separate failures in this file:** the 2026-11-11 one was a 5 s wait for the
  designer, since raised to the shared 30 s. The approval and launch journeys
  failed later behind the Docker dialog, which `28b9b7f1f` (#3066) removes from
  the whole browser suite. Neither explains the blank page.
- **Stress:** `graph-run-view.spec.ts` and `external-folder-drop.spec.ts` passed 72 of 72
  cases over 18 repetitions with 0 retries (the opt-in restart case is skipped).
  The blank page did not recur.
- **Needed:** the document and module responses of a failing reload. A module request
  that ended in `ERR_NETWORK_CHANGED` confirms the hypothesis.
