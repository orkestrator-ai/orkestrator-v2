# Docker fixture Files panel spec fails after the fake-engine cells

## Task analysis

Analysed 2026-12-06 against `main` at `5124c9a58`. Found by the image checks at the 2026-12-03 pins (#2629 follow-up), recorded in [upgrade-agents.md](../../development/upgrade-agents.md#image-checks-at-the-2026-12-03-pins).

### Tasks

1. **Make the container Files panel spec independent of the unread state earlier specs leave.** Status: done (2026-12-07).

### 1. Make the container Files panel spec independent of the unread state earlier specs leave

**Problem.** `mise run test:agent:docker:isolated` fails in its first shard. The case "Docker fixture container Files panel follows changes across switch, hidden document, reload and two windows" (`e2e/agent-testing/container-files-wiring.spec.ts:105`) times out after 360 s on its first `openFilesPanel` click. The click is on the Files panel's "Changes" tab, and a Sonner toast from the "Notifications" region keeps intercepting the pointer. The toast reads "Agent finished — fixture-container: The agent completed its work." (or "Agent needs your input" at the older commit). The test is deterministic in that order: it fails every time it runs after `container-fake-engines.spec.ts` and passes alone.

**Context.** Playwright runs a shard's files in path order, not in the order `DOCKER_FIXTURE_SHARDS` lists them (`apps/desktop/scripts/dev/isolated-browser.ts`). So `container-fake-engines.spec.ts` (Cursor and Pi cells on the fixture container) runs just before `container-files-wiring.spec.ts`, on the same profile and the same fixture container. The cells finish agent turns on that container, which leaves it unread. When the Files spec selects the container, `useUnreadEnvironmentSync` shows the unread toast (`showEnvironmentUnreadToast`, `apps/web/src/components/environments/environmentUnreadToast.tsx`), positioned `top-right`. That is where the Files panel header sits. Sonner pauses a toast's dismissal timer while the pointer is over it. Playwright's retried click keeps the pointer there, so the toast never leaves. The full run had 26 passes, eight opt-in skips and one failure.

**Investigation.** On beelink, 2026-12-06:

- Full run: `mise run test:agent:docker:isolated` exited 1. Shard 1: 10 passed, 3 skipped, 1 failed (this case). Shard 2: 16 passed, 5 skipped. The page snapshot showed the "Changes" tab selected and visible under the "Agent finished" toast.
- Alone on a fresh profile: 2 of 2 passed (97 s for this case).
- In the paired run, the four fake-engine cases passed on the same profile as the Files spec, then this case hung until the runner's 300 s no-output watchdog stopped it. See the [fixture reproduction setup](#fixture-reproduction-setup) for both commands.
- At #2629's parent `574501285`, with its own image (`claude` 2.1.326, `codex` 0.169.0, `opencode2` 2.3.1, `grok` 1.0.88, `pi` 1.5.2) and profile: the same pair failed the same way. With `ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS=480000`, Playwright reported "Test timeout of 360000ms exceeded". The snapshot showed the toast "Agent needs your input — fixture-container" over the panel. So the agent pin bump did not cause this.
- A [passing Docker fixture run on 2026-11-11](../../development/agent-testing.md#container-app-wiring-qualification)
  at `ef953263b` recorded 26 passed, five skipped and zero failed across both
  shards. The first failing revision remains unknown.

**Decisions.**

- **Where to fix it.**
  - **In the Files spec: after selecting an environment, dismiss any unread toast before driving the panel (recommended).** Click the toast, which Sonner dismisses, or move the pointer away and wait for the "Notifications" list to empty.
    - Pros: the spec stops depending on what earlier specs leave behind, whatever the shard order; a small change in one test file; no product change.
    - Cons: other specs that click near the top-right after an environment switch could still meet the same toast. Each would need the same helper, which could be shared from `e2e/agent-testing/`.
  - **In `container-fake-engines.spec.ts`: leave the fixture container read when the cells finish (select it and wait for the bell to clear).**
    - Pros: fixes the state at its source for every later spec.
    - Cons: the next spec that leaves a container unread brings the failure back; the Files spec stays fragile.
  - **In the product: move the unread toast away from the Files panel header, or stop it pausing on hover.**
    - Pros: a real user hovering the Files panel tabs is not blocked either.
    - Cons: a UI change with its own design question; a toast that pauses on hover is Sonner's default for good reason; the test should not depend on toast placement either way.

## Current state

Task 1 is done; the file has no open task.

Evidence, beelink, 2026-12-07:

- `mise run test:agent:docker:isolated` with the recording helper (before the
  annotation was added) exited 0 in 226 s. Shard 1: 11 passed, 3 skipped, 0
  failed; the four fake-engine cases ran before the Files spec on the same
  profile, and the Files panel case passed in 30 s. Shard 2: 16 passed, 5
  skipped, 0 failed. The eight skips are the opt-in cases this file's
  investigation lists.
- Paired command on a fresh profile, final code: 6 of 6 passed (203 s). The
  Files panel case passed in 106 s. Its annotations show the container still
  unread at every selection, and its toast shown once and clicked away each
  of the four times; `fixture-local` was read and showed none.
- Files spec alone on a fresh profile, final code: 2 of 2 passed (136 s), with
  no environment unread and no toast shown.
- `mise run test:agent:docker:isolated` on the final code exited 0 in 350 s.
  Shard 1: 11 passed, 3 skipped, 0 failed; the Files panel case passed in
  33 s after the four fake-engine cases on the same profile, and its
  annotations show the container's toast shown and clicked away at all four
  selections. Shard 2: 16 passed, 5 skipped, 0 failed.
- Two runs on the final code before that one exited 1 before any test ran:
  the fixture container's egress gateway could not apply its network policy
  (`ContainerLifecycleError:not-ready`). The host's unauthenticated GitHub API
  limit was spent at the time (`api.github.com/meta` answered 403, 0 of 60
  remaining until 21:43 UTC), and the gateway firewall needs GitHub's
  published ranges. The passing run started after the limit reset.

## Constraints and rationale

- Do not loosen the case (no longer timeout, no `force: true` click that hides the overlay). The fix must make the spec independent of earlier state.
- Docker fixture runs use isolated `dev:test` profiles and fake engines only; no paid provider calls.

### Fixture reproduction setup

Start a fresh disposable profile for each command below. If the example name is
already in use, choose a unique name and substitute it in the setup and test
commands.

```bash
mise run dev:test --profile files-toast-8348 --fixture --fixture-environments local,container \
  --no-agent-credentials --no-host-seed --agent-platforms cursor,pi --headless
```

Once the profile is ready, run one of these in another terminal.

```bash
# Files spec alone
ORKESTRATOR_AGENT_TEST_PROFILE=files-toast-8348 mise run test:agent:docker -- container-files-wiring.spec.ts --workers=1

# Fake-engine cells and Files spec on the same profile
ORKESTRATOR_AGENT_TEST_PROFILE=files-toast-8348 mise run test:agent:docker -- container-fake-engines.spec.ts container-files-wiring.spec.ts --workers=1
```

Stop and reset the disposable profile after each run. Follow the
[profile cleanup instructions](../../development/agent-testing.md#stop-and-reset).

## Related

- [Image checks at the 2026-12-03 pins](../../development/upgrade-agents.md#image-checks-at-the-2026-12-03-pins)
- [Agent testing](../../development/agent-testing.md)

## Assumptions and decisions

### Task 1: dismiss the toast from the spec, through a shared helper

Chose the recommended option. `e2e/agent-testing/unread-toast-support.ts`
holds the helpers and `container-files-wiring.spec.ts` uses them after every
environment selection; no product code changed and no timeout, forced click
or hidden overlay was added.

- **Waiting for a toast that is due, not any toast.** Before each selection
  the spec reads `hasUnreadWork` from `get_environment` (before the page load
  when the selection follows one). Only then does the helper wait for the
  toast; otherwise it only dismisses one already on screen. Waiting for a
  toast unconditionally would fail on a fresh profile, and checking only for
  one on screen could miss a toast that appears a moment after the click.
- **Recording toasts from page load.** The first version waited for the toast
  after the click and failed in the first isolated run (30 s with no toast
  found, the container's bell still lit). A page load that restores the
  selected environment shows its toast before the spec clicks anything, and
  the toast can expire before the spec looks. `recordToasts` keeps every
  toast a page shows from load, so "shown and gone" counts as shown.
- **Matching the description without a word boundary.** The toast's text
  content joins the title and the description with no space
  (`Agent finishedfixture-container: …`), so the match is just
  `<environment>: `.
- **Annotations.** Each selection is annotated `unread-toast` with whether the
  environment was unread, how many toasts were shown and whether one was
  clicked away, so a run's report shows which path it took.
