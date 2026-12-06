# Docker fixture Files panel spec fails after the fake-engine cells

## Task analysis

Analysed 2026-12-06 against `main` at `5124c9a58`. Found by the image checks at the 2026-12-03 pins (#2629 follow-up), recorded in [upgrade-agents.md](../../development/upgrade-agents.md#image-checks-at-the-2026-12-03-pins).

### Tasks

1. **Make the container Files panel spec independent of the unread state earlier specs leave.** Status: open.

### 1. Make the container Files panel spec independent of the unread state earlier specs leave

**Problem.** `mise run test:agent:docker:isolated` fails in its first shard. The case "Docker fixture container Files panel follows changes across switch, hidden document, reload and two windows" (`e2e/agent-testing/container-files-wiring.spec.ts:105`) times out after 360 s on its first `openFilesPanel` click. The click is on the Files panel's "Changes" tab, and a Sonner toast from the "Notifications" region keeps intercepting the pointer. The toast reads "Agent finished — fixture-container: The agent completed its work." (or "Agent needs your input" at the older commit). The test is deterministic in that order: it fails every time it runs after `container-fake-engines.spec.ts` and passes alone.

**Context.** Playwright runs a shard's files in path order, not in the order `DOCKER_FIXTURE_SHARDS` lists them (`apps/desktop/scripts/dev/isolated-browser.ts`). So `container-fake-engines.spec.ts` (Cursor and Pi cells on the fixture container) runs just before `container-files-wiring.spec.ts`, on the same profile and the same fixture container. The cells finish agent turns on that container, which leaves it unread. When the Files spec selects the container, `useUnreadEnvironmentSync` shows the unread toast (`showEnvironmentUnreadToast`, `apps/web/src/components/environments/environmentUnreadToast.tsx`), positioned `top-right`. That is where the Files panel header sits. Sonner pauses a toast's dismissal timer while the pointer is over it. Playwright's retried click keeps the pointer there, so the toast never leaves. All other Docker fixture cases passed in the same run.

**Investigation.** On beelink, 2026-12-06:

- Full run: `mise run test:agent:docker:isolated` exited 1. Shard 1: 10 passed, 3 skipped, 1 failed (this case). Shard 2: 16 passed, 5 skipped. The page snapshot showed the "Changes" tab selected and visible under the "Agent finished" toast.
- Alone: `ORKESTRATOR_AGENT_TEST_PROFILE=<p> mise run test:agent:docker -- container-files-wiring.spec.ts --workers=1`, on a fresh `dev:test --fixture --fixture-environments local,container --no-agent-credentials --no-host-seed --agent-platforms cursor,pi --headless` profile: 2 of 2 passed (97 s for this case).
- After the cells, on the same profile: `mise run test:agent:docker -- container-fake-engines.spec.ts container-files-wiring.spec.ts --workers=1`. The four fake-engine cases passed, then this case hung until the runner's 300 s no-output watchdog stopped it.
- At #2629's parent `574501285`, with its own image (`claude` 2.1.326, `codex` 0.169.0, `opencode2` 2.3.1, `grok` 1.0.88, `pi` 1.5.2) and profile: the same pair failed the same way. With `ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS=480000`, Playwright reported "Test timeout of 360000ms exceeded". The snapshot showed the toast "Agent needs your input — fixture-container" over the panel. So the agent pin bump did not cause this.
- The last recorded green Docker fixture run is in [0001](../agent-engines/0001-agent-interactions-and-permissions.md) (2026-11-06, `381efb5cb`). The shards were introduced after it (2026-11-11). When this order dependence began was not bisected.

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

## Constraints and rationale

- Do not loosen the case (no longer timeout, no `force: true` click that hides the overlay). The fix must make the spec independent of earlier state.
- Docker fixture runs use isolated `dev:test` profiles and fake engines only; no paid provider calls.

## Needs verification

- After the fix, `mise run test:agent:docker:isolated` passes on beelink, and the pair run above (`container-fake-engines.spec.ts container-files-wiring.spec.ts --workers=1`) passes.

## Related

- [Image checks at the 2026-12-03 pins](../../development/upgrade-agents.md#image-checks-at-the-2026-12-03-pins)
- [Agent testing](../../development/agent-testing.md)
