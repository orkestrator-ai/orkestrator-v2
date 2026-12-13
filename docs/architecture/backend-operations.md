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

## Reviewed prompts, session forks and one-shot terminal launches

The workspace commands in the native-sessions domain use the same ledger.
They require the installation and namespace returned by `get_tab_action`.
The node scope chooses the machine. The handler fixes the authority and action.
A node without these commands cannot accept the action. A client that loses
the response looks up its original key. `list_tab_actions` returns the latest
operation per tab and kind in an environment, up to 50, prioritizing running
work and unfinished adoptions. Reconnect, focus and remount read this snapshot.
The renderer owns focus, draft edits and terminal dimensions.

- `start_reviewed_prompt` checks the native session mapping and the last
  assistant message before and after applying Build mode. A structured plan
  must match the provider's current plan reference and Markdown. The dispatch
  lease checks the conversation, previous dispatch and required mode again,
  and a dispatch parked for retry keeps those guards. The review hash covers
  each part's text, so an edited message invalidates the review. Implement
  accepts a session already in Build, so a retry after a refused dispatch
  works; a failure before anything was sent switches the session back to
  Plan. A pending or failed plan card refuses Implement, and the generic
  approval prompt is accepted only without a plan or with a finished one.
  Address All uses the review tab's existing flag and a fixed follow-up.
  Claude tmux serializes transcript and mode checks with input; the review
  tail ignores slash commands, tool results and system lines, and a session
  being stopped or replaced refuses the send. An agent PTY cannot prove the
  agent is ready or in which mode, so a terminal's Address All only fills the
  editable compose draft for the user to send.
- `start_session_fork` saves the returned child and controls privately, then
  adopts that child and publishes a new tab without the source opening prompt.
  Only the call that performed the fork receives the source prompt's draft
  text; a replay or receipt read never carries it. Collection keeps a
  namespace while a recorded fork still waits for adoption.
  `finish_session_fork` can complete a recorded adoption after a restart.
  If the provider may have forked but the backend never recorded the child,
  inspect provider history. Recovery never calls the provider's fork again.
- `start_tab_launch` waits for setup, then uses the terminal job and bootstrap
  services. Setup handoffs reserve one launch per startup generation; a
  startup launch stopped before its effect is reclaimed under the same
  request after a restart, and one that may have written is left for the
  user to inspect. A launch refuses a PTY that is already bootstrapped or a
  tmux session already running instead of reporting it as its own delivery.
  Each launch is a new request, so a closed tab's id can be launched again.
  A successful receipt confirms submission to the PTY or tmux. It says nothing
  about the command's exit status or completion of a model turn. Reconnecting
  a dead shell carries no command. Interactive sign-in and approvals still
  require the person at the terminal.

A restart checks the recorded owner and the native dispatch journal. Without
proof of submission, a receipt that reached an external effect asks the user
to inspect the tab. A request id the dispatch journal has retired is treated
the same way: it may have run. A request stopped before submission can be reviewed
again. An operation never stores the command, plan or provider session ID in
the receipt.
