# Graphs designer builds the design bake-off on the canvas, compiles it clean and saves it

- **ID:** 1311
- **Status:** open
- **Date observed:** 2026-10-29
- **Test:** `Graphs designer builds the design bake-off on the canvas, compiles it clean and saves it`
- **File:** `e2e/agent-testing/graph-designer-editing.spec.ts:223`
- **Original command:** `ORKESTRATOR_AGENT_TEST_PROFILE=graphs-213 ORKESTRATOR_AGENT_TEST_RUN_ID=graphs-213 mise run test:logged -- --name graphs-213-designer-e2e -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts graph-designer.spec.ts graph-designer-editing.spec.ts --workers=1`, against an isolated `dev:test --fixture --no-agent-credentials --agent-platforms codex` profile, run right after `graph-designer-mock.spec.ts` on the same profile (branch `graphs-213-mock`, item 213).
- **Failure:** After Control+Z the canvas still showed the same edge count (`expect.poll(draftEdgeCount).toBe(withBriefs - 1)`: expected 1, received 2) within the five-second poll.
- **Suite counts:** one passed (`graph-designer.spec.ts`), one failed.
- **Isolated rerun:** `ORKESTRATOR_AGENT_TEST_PROFILE=graphs-213 ORKESTRATOR_AGENT_TEST_RUN_ID=graphs-213 mise run test:logged -- --name graphs-213-editing-e2e -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts graph-designer-editing.spec.ts --workers=1` passed the complete unchanged owning file (17.7 s) on the same profile.
- **Evidence:** `orkestrator-test-run.rkSCrN` below the host temporary directory; artifacts under `output/agent-testing/graphs-213/browser/artifacts/` (not committed).
- **Hypothesis:** The window-level undo shortcut only acts when the key event's target is inside the designer or the document body; right after the "Connect to…" dialog closes, focus may still be in transit, so the keypress is ignored. Not confirmed; no assertion, timeout or skip changed.

- **Recurrence (2026-10-30):** The experimental-graphs review preparation
  repeated the same edge-count failure. Explicitly focusing the designer's
  Connect button before Undo passed once in the complete isolated suite and
  once in the focused graph-spec run, but the next complete isolated run
  failed the same assertion even after `toBeFocused()` passed. Focus alone
  therefore does not establish the cause; that attempted test change was
  reverted. The assertions and timeout remain unchanged. Evidence:
  `orkestrator-test-run.ukaJle/isolated-browser-final.log.gz` under the host
  temporary directory and
  `output/agent-testing/qa-browser-733773a3-88d/browser/artifacts/`.

- **Recurrence (2026-11-03):** The environment-terminology branch
  (`rename-environment-kinds-fbee095fc40a-r1` at `804d5c74e`) failed the
  same edge-count assertion (expected 1, received 2) in
  `mise run test:agent:browser:isolated` during review preparation
  (`output/agent-testing/qa-browser-95759210-821/`, 44 passed, 3 failed,
  94 skipped). The unchanged spec then passed with `--workers=1
  --retries=0` against a fresh disposable `dev:test --fixture` profile, both
  on that branch and on a detached `origin/main` at `b0dcf1660`, run
  together with `graph-designer.spec.ts` and `graph-run-view.spec.ts`
  (4 passed, 2 failed, 1 skipped on each; the two failures are tracked in
  to-do 2922, task 4). The branch changes no graph code.


## Background-message recovery review — 2026-11-05

On `49f025562`, the unchanged graph editing case failed keyboard undo at
`graph-designer-editing.spec.ts:227` (expected one edge, received two after the
5-second poll). The broad run used one worker and credential-free profile
`review-refusal-recovery`:

```sh
ORKESTRATOR_AGENT_TEST_PROFILE=review-refusal-recovery ORKESTRATOR_AGENT_TEST_RUN_ID=review-refusal-recovery mise run test:logged -- --name repair-browser -- mise run test:agent:browser
```

The run was intentionally interrupted for narrower validation: 34 passed,
3 failed, 50 skipped, 1 interrupted, 58 not run (563.6 seconds).
Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.LOCmhO/repair-browser.log.gz`.

After restarting the profile for the committed source fingerprint, the complete
unchanged owner passed alone (one worker, 19.8 seconds):

```sh
ORKESTRATOR_AGENT_TEST_PROFILE=review-refusal-recovery ORKESTRATOR_AGENT_TEST_RUN_ID=refusal-graph-owner mise run test:logged -- --name repair-graph-owner -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/graph-designer-editing.spec.ts
```

Artifacts: `output/agent-testing/refusal-graph-owner/browser/`.
No graph implementation, assertion, timeout or skip was changed; the cause
remains unconfirmed.

## Recurrence, a 16-core x64 Linux machine, 2026-11-06

In run 6 of the to-do 4222 task 3 qualification (`mise run test:agent:browser:isolated`,
credential-free Codex profile, branch based on `main` at `e6c3da899`, one worker,
load average about 60, with this work's Docker network churn), the case failed at a new
step: `expect(locator).toHaveText("QA design bake-off")` on
`[data-graph-designer] [data-graph-designer-title]` (line 363), element not found after
5 s. Its trace has no `net::ERR_NETWORK_CHANGED`, so it is not flake 2340. The same case
passed in the other six full runs of the suite that night (runs 1 to 5 and 7). It was not
rerun alone. The cause remains unconfirmed.

## Recurrence, dead-code removal review (7571, retired), 2026-11-13

Branch `remove-dead-bridge-be98778b92d1-r1` (base `17d28238c`, head
`c89a22b10`) failed the case at a new step in review preparation's
`mise run test:agent:browser:isolated`: line 311 expected acknowledgement
buttons for both `build` and `pr` but received only `build`. A teardown
`ArtifactBoundError` then followed, because the failure's `trace.zip` exceeded
the 64 MiB sanitization limit. The address stage reproduced it with the
complete unchanged owner alone (one worker) on a disposable credential-free
profile:

```sh
NODE_ENV= mise run dev:test --profile graph-ack-7571 --fixture --headless --no-agent-credentials --agent-platforms codex
NODE_ENV= ORKESTRATOR_AGENT_TEST_PROFILE=graph-ack-7571 ORKESTRATOR_AGENT_TEST_RUN_ID=graph-ack-7571-b bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/graph-designer-editing.spec.ts --workers=1
```

Three runs of that command on head `bbac0b251` gave pass (22.5 s), fail and
pass (21.8 s); the failure had the same trace-size error. The failed run's
`04-taint-pending.png` shows compile reporting `input-unbound
describe-pr.brief` ("nothing feeds it"). So one canvas connection, probably
`approve|outlet:approved` → `describe-pr|in:brief` at line 288, did not land,
and no taint reached `pr`. This is the same family as the undo symptom above:
a canvas edge gesture that silently has no effect. The branch changes no graph
designer, canvas or graph compiler code. No assertion, timeout or skip was
changed. Artifacts: `output/agent-testing/graph-ack-7571-b/browser/` (not
committed).

## Triage note (2026-11-15)

Not changed. The owner is an `e2e/agent-testing` spec run through `playwright.browser.config.ts`, which this pass left alone because the config is shared with other groups' specs (a global assertion budget could loosen latency checks they rely on); no safe spec-local signal was identified without a live agent-testing profile. Stays `open`; Playwright agent-testing suites were not run.

## Triage note (2026-11-15, after the config change)

Follow-up: `playwright.browser.config.ts` now sets `expect: { timeout: 30_000 }` (its `timeout: 120_000` was already in place), but this case stays `open`: the failure is a value mismatch (edge count 2 instead of 1 after Control+Z), not an expired wait.

## Investigation (2026-12-08)

Stays `open`. A test race was found and a spec fix is made, but it has not
been run in a browser.

- **No fix on `main`.** The spec changed since the last observation only in
  `a2609f28b` (dependency upgrade) and `5e04db61d` (label casing). Neither
  touches the undo step. The undo logic is unchanged, synchronous and correct:
  `graphDesignerStore.edit`, `undo` and `redo` replace the draft in one store
  update. The connection edit (`useGraphDesignerEditing.connect`) passes no
  `coalesce` key. The preceding redo of the judge move is recorded with
  `at: 0` (`redoGraphHistory`). So the connection cannot fold into another
  undo step, and there is no undo race to unit-test.
- **What the numbers say.** "Expected 1, received 2" means `withBriefs` was
  read as 2. The edges before this connect are two (`$inputs.ticket` and
  `$inputs.target` into `design`), so the count was taken before the new
  `design → judge` edge was in the DOM. Control+Z then removed that edge, and
  the count stayed at 2.
- **Why the edge is late.** Connecting to `judge|in:+` creates judge's
  `in:brief` port in the same edit. React Flow 13 draws an edge only once both
  handles are measured: `getEdgePosition` in `@xyflow/system` 1.0.0 returns
  `null` (error 008) for an unmeasured handle, and the edge wrapper renders
  nothing while its coordinates are null. `GraphCanvas` re-measures in a
  `useEffect` (`updateNodeInternals`) after the draft changes. The new edge
  therefore appears a frame or more after the dialog closes. Under host load
  that gap was wider than the gap between `toBeHidden()` and the count.
- **Fix:** `graph-designer-editing.spec.ts`
  takes the count before connecting, waits for exactly one more edge, then
  expects undo to return to the earlier count and redo to add the edge back.
  It now also asserts that the connection draws exactly one edge. No
  timeout or retry changed. `bun fmt --check` and `bunx oxlint` pass on the
  file. `mise run test:files` refuses Playwright specs.
- **Sweep browser attempt.** Fixture profile `flaky9dd-webui`
  (`NODE_ENV= ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run dev:test --profile flaky9dd-webui --fixture --headless --no-agent-credentials --agent-platforms claude`)
  started. But this session's user cannot reach the Docker daemon
  (`docker info` exit 1), so the app opened its modal "Docker permission
  required" dialog, which hides the sidebar. Every graph test in
  `ORKESTRATOR_AGENT_TEST_PROFILE=flaky9dd-webui ORKESTRATOR_AGENT_TEST_RUN_ID=flaky9dd-webui-a mise run test:logged -- --name flaky9dd-agent-specs -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/cli-ui.spec.ts e2e/agent-testing/graph-designer-editing.spec.ts e2e/agent-testing/graph-designer-mock.spec.ts e2e/agent-testing/graph-run-view.spec.ts --workers=1 --retries=0`
  failed at that dialog before reaching any graph step (7 failed, 4 skipped in all; the two `cli-ui` tests failed on `orkestrator project list printed no envelope (1)`, not investigated).
  The profile was stopped and reset with `dev:stop`/`dev:reset`.
- **Remaining failure:** The 2026-11-13 recurrence was a dialog connection
  that never reached the draft (compile reported
  `input-unbound describe-pr.brief`). It keeps this case open.

## Browser verification (2026-12-08)

The first credential-free run in profile `findings-9dd57a63-graph` stopped
before the graph steps at the Docker permission dialog. The spec now chooses
“Continue without Docker” if startup presents that dialog, since the journey
uses a local worktree. The focused rerun passed (1 test, 23.6 s), including
the connection and keyboard undo/redo assertions.

```bash
env -u NODE_ENV ORKESTRATOR_AGENT_TEST_PROFILE=findings-9dd57a63-graph \
  ORKESTRATOR_AGENT_TEST_RUN_ID=findings-9dd57a63-graph-rerun \
  mise run test:logged -- --name graph-designer-editing -- bunx playwright test \
  --config e2e/agent-testing/playwright.browser.config.ts graph-designer-editing.spec.ts
```

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. `docker info` reported permission denied.
The graph editing journey passed 2/2 before extracting its optional Docker dialog handler. It already waits for the extra edge before undo. Neither an incorrect count nor the missing `describe-pr.brief` input recurred. Capture the dialog selection and saved graph immediately after that connection on a failing run to distinguish a missing edit from a delayed edge render.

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

**A new failure, reproduced and fixed.** 1 of 18 runs timed out filling `Id` for the
"Open pull request" node: its "Identifier and description" section was still closed
after the click that opens it. The trace shows the draft's live compile landing during
that click. It added "3 issues to check" above the form, the row moved between press
and release, and the click was lost. The same can happen to a person who clicks within
a moment of adding a node.

- **Fix:** `GraphNodeEditor.tsx` always shows that row ("Not checked for issues yet",
  "No issues to check" or the count), so nothing below it moves. A new case in
  `GraphNodeEditor.test.tsx` fails on the old code.
- **After it:** 20 of 20 at a load average of up to 96, with `graph-designer-editing.spec.ts --repeat-each=10
  --workers=1 --retries=0` on two profiles at once.

**Still open.** The undo symptom was a race in the test, fixed on 2026-12-08. The other
one, a connection made in the dialog that was missing from the graph (2026-11-13), did
not recur, and this fix does not explain it: the dialog's buttons do not move when the
compile lands. The dialog, the store's edit and the compile step were read and no path
that loses the edit was found. Needs the saved graph straight after that step in a
failing run.

## Recurrence and fix (2026-12-31, stays open)

At `fba42df33`, load average about 160, the case failed at a new step: the designer was
not visible 30 s after the click on "Graphs" (line 87), and its panel was empty. `main` at
`e8955630f` failed the same way beside a passing run with the fix. The cause was the
suite's own module route, which is now cheaper:
[10725](10725-graph-node-click-outside-the-canvas.md), "the suite's module route made
every load slow". The connection missing on 2026-11-13 is a different failure, did not
recur, and keeps this case open.

## A failing run now keeps its trace (2027-01-01, stays open)

The trace this record lacks was deleted for its size, as on 2026-11-13. Measured in a
passing run of this case: 107 MiB, of which 87 MiB (279 of the 286 MiB event log before
compression) were the bodies of 5,056 `route.fulfill()` calls. That is how the suite
serves the app's modules, again after each reload. Saved network responses were 0.2 MiB.
The sanitizer (`e2e/agent-testing/artifact-sanitizer.ts`) now leaves those bodies out
and keeps the rest. With a deliberate failure at the end of the case, at a load average
of about 29, an 18 MiB redacted trace with all steps and requests remained. The missing
connection did not recur; its next failure should show what the dialog did.
