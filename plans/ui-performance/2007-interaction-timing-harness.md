---
id: 2007
title: "Interaction timing harness"
phase: 2
plan: "none (the report's Measuring before and after)"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline (ui-performance 2007)"
branch: "ui-performance-timing-7b94644aabc7-r1"
pr: "#2690, #2717"
updated: 2026-12-08
---

# 2007 · Interaction timing harness

- **Report:** [Measuring before and after](../../docs/reports/2026-12-07-ui-responsiveness.md#measuring-before-and-after)
- **Depends on:** none
- **Blocks:** [3001](3001-environment-keep-alive.md), [3002](3002-urgent-and-deferred-updates.md), [3003](3003-startup-shape.md), [3004](3004-experiments.md)
- **Parallel with:** everything; it adds test tooling and edits no application code
- **Size:** M
- **Area:** `e2e/agent-testing/` or a sibling folder, a `mise` task, [`docs/development/`](../../docs/development/). Read [`docs/development/agent-testing.md`](../../docs/development/agent-testing.md) and [`docs/development/testing-guide.md`](../../docs/development/testing-guide.md) first.

## Goal

A repeatable figure for how long the app takes to respond to a click. The
repository can measure launch, terminal echo and request counts, but nothing
measures the time from an input to the frame that shows its result, which is
what this board is trying to shorten.

## What exists

- `apps/desktop/scripts/measure-launch.ts`: first window and mounted workspace.
- The browser harness in [`terminal-latency.md`](../../docs/development/terminal-latency.md#in-a-real-browser): keydown to echo in a terminal.
- `mise run efficiency:baseline` ([`efficiency-harness.md`](../../docs/development/efficiency-harness.md)): request counts and bytes.

## Work

- [x] Read how the terminal-latency browser harness starts its profile, signs in and times events, and reuse its lifecycle code.
- [x] Write a Playwright harness that, against an isolated `dev:test` profile with `--fixture` and a loopback model, performs a fixed list of interactions and records for each the time from the input event to the frame that shows the result:
  - switch to another environment; switch back;
  - switch tab within a pane;
  - first Cmd+K, second Cmd+K;
  - first settings open, second settings open;
  - first "New environment" dialog open;
  - open the project's Coordinator; open its board;
  - open the files panel; open a file from the tree;
  - send a prompt (input to the row appearing, and input to the composer being usable again);
  - press Stop (input to the first visible acknowledgement);
  - type twenty characters into the composer, idle and beside a streaming turn.
- [x] Take the timings from the browser's own Event Timing and paint entries where they are enough, and from a `MutationObserver` on the target element where the result arrives after a backend answer. Do not add instrumentation to the application for this.
- [x] Run each interaction several times and report the median and the worst, and say for each whether it was a first use (cold chunk) or a repeat.
- [x] **Slow-link mode.** A flag that throttles the browser's network to a fixed profile (state the latency and bandwidth in the output), for the browser-client case.
- [x] Write the results as JSON under `output/` (git-ignored) with the commit, the profile flags and the host, and print a short table.
- [x] Add a `mise` task for it and keep it on demand: it must not be part of `mise run test`, CI or review preparation.
- [x] Document it in a new `docs/development/interaction-timing.md`, list it in [`docs/README.md`](../../docs/README.md), and record a first baseline there with the host it was taken on.

## Tests

- [x] A unit test of the timing reducer (median, worst, cold against warm labelling) with fixed inputs.
- [x] A self-test mode that runs two interactions against the fixture and exits 0, so the harness's own breakage is caught without a full run.
- [x] The harness stops and resets its profile on success and on failure.

## Invariants to keep

- Isolated `dev:test` profile with `--fixture` only; never the production install or its data directory, and never ports 34121 or 34122.
- Fake or loopback models only. No paid provider call, ever, including in slow-link mode.
- The output contains no prompts, terminal contents, file contents or tokens (invariant 12); interactions are named, not recorded.
- Sign in with `mise run dev:login`; never print or save the gateway token.
- Signal only processes the harness spawned.
- On demand only. It boots a profile and takes minutes, so it follows the rule for the real-stack suites and stays out of every default run.

## Decisions

1. **Where the timings come from.**
   - Browser timing entries plus a `MutationObserver` on the result (recommended): measures what the user sees and needs no application code.
   - `performance.mark` calls added to the application: precise per feature. Con: instrumentation to maintain in every view, and it measures what the code thinks happened, not what was painted.
2. **Browser client or Electron.**
   - The browser client served by the profile (recommended): the same renderer, headless, and the only way to throttle the network.
   - Electron as well: covers IPC. Con: needs a display, and launch is already measured separately.

## Done when

- [x] One command produces the table and the JSON for the list above, normal and slow-link.
- [x] A baseline on the current tree is recorded in the new doc.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the unit test
through `mise run test:files`, and one full run of the harness itself through
`mise run test:logged`. The change edits `e2e/` tooling and a `mise` task, so
review preparation runs `mise run test`.

## Notes

- Record the implementing PR here and in the index when the pipeline opens it.
  Recorded 2026-12-08: the harness merged to `main` in #2690 (`6c02b8454`),
  and #2717 (`28c63aaa9`) fixed the shared timing probe to retain completed
  frame observations when confirmation runs late. The item is done.

- 2026-12-07: built as `mise run timing:interactions`
  (`apps/desktop/scripts/timing-interactions.ts`,
  `e2e/agent-testing/interaction-timing.spec.ts`, its probe and reducer).
  How to run it, how it measures and the first baseline are in
  [`interaction-timing.md`](../../docs/development/interaction-timing.md).
- The runner reuses the one-shot lifecycle of the other isolated suites
  (`apps/desktop/scripts/dev/isolated-browser.ts`): a supervised profile it
  starts, then stops and resets on success and failure. The terminal-latency
  spec's sign-in, loopback-model and layout-seeding code was copied rather
  than shared, as that spec keeps its own copies.
- The harness creates its own two local environments (`timing-local`,
  `timing-other`) in the fixture project rather than asking for
  `--fixture-environments`, so it needs no Docker and the self-test creates
  none.
- Pages load modules through Chromium's own network stack, not the browser
  suite's out-of-Chromium module route (`browser-test.ts`): the route would
  hide cold-chunk cost and bypass the slow-link throttle. A host interface
  change can therefore abort a load (flake 2340); the sign-in is retried, and
  a lost chunk shows as a failed or timed-out interaction in the report.
