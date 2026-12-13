# Backend-owned operations

A window can disappear after sending a mutation and before receiving any
reply. The owning backend admits and runs the work. A second authorized
client can observe it without the first client's memory or event stream.

## Contract for a domain

1. Route preview, start and reads through the same node scope. Resolve the
   installation, generation and authority in the backend. A workspace adapter
   must name the single action it authorizes. It must never accept a generic
   operator envelope. Use a versioned command with required fields for any
   safety precondition. If that command is unavailable, fail closed.
2. Validate intent in the action parser. Bind a request ID to authority,
   action and target scope and fingerprint the canonical intent, including
   what the user reviewed. The dispatcher checks for replay before preparing
   the target. Under the public operation store lease, check again for replay,
   reject conflicting reservations across authorities, then publish the row.
   An identical key and intent reconnect, even after the target disappears.
   Changed intent conflicts. See [request keys and retention](public-cli.md#request-keys-and-receipts).
3. Keep execution in the domain. A prepared mutation can set `background`
   to return after the running record is durable. Use the operation handle to
   persist stages before external work and outcomes after it. Record the
   identity of the item in flight when completion could be uncertain.
   No component, transport or observer owns cancellation.
4. Project the authorized row with `operationStatus` and the protocol's
   `OperationStatusSchema`. The tuple of installation and operation ID
   identifies the work. The stage describes the step, and state gives the
   current outcome. Each persisted update increments revision for that
   operation under the same lease. Older records read as revision zero.
   Return domain-specific available actions and a bounded projection of
   counts, IDs and fixed outcomes. Exclude names, paths, free-text errors,
   prompts, credentials and provider identifiers.
5. Read a fresh snapshot on mount, reconnect, missed updates and after an
   uncertain response. Scope lookup by authority and either request key or
   latest operation on the target. Reconcile before projecting. Serialize
   reads or discard stale responses by identity and revision. A missing or
   expired receipt does not establish that an effect never ran. Never
   automatically replace an uncertain key with a fresh one.
6. Register recovery with the reconciler. Settle only from evidence specific
   to the operation. When cancellation is supported, keep observing until a
   stop is confirmed. Otherwise expose no cancel action. A client that stops
   observing only releases its own subscriptions and timers.

## Project removal

Both deletion dialogs use the projects domain on the project's node.

- `get_project_removal({projectId})` discovers active or latest retained
  operator work, even after a reload. With `requestId` it looks up that
  exact request. The snapshot reports installation, operation and a review
  when the project still exists and is available. The review counts hidden
  project homes too. Its token binds the installation, project revision and sorted
  membership including home flags.
- `start_project_removal({projectId, requestId, namespace, token})` returns
  the operation ID. A stale set is refused before deletion. The reviewed
  objects are captured once. The CLI's explicit cascade captures its set
  during preparation. Control MCP cannot cascade. Legacy `remove_project`
  waits for the same service and only accepts an empty project.
- While `refresh` is available the dialog reads once a second. Close stops
  polling. There is no cancellation for removal. Each environment uses the
  normal deletion queue and cleanup ledger. The records stage removes session
  mappings and buffers without issuing any vendor history deletion.
  Progress includes aggregate totals, at most 50 completed details within
  3,500 bytes, an omitted count and the in-flight ID when applicable.
- The reviewed registration is held. Workspace `update_project` refuses
  an edit while a removal is active, and storage refuses every edit once the
  removal fence is written. Execution compares the project's revision with
  the reviewed one before each environment, again under the project lock
  after fencing, and in the registration delete itself. An edit that landed
  anyway (between preparation and admission, or from a writer that does not
  consult the ledger) stops the removal with `revision-conflict` before its
  next side effect; what was already deleted is reported.
- Every cleanup step runs before the registration row is deleted, and each
  is idempotent. A cleanup failure keeps the project, lifts the fence and
  fails the operation; a new reviewed request finishes it. So a missing
  registration means cleanup completed, which is what the restart
  reconciler relies on.
- The ledger and snapshots carry fixed text only. The cause of an
  environment, fence or cleanup failure is logged on the owner under the
  `public-api` area (`project-remove.*` events, with operation and
  environment IDs).
- A failure retains the project. A create that wins the environment lock
  leaves the project registered. A later create encounters the removal fence.
  Only an empty, fenced project reaches registration cleanup. A stale
  reconciler cannot release a newer operation's fence.
- After a restart, reconciliation checks the recorded process identity
  before treating another generation as dead. A never-started admission is
  interrupted. A missing registration after execution confirms removal.
  Otherwise the project is kept and any unconfirmed item is reported as
  unknown. The `review` action means inspect the remaining set and explicitly
  confirm a new request. Replaying the old key only returns its outcome.
  Environment cleanup already journaled has its own recovery lifecycle.
  A previous-generation `environment.delete` whose recovery stopped with a
  recorded error, and which is not in flight in this process, is settled
  `interrupted`, so it does not hold project removals busy indefinitely.
- A node whose projects domain predates these commands (version 1) cannot
  serve them. The dialog fails closed there: it explains that the node must
  be updated and offers no deletion. It never falls back to deleting
  environments from the window.

## Project notes and settings saves

Project notes use a single SQLite compare and write. The editor sends the
revision it edited to `commit_project_notes`. Missing notes start at zero and
legacy notes at one. A stale write returns the current note and revision.
Identical content acknowledges a lost reply without advancing the revision.
The legacy command can create notes or acknowledge identical text. Replacing
existing text requires the checked command. Only the editor reads recovery
drafts. Agent prompts continue to read the saved note.

The two settings dialogs use `save_workspace_settings` and discover progress
with `get_settings_save` on the owning node. Reads select the latest operation
for the operator and target or one request ID after a lost reply. A replay
uses the original namespace, request ID and intent. Closing a dialog stops
polling and leaves the backend responsible for the admitted work.

- Each edited field carries its previous value. Lists and agent settings are
  each compared as a unit. Under the project and configuration locks the
  backend checks both groups before writing either. Repository configuration
  lives in a file and project metadata in SQLite. A failure between writes
  can leave only the repository settings saved. Review the recorded stage
  and reopen to compare saved values before submitting another edit.
- The environment lifecycle queue serializes a save with runtime changes.
  One environment update records the name, branch result, domain list, ports
  and agent settings. Ports wait for start or rebuild. The network service
  checks effective policy and applies the latest saved configuration.
  A failed live update can be retried separately. A branch retry requires
  the original checkout binding and a confirmed source ref. Both retries
  require the latest operation and matching runtime. If a backend dies
  during a rename, inspect the checkout before making another change.
- A request refused before admission (an invalid value, a busy or local
  environment, a concurrent save, a stale retry) throws the typed
  `settings-save-rejected` error and records nothing, so the dialog frees
  the form for a corrected save under a new request ID. Only an uncertain
  reply keeps the original request ID for a replay.
- The save rechecks the admitted runtime inside the lifecycle queue, so a
  rebuild queued ahead of it (including ahead of a network retry) refuses
  the save as `runtime-changed` before any effect. The Git rename runs
  there too, outside the shared environments lease; the record write then
  rechecks the edited fields, runtime and rename identity, and marks the
  branch for review if it cannot record a rename that already happened.
- Outstanding outcomes (a failed network update, an unconfirmed or
  interrupted rename) are carried from the predecessor read under the
  admission lease, so a save that finished in between is never skipped.
- Progress is tracked in memory as well as in the ledger. A ledger write
  that fails after an effect reports a partial outcome at the stage reached,
  never a rejection. A save whose first progress write fails is settled as
  failed; if that fails too, the owning process settles the abandoned row on
  its next read. Failed saves carry a fixed, content-free error code and
  message; the cause of an unexpected one is logged.
- A dialog advances its saved baseline only from a settled receipt of its
  own submission, including one recovered after a lost reply, and only for
  the fields the receipt proves were written. Environment names are compared
  in their stored (slug) form.
