---
id: 3005
title: "open_environment: agent and file seeds, and a smaller first transcript window"
phase: 3
plan: "PL-5 (remainder)"
status: not-started
depends_on: [3004]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-09
---

# 3005 · open_environment: agent and file seeds, and a smaller first transcript window

- **Report:** [PL. Data sent from the backend](../../docs/reports/2026-12-07-ui-responsiveness.md#pl-data-sent-from-the-backend) (PL-5)
- **Depends on:** [3004](3004-experiments.md), which added `open_environment` with a terminal seed
- **Blocks:** nothing
- **Parallel with:** everything else on this board (all done)
- **Size:** L
- **Area:** `apps/backend/src/core/commands/open-environment.ts`; `packages/protocol/src/contract/domains/native-sessions/commands-sessions.ts`; `apps/backend/src/core/commands/registry-native.ts` (the live window check); `apps/web/src/hooks/useNativeAgentSession.ts`; `apps/web/src/lib/open-environment-seed.ts`. Read [`bridges/AGENTS.md`](../../bridges/AGENTS.md) on which reads may touch a session.

## Goal

Item 3004 built the PL-5 read for the case the harness measured, a focused
plain terminal, and took that tab's first paint on a slow link from 3.3 s to
0.37 s. This item covers the rest of the 3004 design: seeding a focused agent
tab or file tab from the same read, and a negotiated first transcript window
of about one screen. Build each part only if a measurement shows it pays.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| PL-5 (remainder) | On a first visit, a focused agent tab adopts its session and reads transcript and state one after another; a focused file tab reads the file and its draft. The first transcript read is always the full 100-message, 512 KiB window. | `apps/backend/src/core/commands/registry-native.ts:70-79`; `apps/web/src/hooks/useNativeAgentSession.ts`; 3004's Notes (PL-5, the after waterfall) | measured for the agent tab when it is not focused (3004's Notes); not measured with an agent or file tab focused | Unknown until measured |

## Work

- [ ] Add an environment-switch fixture whose focused tab is an agent tab, and one whose focused tab is a file tab, to item 2007's harness. Record the first-visit waterfall of the focused tab on the slow link.
- [ ] Build the agent seed only if the focused agent tab's dependent chain is at least three round trips (the rule 3004 used). The chain measured in 3004 starts with `ensure_native_agent_session`, which adopts the session: a write. The seed must stay a read, so it can only carry the transcript and state for a session the backend already holds; the adopt still runs from the tab.
- [ ] Build the file seed on the same rule.
- [ ] Add the negotiated first window (`firstWindow: { messages: 20, targetBytes: 64 KiB }`) only if the agent seed is built and the full window's transfer is on its critical path. The rest of 3004's design, section 2, applies: both caps, preserved locators and markers, a full-window follow-up read, and no checkpoint scheduling from the small read.
- [ ] Measure again and record the before and after figures in Notes.

## Tests

- [ ] An old client that asks for the 100-message window still gets it, and the backend accepts `firstWindow` only from a client on the domain version that carries it.
- [ ] A new client against a backend without the seed kind falls back to the tab's own reads.
- [ ] The agent seed preserves the `unchanged`, `delta`, `snapshot` and `cached` answers, and touches the bridge's liveness only as the tab's own read does.
- [ ] A seed for a session or generation no longer on screen is dropped, and the tab reads as it does today.

## Invariants to keep

- `open_environment` stays a read: no session is created or adopted and nothing is written.
- Everything outside the first window stays reachable through history paging (invariant 14).
- Contract changes are additive; contract tooling owns version negotiation.
- Fake or loopback models only.

## Decisions

1. **Whether to build each seed.**
   - Only where a measured chain is at least three round trips (recommended): the same rule as 3004, and the agent seed is the larger change.
   - Build both regardless. Con: a second transcript read path to keep consistent with the first.
2. **Whether the agent seed may adopt the session.**
   - No; seed only a session the backend already holds and leave the adopt to the tab (recommended): the read stays a read, as 3004's design requires.
   - Adopt inside `open_environment`. Con: the command becomes a write, and a retried read could adopt twice.

## Done when

- [ ] Each seed and the first window is built with before and after figures, or closed with its figure.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`,
`mise run contract:check`, the owning tests through `mise run test:files`, and
the harness's first-visit case on the slow link before and after. The change
touches `packages/protocol`, so review preparation runs `mise run test`.

## Needs live evidence or user approval

- The gain on a real remote connection needs two machines; a throttled
  browser against one `dev:test` profile is the agent-side proof.

## Notes

Created 2026-12-09 by item 3004's pipeline. 3004's Notes hold the waterfall
this item starts from: with the terminal focused, the agent tab (not focused)
became the last thing to paint on a slow-link first visit, at a median of
3.09 s, after a chain of four or five round trips that begins with two
`ensure_native_agent_session` calls.
