# Backend ownership

The backend that owns a resource accepts an intent and remains responsible until
the work settles or explicitly needs attention. A window, CLI process or
coordinator can disappear between any two steps. On a remote node the same
rule applies to the backend on that node. A forwarding client cannot infer that
a lost connection stopped the remote operation.

## Where a change belongs

| Responsibility | Owning backend | Client |
| --- | --- | --- |
| Validation and policy | Parse the request, resolve defaults, check current state and enforce business rules in the shared handler or service. Recheck preconditions at the write. | Give immediate input feedback and display the reasons and controls the owner supplies. |
| Authorization | Check the caller, node, target and action on every read, write, retry, answer and stop. Scope replay and redact snapshots for that authority. | Send the selected target. A visible button or a known operation ID grants no access. |
| Persistence and concurrency | Own shared drafts, revision checks, operation identity, reservations and durable results. Serialize conflicting writes at the resource. | Keep private unsent input, selection, local navigation and window layout. A disabled button only prevents accidental repeat clicks here. |
| Execution and cancellation | Own dependent writes, timers, retries, deadlines, cleanup and stop acknowledgement. Target the specific operation and distinguish stopping from stopped. | Submit once, request an explicit stop and dispose local readers on unmount. |
| Progress and recovery | Publish a versioned snapshot with stage, completed steps, pending prompts and revisions, failures and allowed next actions. Reconcile after restart from durable evidence. | Cache for display, animate, debounce reads and show optimistic feedback. Replace predictions on conflict, failure or refresh. |

A useful test for private state is whether discarding it could lose an accepted
change, duplicate a side effect or change what another authorized caller can do.
If so, move that responsibility to the owner. A keystroke can stay local until
the product promises that the draft is shared or resumable. A layout preference
can likewise become a shared resource without moving rendering to the backend.

## Choose the smallest existing mechanism

- For one shared write, use the repository's revision check. The compose draft
  commands in `commands/registry-prompts.ts` use [draft storage](storage.md).
  Two editors starting at the same revision cannot both replace the value.
  On conflict, keep the local edit available and fetch the winner.
- For an operation with effects, follow [public operations](public-cli.md)
  and `public-api/operation-ledger.ts`. Reserve the scoped request key and
  canonical intent before acting. An identical retry observes the same work.
  Reject changed intent and refuse ambiguous or expired history. Count effects
  separately from receipts. An idle agent alone cannot prove a turn succeeded.
- For background observation, follow `git/pr-monitor.ts` and the public
  reconciler in `public-api/reconciler.ts`. A recorded merge and its cleanup
  are separate facts. Preserve a successful merge if cleanup fails and offer
  recovery for the unfinished step. Never resubmit the merge to learn its state.
  Give recurring work an explicit shutdown path owned by the service.
- For observation across clients, follow `storage/changes.ts` and the renderer's
  `apps/web/src/lib/resource-sync.ts`. Subscribe before replay, use revisions
  to detect gaps and reconcile from the manifest or a new snapshot on resync.
  An inactive view can miss every event. Rebuild prompts and available actions
  on return and reject a stale answer even if its button is still visible.

Backend paths above are relative to `apps/backend/src/core/`. Use the owning
domain's existing contract. A draft needs no job runner. A multi-step workflow
needs enough durable evidence to resume safely, report interruption or retain
an unknown outcome when the effect cannot be established.

## Review checklist

- [ ] Does accepted work progress and finish with every client disconnected while its backend runs? Does only an explicit stop or an owner policy cancel it?
- [ ] Can another authorized client or a reloaded view recover progress, prompts, failures and usable controls without prior events? Are unauthorized callers refused?
- [ ] Can competing writes, stale answers and retries after a lost acknowledgement avoid overwrites and duplicate effects?
- [ ] After a restart, can the owner account for completed steps, partial failures and unknown outcomes without guessing or repeating work?
- [ ] Can a new client submit and observe the same intent without copying validation, policy or a retry sequence?

Use the [multi-client scenarios](../development/testing-guide.md#backend-ownership-scenarios)
to supply evidence for these questions.
