---
id: 1002
title: "Acknowledge actions in the same frame"
phase: 1
plan: "FB-3, FB-4, FB-8, FB-9, FB-10d, FB-10f"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-07
---

# 1002 · Acknowledge actions in the same frame

- **Report:** [FB. Feedback on user actions](../../docs/reports/2026-12-07-ui-responsiveness.md#fb-feedback-on-user-actions)
- **Depends on:** none
- **Blocks:** [2001](2001-composer.md) (shared files)
- **Parallel with:** 1001, 1003, 1004, 1005, 2007
- **Size:** S (six small changes)
- **Area:** `apps/web`

## Goal

Stop, the model and mode pickers, the pipeline message composer, tooltips and
the mail banner respond in the frame of the click. Nothing here changes what
the backend is asked to do.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| FB-3 | `stopSafely` awaits `stop()` and sets no local state, so the button and the working indicator look unchanged until the projection returns. | `apps/web/src/components/native-agent/AgentNativeTab.controller.tsx:3064-3070`; `components/chat/NativeComposeBar.tsx:364-378` | re-checked | Medium–High |
| FB-4 | `updateControls` awaits the backend and then applies the returned projection, so the model, reasoning, mode and approval pickers show the old value for a round trip. Shift+Tab computes the next mode from the projected value, so two quick presses pick the same mode. | `apps/web/src/hooks/useNativeAgentSession.ts:3094-3105`; `AgentNativeTab.controller.tsx:1621-1632`, `:3038-3045`, `:4841-4861` | re-checked | Medium |
| FB-8 | The pipeline message composer clears its draft when the acknowledgement arrives and leaves the textarea enabled meanwhile, so text typed in between is wiped. | `apps/web/src/components/build-pipeline/PipelineMessageComposer.tsx:230-248` | traced | Medium |
| FB-9 | Tooltips wait 500 ms and every `Tooltip` wraps its own provider, which is likely to defeat the shorter delay between neighbouring triggers (inferred from Radix's behaviour). | `apps/web/src/components/ui/tooltip.tsx:8-27` | re-checked | Low–Medium |
| FB-10d | Agent-mail banner buttons have no busy state, so a double press sends twice. | `apps/web/src/components/agent-mail/AgentMailBanner.tsx:153-203` | traced | Low–Medium |
| FB-10f | Approval and question cards stay busy through the resolve and an awaited `refresh()`. | `apps/web/src/hooks/useNativeAgentSession.ts:3125-3131` | traced | Low |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **FB-3.** Add a local "stopping" flag set before the await. The Stop button and the working indicator show "Stopping…" while it is set. Clear it when the projection reports the turn stopped, or on error (with the existing toast).
- [ ] **FB-4.** Hold a local pending value per control and render `pending ?? projected`. Clear it when the returned projection is applied; on failure clear it and toast. Compute the Shift+Tab cycle from the pending value when there is one.
- [ ] **FB-8.** Clear the draft at once and show a "sending" chip with the text; on failure restore the text unless the user has typed since, in which case keep both.
- [ ] **FB-9.** Look up the current Radix Tooltip documentation first. Mount one `TooltipProvider` at the app root, stop wrapping each `Tooltip` in its own, and set the delay to about 300 ms.
- [ ] **FB-10d.** A synchronous busy flag on the banner's buttons.
- [ ] **FB-10f.** Release the card when the resolve returns; run the refresh without awaiting it. The resolve itself stays awaited.

## Tests

- [ ] Pressing Stop renders the stopping state before `stop()` resolves, and clears it on rejection.
- [ ] A picker shows the chosen value before `updateControls` resolves and returns to the projected value on rejection.
- [ ] Two Shift+Tab presses before the first answer advance two modes.
- [ ] Text typed into the pipeline composer while a send is in flight is still there after the acknowledgement.
- [ ] A failed pipeline send restores the text and sends nothing a second time.
- [ ] Two rapid presses on a mail banner button issue one request.
- [ ] An approval card's buttons are released when the resolve returns, without waiting for the refresh.
- [ ] The owning tests of every changed component still pass.

## Invariants to keep

- A turn is marked stopped only when the backend says so. The stopping state is a label on the control, not a status.
- Approvals deny by default (invariant 10). FB-10f shortens only the wait after a confirmed resolve; nothing is shown as approved before the backend confirms it.
- A failed pipeline send is never re-sent by the UI.
- A picker's pending value never reaches the composer's send path as if it were confirmed: a send issued while a control change is pending uses what the backend holds.
- Escape still stops a turn.

## Decisions

1. **FB-4, what a prompt sent during a pending picker change uses.**
   - Wait for the control change to settle before dispatching (recommended): the prompt runs on the model the user just chose, at the cost of the same wait that exists today for that rare overlap.
   - Dispatch at once on the backend's current value: fastest. Con: a prompt can run on the model the user had just changed away from.
2. **FB-9, the delay.**
   - About 300 ms with one shared provider (recommended): quicker on icon-only toolbars and enables the short delay between neighbours.
   - Keep 500 ms and only share the provider: no change to the first tooltip's timing.

## Done when

- [ ] Each of the six controls shows its acknowledgement before the backend answers, shown with before and after images (or key frames) for Stop and one picker.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. Use a
loopback or fake model for the Stop and picker checks on a `dev:test` profile;
make no paid provider call. Review preparation runs `mise run test`.

## Notes

None yet.
