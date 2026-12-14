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

## Ticket builds

The command node owns admission for a fleet. The destination owns the pipeline.
`admit_ticket_build` resolves the destination project and keys the reservation
by repository identity, source kind and ticket or issue id. Projects without
a remote stay local to their node and project. The existing checkout, feature
plan and delegated base distinguish explicit attempts. Changing the selected
machine alone does not create a new attempt.

The admission and Linear move ledgers use the operation contract's request
keys, intent fingerprints and revisioned status. Each has a typed SQLite store
so summary trimming cannot remove an unresolved item. The synchronous
transaction checks replay and conflicting owners together. Settled rows older
than seven days are dropped on the next write once a store passes 2,000 rows,
so a request key replays only within that window. Running and unknown rows,
a Linear cooldown still in force and a refused admission whose fences are not
yet released are never dropped. The stores still refuse new work at 10,000
entries or 15 MiB each, which only unresolved rows can reach.
No prompts, ticket text, provider errors or credentials are saved in these rows.

The destination saves the operation id with the first pipeline snapshot.
A coordinator launch uses its existing association id. A lost answer triggers
a read by that id, then by pipeline id once known. Node recovery checks on startup,
reconnection and every 30 seconds. A new admission and
`get_ticket_admission` also consult the owner.
A missing or unreachable pipeline keeps the reservation unknown. Paused
pipelines still hold it. A terminal result or definite refusal releases it.
A destination that answers it has no pipeline for the operation releases it
only ten minutes after dispatch (`DISPATCH_SETTLE_MS`), so a launch still in
flight is not mistaken for one that never arrived.
A leaf refuses direct board launches, and an older destination that cannot
answer the outcome probe cannot receive a new board launch.

Every launch, the coordinator's included, runs the same checks before it
reserves: the destination's outcome probe and a scan of every other copy of
the repository (`ticket-admission-copies.ts`). The scan reads each node's
projects and pipelines itself rather than trusting portal summaries, and
records what it found per node and project (`ticket-evidence`). It fails
closed when a node's project list is truncated or a pipeline record cannot be
read. An offline node is judged from its last evidence: it blocks only the
same ticket, and blocks everything only when it holds a matching project it
has never been read for. A copy built from before the ledger counts like a
ledger row. An active copy elsewhere refuses the launch and names the machine.

A failed copy elsewhere is fenced on its owner (`fence_ticket_build`, store
`ticket-fences`). The build service refuses to resume, retry or restart a
fenced pipeline, so restarting an old build cannot run beside the newer one.
Fences are released when the newer admission ends without running. A leaf
attached to more than one command node refuses `execute_ticket_build`,
because neither command node's ledger would see the other's builds.

A coordinator launch fingerprints the node and the input it was given, not
the saved defaults or the ticket's current text, so a replay after either
changed returns the same operation. A launch refused before anything was
dispatched answers `ticket-build-not-started`, and the coordinator releases
its pending association for it. `start_build_pipeline` with a complete
legacy configuration does not merge saved launch defaults.

## Linear board moves

`start_linear_move` accepts a project, request id, ordered issue ids and
destination state. An omitted anchor changes only the lane. A null anchor
appends, and an issue anchor places cards before or after that issue.
The backend validates the board and state, plans against the current list
and saves each issue's original update time before the first write.
It records the item in flight and checks the board, connection and current
issue before writing. One batch runs per backend at a time; a second drop is
queued (`stage: "queued"`) behind it rather than refused. A batch holds at
most 100 issues (`LINEAR_MOVE_BATCH_LIMIT`); the board sends a larger drop as
consecutive batches, each anchored after the previous one's last card.
After each write the backend reads the issue back and reports a card that did
not land where it was planned as unknown. HTTP 429 and GraphQL rate limits
(including `RATELIMITED` errors on an HTTP 200, and `Retry-After` as an HTTP
date) stop writes and persist a cooldown across clients and restarts. If the
ledger itself cannot be written, the batch is abandoned as unknown
(`stage: "storage-error"`) so a retry can reconcile it.

`get_linear_move` returns the latest batch for the project's current board
binding (none after a relink) or an exact request. The board reads on mount,
focus and reconnect and polls while observing. It refreshes once for a batch
that settled between two reads, and a start whose answer was lost is read
back by request id rather than sent again. When observation stops mid-batch
(the board was unlinked) the cards are released and the batch continues in
the backend. After process death the in-flight write becomes unknown and
untouched work is marked failed.
`retry_linear_move` checks the operation revision and board binding. Only a
batch that was planned before it failed can be retried; one that failed
earlier is reviewed and dropped again, so its plan is never re-made over later
edits. A retry reads unknown writes without resending them, skips completed
issues and protects newer edits and changed ordering, and a drop anchor that
has left the lane leaves the remaining cards changed rather than blocking
reconciliation. A retry cannot replace a newer batch.

## Git workflows

The toolbar uses the projects domain on the environment's node.
`get_git_workflow` returns the installation and request namespace, launch
eligibility and the active or latest operator run. A request ID selects an
exact receipt. `start_git_workflow` requires the installation, namespace and
request ID. It admits only `pr.create`, `pr.resolve`, `pr.push` and
`review.start` through their public handlers. Older nodes without these
commands answer `unknown-command`; the toolbar then says the node needs an
update instead of starting anything.

Create PR, Push Changes and Resolve Conflicts each reserve the environment
across authorities (`holdsEnvironmentReservation` in
`public-api/operation-ledger.ts`); reviews may run side by side. Admission
and the snapshot's `canStart` and `busy` apply the same rule. A run holds the
reservation until it settles, except that a run whose turn has provably
ended (an unqualified provider's `unsupported` result, or an ended turn with
no outcome record) releases it while staying `unknown`, and a record admitted
by a process that is gone releases it at once; reconciliation closes such a
record out instead of running it later. A parked dispatch keeps the
reservation. Closing a window or losing its response leaves the receipt and
native dispatch journal in charge: a lost launch reply follows the new tab's
journal or a reused tab's job receipt for every workflow. A parked opening
prompt stays in the native session. Use its existing retry or discard
controls after inspection. Confirmed dispatch arms the PR monitor; a watch
that fails is retried by the run's next observation (once per backend
process), never by resending. Resolve arms the existing completion recheck: a
plain press continues an open Resolve tab on its own agent and model
(`any-agent`), while an explicit agent, model, reasoning or speed reuses only
a tab of that agent (`same-agent`). The receipt reports the reused tab's own
selection. The snapshot reports the actual tab, dispatch and execution states,
failure code and available actions. Prompt contents stay out of the snapshot.

## Fleet updates

Settings → Machines uses two admin commands on the command node. Neither is
routable through a workspace grant or `invoke_on_node`. An older command node
that lacks them cannot start a batch from this UI.

- `get_fleet_update({})` returns the installation, current namespace and active
  or latest operator batch. Pass `requestId` for an exact lookup after losing
  a reply. The operation exposes revisions, ordered targets, the idle policy
  and fixed outcomes. While `refresh` is available, the page polls every
  1.5 seconds. `review` allows a new selection and confirmation. Individual
  machines retain their own cancellation controls.
- `start_fleet_update` binds the installation, ordered IDs, drain and idle wait
  to one request. The public operation store admits one fleet-scoped
  `host.update.apply` at a time across callers. To fit its 8 KiB record limit,
  a batch accepts up to 32 distinct installation IDs totaling 2,000 characters
  (`FLEET_UPDATE_LIMITS`). Settings checks the same limits before it sends,
  and keeps the confirmation and the selection open with the reason when a
  start is refused. A start reply that does not arrive within 20 seconds is
  never resent: the page looks the request up by its ID and reports it
  unconfirmed when the command node has no record of it.
  Non-local checks run concurrently. The command node goes last, once the
  other submissions have been attempted or skipped.
- The runner starts after node links and resumes the active batch even
  without a client. Each check has 90 seconds, with a 15-second limit per
  call. A call that hits that limit, including a check whose reply never
  comes, is followed by snapshot reads until the 90 seconds pass; the check
  is never sent again. It joins pending checks and requires a fresh result. Each submission
  has a durable marker and its own host-scoped request key derived from
  the operation and target position. A lost reply or restart leads only to
  `run.get` for that key on the same installation. The host reconciles its
  receipt against its own retained maintenance job. Only a typed refusal
  (`busy`; `unsupported`, `capability-unavailable` or `backend-incompatible`,
  which settle as unsupported; or an input or conflict code) or a receipt that
  names the job settles a submission. A failure that names no job, such as a
  receipt the host could not write after creating its job, stays observed
  and becomes unconfirmed at the deadline. An interrupted receipt is
  unconfirmed at once.
- An accepted job still needs a terminal receipt. The coordinator allows
  90 seconds to confirm submission and the idle wait plus an hour to observe
  completion. It makes a final lookup even after an outage exceeding those
  limits. Missing evidence leaves the target unconfirmed. A mixed batch is
  partial. Closing Settings stops observation in that window only.
- Each settled target carries `settledAt` and, once a receipt names it, the
  `jobId` it created. A row shows that job's own state when the host reports
  it, and shows the batch result until the host reports something newer: a
  job requested after `settledAt`, a later update check, or, for a machine
  the batch found offline, any successful read. Those comparisons use each
  machine's clock against the command node's, so they assume clocks that
  roughly agree.

## GitHub credentials in containers

Container access follows the latest saved choice on each machine. The config
writer commits a private operation ID and increasing sequence in the same
atomic rename as a changed token or container source. Completing an in-app
GitHub sign-in also advances it when containers share the host login. Changing
only the account the backend uses leaves the container choice alone.

This is a single replaceable desired state. The config entry is the durable
admission even if the owner stops before it can enumerate containers. Every
writer of `config.json`, including the repository-settings patch, goes through
the config writer, which carries the entry forward. A start on a config that
has no entry yet mints one first, so every write is fenced. The registry
writer wakes on a local save and sweeps every 15 seconds for another process's
saves and for assignment changes (a running container attached or removed
without a start). It reconstructs missing work on startup. The SQLite
`github-delivery` record retains the latest operation's revision and outcomes
by environment and assigned container. No token or digest is copied into it.
A newer config entry immediately supersedes the old projection.

An unassigned container that was given a credential at its start stays in the
record, across operations, until Docker reports it gone or an environment
adopts it, so a later clear reaches it too. It is counted in the totals and
listed with an empty environment ID; its Docker ID is never shown.

- `get_github_delivery` reads the installation and shared operation status,
  totals and up to 25 environment IDs and outcomes at an offset. The Settings
  view polls while open. Closing it only stops those reads.
- A failed or stopped target gets two automatic retries, after 2 and 10
  seconds. A start also triggers reconciliation. A start the event stream did
  not deliver (the backend was down) is found by the sweep: the first sweep
  after startup checks every outstanding target, later sweeps those last seen
  stopped, and a running one is rearmed once. A manual
  `retry_github_delivery` compares the installation, operation ID and observed
  revision under the delivery lease. Only outstanding targets are rearmed.
  After a lost reply, read the snapshot again.
- Startup, the legacy propagation command and the worker share the lease and
  permission cache rotation. The lease covers one container at a time (a host
  token lookup and one docker exec), with limits sized for that, and each hold
  re-reads the intent and the target. A Docker command may survive a
  disconnect, so the script checks a (sequence, generation) fence under a
  container lock and refuses anything older. Each distinct write of one
  sequence takes a new generation, so a delayed clear cannot undo a later
  retry; only the recovery of an interrupted write of the same effect reuses
  one and checks its receipt. The receipt is written only after every
  token-bearing Git rewrite and origin is verified gone (except the one just
  written); a cleanup Git refuses, such as a held config lock, fails the write.
- An unavailable host login clears old access and leaves a retryable failure.
  It does not fail an environment start; only a failed write does, with a
  cause that carries no command output. A save that lands during a start is
  re-planned under the newer intent up to three times, then left to the
  worker without failing the start. Each failed target is logged as
  `github-delivery.target-failed` without the error's message.
- A Settings client talking to a backend from before delivery existed asks
  `get_github_delivery` after a token or source change. Only an
  unknown-command answer sends the older `propagate_github_token_to_containers`
  request, once; an uncertain answer is reported and never replayed.
