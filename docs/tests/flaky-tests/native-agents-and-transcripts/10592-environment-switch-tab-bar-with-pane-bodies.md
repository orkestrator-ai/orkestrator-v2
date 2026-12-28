# The environment-switch timing run paints a first visit's tab bar together with its pane bodies

- **ID:** 10592
- **Status:** resolved
- **Test:** `interaction-timing.spec.ts >> environment switch timing`
- **File:** `e2e/agent-testing/interaction-timing.spec.ts` (the last
  assertion, "highlight and tab bar paint before the pane bodies")

## Observation (2026-12-27)

- **Base:** `3f2764db5` (`git merge-base HEAD origin/main`), on branch
  `browser-design-tests-90be9a1c2211-r1`.
- **Host:** `arktech-mini`, Apple M5 Pro, 18 cores, macOS (Darwin 27.3.0),
  headless Chromium 161.0.8219.4, load average about 6 to 8.
- **Command:** `mise run test:agent:environment-switch` (one run, one
  Playwright worker, a fresh isolated profile). The owning spec always runs
  alone.
- **Symptom:** on the first visit to `switch-b` the tab bar and the agent
  tab's composer painted in the same frame, so
  `expect(212.5).toBeLessThan(212.5)` failed. Playwright reported 11 passed,
  1 failed and 1 skipped.

  | Report | Tree | Highlight | Tab bar | Agent | Result |
  | --- | --- | ---: | ---: | ---: | --- |
  | `111eabed` | clean `3f2764db5` | 65.7 | 226.4 | 226.4 | failed earlier, on the missing preview row |
  | `64b02adf` | `3f2764db5` with this branch's uncommitted changes | 117.3 | 117.3 | 230.3 | passed |
  | `3e0f7863` | `f6640b677` | 66.3 | 212.5 | 212.5 | failed on this assertion |

  The first row is the base without the branch's changes, so the branch did
  not introduce the shared frame. There an earlier assertion stopped the test
  before it reached this one.

## Resolution (2026-12-27)

- **Root cause:** an app fault, not a test fault. After a switch,
  `WorkspaceContent` held back the pane bodies for two frames so the tab bars
  could paint first, but it counted those frames from the click. A first
  visit still has to read its pane layout. When the sidebar highlight painted
  before that layout arrived, the two frames ran out with no tab bars on
  screen, and the tab bars and bodies then mounted in one commit. B shows it
  as a tie because its saved session lets the composer paint in that commit.
- **Fix:** `usePaneBodiesShown` (`apps/web/src/components/layout/`) starts the
  two frames once the incoming layout is ready. The assertion is unchanged.
- **Reproduced:** no — the recorded reports show the order, and
  `usePaneBodiesShown.test.tsx` models the late layout with controlled
  frames, but the browser failure was not forced before and after the fix.
- **Stress:** not run.
