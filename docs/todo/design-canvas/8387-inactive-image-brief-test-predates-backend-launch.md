# Inactive image-brief design test predates the backend-owned launch

## Task analysis

Analysed 2026-12-16 against `main` at `b3871fe3d`. Found while running the
whole real-stack design file for the flaky-test review of the
design-canvas-and-artifacts cases (0380, 9868).

### Tasks

1. **Rewrite the inactive image-brief journey against the backend-owned design launch.** Status: open.

### 1. Rewrite the inactive image-brief journey against the backend-owned design launch

**Problem.** `an image brief drains after enqueue acknowledgement and fallback
failure while inactive` (`e2e/agent-testing/design-canvas.spec.ts`) fails on
every run at `expect.poll(() => tabDispatches, { timeout: 30_000 }).toBe(1)`:
`Expected: 1, Received: 0`. It is a deterministic failure, not a flake, so it
is not in the flaky-test registry. The design-only real-stack suite
(`mise run test:agent:design:isolated`) cannot pass while it fails.

**Context.** The test intercepts the renderer's
`/__orkestrator/invoke` calls. It holds `enqueue_prompt_queue_message` until
the tab hydrates and counts `dispatch_native_agent_intent` calls whose
`requestId` starts with `initial-prompt:`, then fails that dispatch to prove
the queued brief still drains while the environment is inactive. Since #2828
(`473c88c49`, 2026-12-13, "move workspace launch and link recovery into the
backend") the renderer asks the backend to launch the workspace
(`design_launch`). The backend reserves, creates the document, prepares the
agent and enqueues the brief itself
(`apps/backend/src/core/public-api/design-launch.ts`, the `queue-agent` stage
calls `context.invoke("enqueue_prompt_queue_message", …)`). No renderer
request carries an `initial-prompt:` id any more (`git grep 'initial-prompt:'
apps/web/src` finds nothing), so the interception never fires.

**Investigation.** On 2026-12-16, on Linux at branch head `7f612256c` (base
`fc552f5ce`), using the disposable credential-free Codex profile
`qa-design-2a31ba7a-full` (one worker, no retries):

- The whole design file, run twice (`--repeat-each=2`), passed 12 of 14. Both
  failures were this test, at the same poll.
- This test run alone also failed 1 of 1 the same way.
- The build stage's baseline run on `fc552f5ce` recorded the same symptom
  ("expected one renderer dispatch and saw zero"). See case 0380's
  Resolution.
- The other six journeys in the file passed in both repetitions, including
  quota recovery followed by this test and the unsent-draft test in the same
  profile.

**Decisions.**

- **What to do with the test.**
  - **Rewrite it to drive the backend launch (recommended).** Create a design
    with an image brief through the dialog, switch to another environment and
    assert on `design_get_launch` (stage `completed` or `link-session`) and on
    the prompt queue and transcript once it is active again.
    - Pros: tests what ships. The inactive-environment path is the invariant
      worth keeping.
    - Cons: the renderer-fallback half of the old scenario no longer exists,
      so a delayed-queue case needs a backend-side delay rather than a route
      interception.
  - **Delete it.**
    - Pros: no work.
    - Cons: loses the only real-stack check of an image brief launched into an
      inactive environment. `apps/backend/src/core/design/launch.test.ts`
      covers the launch stages but not the renderer's rehydration.

## Constraints and rationale

- Do not loosen or skip the test to get the suite green. Rewrite it or remove
  it in one deliberate change.
- When the test fails, the spec attaches a content-free `invoke-order` log
  (command names and timings, no arguments). Traces from this file are larger
  than the artifact sanitizer's 64 MiB limit and are discarded.

## Related

- [Design canvas architecture](../../architecture/design-canvas.md)
- [Case 0380](../../tests/flaky-tests/design-canvas-and-artifacts/0380-design-text-fallback-pane-persistence.md)
