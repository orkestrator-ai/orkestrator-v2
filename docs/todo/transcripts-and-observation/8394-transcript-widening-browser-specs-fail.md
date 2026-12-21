# Transcript widening browser specs fail on Linux

## Task analysis

Analysed 2026-12-21 against `main` at `689ae27c2`. Found during the
Address Findings stage of the Codex inline-question dismissal pipeline
(branch `dismiss-inline-questions-ff7d91a03b04-r1`), whose changes do not touch
transcript paging.

### Tasks

1. **Make the two first-window widening specs pass again**: find why
   `Later message 19` never appears, then fix the product or the fixture.
   Status: open.

### 1. Make the two first-window widening specs pass again

**Problem.** `e2e/TranscriptPaging.spec.ts:817` ("native: widening the first
window holds a reader who scrolled up") and `:884` ("native: a reader
following the first window still follows once it widens") fail on both the
mobile and desktop Chromium projects. Each waits 30 s for
`[data-transcript-scroller]` to show `Later message 19` and finds no such
element. `mise run test:browser` therefore stays red on this host.

**Context.** Both specs load `/transcript-paging?short=1&first=1`, the cold
first-window fixture added with the first-window paint work (#2909,
`ac2f8d300`) and its review fixes (to-do 8373, task 4). Saved rows shown while
a session reconnects (#2905, `d2afc5120`) changed the same list in the same
week. Both commits are in `689ae27c2`.

**Investigation.** On 2026-12-21 (Linux, load from parallel worktrees):

- The four cases failed in a full `mise run test:browser` run, then again when
  the owning spec ran alone (`bun scripts/loopback-network.ts --free-port
  ORKESTRATOR_E2E_PORT -- bunx playwright test --config
  e2e/playwright.config.ts e2e/TranscriptPaging.spec.ts e2e/CloseRetention.spec.ts
  e2e/CreateEnvironmentDialog.spec.ts`).
- They failed the same way with every `apps/web/src` file the dismissal branch
  changes restored to `689ae27c2`, so the branch is not the cause.
- They are not in the flake registry; they fail alone, so they are not a flake
  by its definition.
- Not yet read: the Playwright traces and error context
  (`output/playwright/test-results/TranscriptPaging-native-wi-*`), and the
  fixture's `pagingFixtureFirstReads` / `pagingFixtureFullReadPending` values
  at the moment of failure.

**Decisions.**

- **Where to start?**
  - **Read the trace and the fixture state first, then decide between product
    and fixture (recommended).**
    - Pros: tells a real paint regression from a fixture that no longer
      answers the first-window read the way the tab now asks for it.
    - Cons: needs a careful trace read before any code change.
  - **Bisect `apps/web` between #2905 and `689ae27c2`.**
    - Pros: names the commit mechanically.
    - Cons: needs repeated checkouts and full rebuilds of the fixture server.

## Constraints and rationale

- Do not loosen, skip or retime the specs to make them pass; a held reader's
  position is the behaviour they protect.

## Related

- [8373-open-environment-agent-and-file-seeds.md](8373-open-environment-agent-and-file-seeds.md), task 4: the widening read these specs cover.
- [Flaky tests](../../tests/flaky-tests/0000-index.md): case 6460 covers the separate CloseRetention strict-mode failure seen in the same runs.
