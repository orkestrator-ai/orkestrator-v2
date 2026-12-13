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
