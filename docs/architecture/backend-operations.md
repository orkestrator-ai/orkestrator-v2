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

