---
id: 1002
title: "Acknowledge actions in the same frame"
phase: 1
plan: "FB-3, FB-4, FB-8, FB-9, FB-10d, FB-10f"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "acknowledge-actions-8cf7b9640468-r1"
pr: "#2687"
updated: 2026-12-08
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **FB-3.** Add a local "stopping" flag set before the await. The Stop button and the working indicator show "Stopping…" while it is set. Clear it when the projection reports the turn stopped, or on error (with the existing toast).
- [x] **FB-4.** Hold a local pending value per control and render `pending ?? projected`. Clear it when the returned projection is applied; on failure clear it and toast. Compute the Shift+Tab cycle from the pending value when there is one.
- [x] **FB-8.** Clear the draft at once and show a "sending" chip with the text; on failure restore the text unless the user has typed since, in which case keep both.
- [x] **FB-9.** Look up the current Radix Tooltip documentation first. Mount one `TooltipProvider` at the app root, stop wrapping each `Tooltip` in its own, and set the delay to about 300 ms.
- [x] **FB-10d.** A synchronous busy flag on the banner's buttons.
- [x] **FB-10f.** Release the card when the resolve returns; run the refresh without awaiting it. The resolve itself stays awaited.

## Tests

- [x] Pressing Stop renders the stopping state before `stop()` resolves, and clears it on rejection.
- [x] A picker shows the chosen value before `updateControls` resolves and returns to the projected value on rejection.
- [x] Two Shift+Tab presses before the first answer advance two modes.
- [x] Text typed into the pipeline composer while a send is in flight is still there after the acknowledgement.
- [x] A failed pipeline send restores the text and sends nothing a second time.
- [x] Two rapid presses on a mail banner button issue one request.
- [x] An approval card's buttons are released when the resolve returns, without waiting for the refresh.
- [x] The owning tests of every changed component still pass.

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

- [x] Each of the six controls shows its acknowledgement before the backend answers, shown with before and after images (or key frames) for Stop and one picker.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. Use a
loopback or fake model for the Stop and picker checks on a `dev:test` profile;
make no paid provider call. Review preparation runs `mise run test`.

## Notes

### Re-check of the cited sites (2026-12-07, against `main` at `8c206a56f`)

Every finding held; only line numbers had drifted.

- FB-3: `stopSafely` is at `AgentNativeTab.controller.tsx:3040` (was cited at
  `:3064`); the Stop button is in `NativeComposeBar.tsx` near `:364`. The
  working indicator already read "Stopping…" for the `cancelling` phase, which
  most providers report only after the stop round trip.
- FB-4: `updateControls` is at `useNativeAgentSession.ts:3157` and
  `updateControlsSafely` at `AgentNativeTab.controller.tsx:1601`; `cycleMode`
  read `composer.selectedModeId` as cited.
- FB-8: the draft cleared after the acknowledgement, as cited; the auto-steer
  path (`queueThenSteer`) cleared it after the queue write as well.
- FB-9: `App.tsx` already mounted a `TooltipProvider` around the shell, but
  each `Tooltip` wrapped its own, so the shell's provider (and Radix's
  skip-delay between neighbours) never took effect.
- FB-10d, FB-10f: as cited (`resolveInteraction` is at
  `useNativeAgentSession.ts:3183`; `approveInteractionAndRemember` awaited its
  refresh the same way and was changed with it).

### What was built

- **FB-3.** A local stop request (`stopRequest`) set before `stop()` is
  awaited. `isStopping` (turn active and a stop requested, or the phase is
  `cancelling`) drives the working indicator and the Stop button, which reads
  "Stopping…" with a spinner but keeps its name and stays pressable, so a stop
  that did not take can be sent again and Escape still stops. The request
  clears if the latest request rejects (with the existing toast), the active
  run changes, or the turn ends. Only the backend confirms the turn has stopped.
- **FB-4.** `useOptimisticComposerControls` holds a pending value per composer
  field and the pickers render `pending ?? projected`. Changes go to the
  backend one after another in the order made; a failure drops that change's
  pending value (the picker returns to the backend's value) and toasts.
  Shift+Tab reads the pending values synchronously, so two presses advance two
  modes. Decision 1 (recommended option): a prompt sent while a change is
  pending waits for it to settle and is then submitted from the render that
  holds the backend's answer, so it runs on the confirmed value. An edited draft
  stays in the composer. Superseded replies require a fresh session state, and
  a reasoning choice is checked against the model that offered it. Plan →
  Implement orders its mode change after any pending one and sends with the
  composer that answer returns.
- **FB-8.** The pipeline box clears at once and shows a "Sending…" chip with
  the text. A failed send puts the text back, ahead of anything typed
  meanwhile when both fit. If the result would exceed the message limit, the
  failed text can be loaded separately once the composer is empty. The
  auto-steer path preserves edits while the message queues and steers.
- **FB-9.** Decision 2 (recommended option): 300 ms with one shared provider.
  `Tooltip` joins the nearest `TooltipProvider` (the one `App.tsx` mounts) and
  creates its own only when none is above it (isolated renders), because
  Radix requires one.
- **FB-10d.** The banner's Retry, Resume, Deliver now and Discard share one
  busy flag set synchronously in the press; the buttons are disabled until the
  action and its refresh finish.
- **FB-10f.** `resolveInteraction` and `approveInteractionAndRemember` return
  once the backend has answered and run the refresh without awaiting it.

Before and after frames come from the component fixture
`/acknowledge-actions` (`e2e/AcknowledgeActions.spec.ts`), whose backend holds
each answer until asked; they are written to `output/visual-previews/`.
