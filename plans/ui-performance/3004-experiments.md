---
id: 3004
title: "Experiments: WebGL terminal, decode skipping, one open-environment read"
phase: 3
plan: "IN-3, PL-4, PL-5"
status: not-started
depends_on: [1004, 2004, 2007]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-07
---

# 3004 · Experiments: WebGL terminal, decode skipping, one open-environment read

- **Report:** [IN. Typing, resizing and streaming](../../docs/reports/2026-12-07-ui-responsiveness.md#in-typing-resizing-and-streaming) (IN-3), [PL. Data sent from the backend](../../docs/reports/2026-12-07-ui-responsiveness.md#pl-data-sent-from-the-backend) (PL-4, PL-5)
- **Depends on:** [1004](1004-terminal-drag-find-and-paint.md), [2004](2004-first-visit-reads.md) (shared files), [2007](2007-interaction-timing-harness.md) (the measurement)
- **Blocks:** nothing
- **Parallel with:** 3001, 3002, 3003, except that 3001 and this item both edit the terminal files
- **Size:** S, S and L: three independent experiments
- **Area:** `apps/web/src/lib/terminal-xterm.ts`; `packages/protocol/src/contract`; `apps/backend/src/core/commands/registry-native.ts` and the environment-open reads

## Goal

Three ideas whose gain the report could not estimate from code. Each is
measured, and kept only if the figure justifies it. An experiment that shows
no gain is closed with its figure, and that is a complete outcome. The three
are independent: if one needs a pull request of its own, give it a new ID in
this phase.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| IN-3 | xterm loads only the fit, serialize and web-links add-ons, so it uses its default DOM renderer. | `apps/web/src/lib/terminal-xterm.ts:104-110`; `apps/web/package.json:50-53`; `docs/development/terminal-latency.md:180-186` | re-checked | Unknown until measured |
| PL-4 | Every command result is decoded against its schema unless the command is marked a hot path, and hot-path decoding is skipped only outside development and tests. Eleven commands are hot paths, all terminal and tmux. The file tree, the pipeline list and the environment list are validated on every read. Batches are also re-stringified to check their size. | `packages/protocol/src/contract/client.ts:416-423`; `packages/protocol/src/contract/command.ts:279-285`; `apps/web/src/lib/node-scope/domains/domain-api.ts:59-66`; `apps/web/src/lib/backend/projects-environments.ts:114-119` | re-checked (the decode and the gate); traced (the count and the size check) | Unknown until measured |
| PL-5 | Opening an environment reads the layout, then the pane dependencies, then each tab's transcript and state. The backend rejects any live window other than 100 messages and 512 KiB, so the first transcript read is always the full window. | `apps/backend/src/core/commands/registry-native.ts:70-76`; `apps/web/src/hooks/useNativeAgentSession.ts:2076-2083`; `packages/protocol/src/native-agent.ts:3090-3093`; item 2004's NV-3 citations | re-checked (the window check); traced (the rest) | Medium, after 2004 |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.

### IN-3, the WebGL renderer

- [ ] Look up the current documentation of `@xterm/addon-webgl` for the xterm version in `apps/web/package.json`.
- [ ] Record a baseline with the terminal-latency browser harness (idle, busy, and agent visible) and with item 2007's splitter-drag interaction.
- [ ] Behind a development flag, load the add-on for the visible terminal only, with a fallback to the DOM renderer on context loss and when a context cannot be created. Dispose it when the terminal is hidden.
- [ ] Measure again. Record the figures, the number of contexts in use with several terminals visible, and whether hidden-terminal writes still work.
- [ ] Keep it only if echo latency or drag smoothness improves by a margin the maintainer accepts; otherwise remove the flag and the dependency and record why.

### PL-4, schema decoding of large lists

- [ ] Time `decodeCommandResult` in a production build for the three largest list reads (file tree at its 5,000-node cap, a pipeline list for a project with several completed pipelines, the environment list) on fixture data.
- [ ] If any is long enough to be a visible pause (state the threshold), mark those commands as hot paths so production skips the decode; development and tests keep it.
- [ ] Replace the batch size check's re-stringify with the response's own length where the transport exposes it.
- [ ] If none is, close the experiment with the timings.

### PL-5, one open-environment read and a smaller first window

- [ ] After item 2004 has merged, measure a first visit to an environment and a first open of a chat tab with item 2007's harness, normal and slow-link. If 2004's prefetch and parallel read have removed the wait, close the experiment with the figures.
- [ ] Otherwise design a single "open environment" read that returns the layout and the focused tab's state together, as an additive command with a conditional (`since`) form, and a negotiated first transcript window of about one screenful that then fills to the full window. Write the design into this file's Notes and bring it to the maintainer before building it.

## Tests

- [ ] IN-3: a lost WebGL context falls back to the DOM renderer without losing terminal content; a hidden terminal holds no context.
- [ ] IN-3: copy, selection, links and the serialize add-on's snapshot behave as with the DOM renderer.
- [ ] PL-4: a hot-path-marked list command is still decoded in development and tests, and a malformed result still fails there.
- [ ] PL-5 (if built): an old client that asks for the 100-message window still gets it; a new client against an old backend falls back to the current reads.

## Invariants to keep

- IN-3: terminal output and snapshot recovery are unchanged (invariant 5); the renderer choice is presentation only.
- PL-4: the version handshake and the backend's own validation are untouched; skipping a decode in the renderer never widens what the backend accepts.
- PL-5: transcript reads keep their `unchanged`, `delta`, `snapshot` and `cached` answers; everything outside the first window stays reachable through history paging (invariant 14); a new read must not touch liveness on the bridge unless it is the focused tab's own read.
- Contract changes are additive and capability-gated.
- Fake or loopback models only.

## Decisions

1. **IN-3, where WebGL is used.**
   - The visible, focused terminal only, with the DOM renderer elsewhere (recommended): stays far below browser context limits.
   - Every visible terminal: consistent rendering. Con: split layouts with many terminals approach the limit, and context loss becomes routine.
2. **PL-4, what to do if decoding is slow.**
   - Mark the specific large list commands as hot paths (recommended): uses the existing mechanism.
   - Decode in a worker: keeps validation in production. Con: a copy across the worker boundary for the same large payload.
3. **PL-5, whether to build it.**
   - Only if a wait remains after item 2004 (recommended): it is the largest change on this board.
   - Build it regardless: fewest round trips on a slow link. Con: a new command and a window negotiation to keep compatible for good.

## Done when

- [ ] Each of the three experiments has a before and after figure in Notes and a recorded outcome: kept, or closed with the reason.

## Validation

For anything kept: `mise run format:check`, `mise run lint`,
`mise run typecheck`, the owning tests through `mise run test:files`, and
`mise run test:browser`. PL-4 and PL-5 touch `packages/protocol`, which is
wide-reaching: also `mise run contract:check`. A new dependency (IN-3)
follows "Updating Bun and lockfiles" in `AGENTS.md`. Review preparation runs
`mise run test`.

## Needs live evidence or user approval

- IN-3 on a real display with many terminals: headless Chromium does not show
  GPU context limits or real rendering quality, so a person has to look.
- PL-5's design needs the maintainer's agreement before it is built.

## Notes

None yet.
