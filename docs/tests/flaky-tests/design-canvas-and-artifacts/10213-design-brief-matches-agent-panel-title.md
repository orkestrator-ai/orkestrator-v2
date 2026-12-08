# Design agent brief also matches the docked panel's title

- **ID:** 10213
- **Status:** resolved
- **Date observed:** 2026-12-08
- **Tests:** `an image brief drains after enqueue acknowledgement and fallback failure while inactive`
  and the guided-design steps of `real gateway saves a design and rehydrates another client's edits`.
- **Owning file:** `e2e/agent-testing/design-canvas.spec.ts`
- **Base:** `922113751` (`main`), branch `20261208-004236-320feaa13e4c`, no
  design or renderer change on the branch when first seen.
- **Host:** Linux (omarchy-hp, 12 cores), headless, credential-free.

## Observations

All with
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name design-isolated-N -- mise run test:agent:design:isolated --no-agent-credentials --no-host-seed --agent-platforms codex`
(one worker, a fresh disposable profile each time):

| Run | Image brief test | Guided design steps |
| --- | --- | --- |
| 1 | failed: `strict mode violation: getByText('Mock up the header', { exact: true }) resolved to 2 elements` (line 741) | not reached: the test had already failed at the design-tab click ([0380](0380-design-text-fallback-pane-persistence.md)) |
| 2 | passed | not reached (same) |
| 3, design-tab click fixed | failed, same violation (line 743) | failed: the same violation for `Mock up the sidebar` (line 308) |

Both violations name the same pair: the transcript's `<p>` and a
`span.min-w-0.flex-1.truncate.text-xs.font-medium.text-muted-foreground`.

The duplicate match became possible when `8548bad9e` (#2392, 2026-11-18)
added `AgentPanelTitle` to the docked design agent.

## Resolution (2026-12-08)

- **Root cause:** the span is `AgentPanelTitle` in
  `apps/web/src/components/design/DesignAgentDock.tsx`, which heads the docked design agent with the
  conversation's title. A session titled from its first prompt shows the
  brief there too, once the backend sets the title. The spec looked the brief
  up page-wide with a strict `getByText`, so it passed when the transcript row
  rendered before the title arrived and failed when the title came first.
- **Fix:** `36ec1b912` looks the briefs up inside the transcript
  (`getByTestId("transcript-region")`) at all three sites; what they assert is
  unchanged.
- **Reproduced:** yes — runs 1 and 3 above failed with the violation before the
  fix (three failures in four test runs that reached the step).
- **Stress:** the complete owner through the same command after the fix:
  run 4 passed (exit 0, 214.2 s, all five tests). Later runs are recorded in
  [0380](0380-design-text-fallback-pane-persistence.md)'s 2026-12-08 section.
