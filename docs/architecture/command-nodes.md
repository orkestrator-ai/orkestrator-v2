# Command nodes and leaf nodes

Status: **Agreed 2026-10-21 and built on this branch (milestones 1–4).** This
is the objective for multi-machine Orkestrator. It supersedes the
"independent backends, client-side federation" direction in
the earlier `docs/temp/remote.md` draft and the client-side design
described in [federation.md](federation.md). Where those documents conflict
with this one, this one wins. Open decisions are listed at the end. The build plan, contracts and the
requirement matrix with evidence are in
[command-nodes-plan.md](../development/command-nodes-plan.md); the short tour
is [command-nodes-handoff.md](../development/command-nodes-handoff.md).

## Summary

Every Orkestrator backend is a **node**. A node is either a **leaf** or a
**command node**:

- A **leaf node** runs its own projects, environments and agents. It keeps no
  registry of other machines.
- A **command node** is a node that also keeps, **in its backend**, a
  registry of the nodes it controls. It is the central control,
  coordination and registry point for them, and it serves the single
  interface (the "portal") that clients use.

A command node can itself be attached to another command node and then acts
as a leaf for it. There can be several command nodes, and a leaf can be attached to more than
one. A client connects to **one** target at a time: normally a command node,
or a leaf directly if the user chooses.

```text
              Electron / web / iOS  (thin clients; one command node at a time)
                         │  control plane (UI, commands, state, mail, files)
                         ▼
                 ┌───────────────┐
                 │ Command node A│  registry of nodes, coordinators, portal UI
                 └──┬─────┬──────┘
          dials out │     │ dials out
                    ▼     ▼
            ┌────────┐  ┌───────────────┐
            │ Leaf L1│  │ Command node B│  (acting as a leaf for A)
            └────────┘  └───────────────┘
                 ▲
                 │  data plane where reachable (terminal, preview streams)
       client ───┘  directly, authorised by a short-lived grant from A
```

## Principles

1. **Thin clients.** Electron, the hosted web client and iOS render what the
   command node serves and send explicit user intents. Aggregation, routing,
   identity, connection management and coordination live in the command
   node's backend, not in the frontend. The UI is served by the command node,
   so web and iOS pick up updates from it.
2. **Each node stays authoritative for its own work.** A leaf owns its
   environments, agent processes, approvals, files, Git operations and
   durable records. The command node controls and observes them; it does not
   take them over, copy their databases or migrate their work.
3. **The command node is the registry and the coordinator; the leaf talks
   to the user directly.** The command node knows every node, keeps the
   aggregated view, routes commands and coordinator messages, and runs file
   transfer. Interaction with a leaf environment — agent chat, terminals
   and web previews — goes **directly between the client and the leaf**
   whenever the client can reach it, authorised by a short-lived, narrowly
   scoped grant the command node obtains from the leaf. The command node can
   see that chat (it reads the leaf's transcripts) but does not sit in the
   middle of it. Relaying through the command node is the fallback when the
   client cannot reach the leaf, and the client shows which path is in use.
4. **The command node dials out.** It connects to each leaf over
   HTTPS/Tailscale or a managed SSH route, using the leaf's gateway
   credentials stored on the command node. A leaf records which command
   nodes are attached to it, but never needs to reach them.
5. **No silent cross-node side effects.** Creating projects on a leaf, moving
   secrets, and destructive actions on another node are explicit and
   approved. Ambiguous outcomes are reported, never blindly retried.

## Roles

There are exactly two levels: a command node and the nodes it commands.
There is no deeper hierarchy.

| | Leaf node | Command node |
| --- | --- | --- |
| Runs projects, environments, agents | Yes | Yes |
| Registry of subordinate nodes | No | Yes, stored in its backend |
| Serves the portal (multi-node UI) | No (its own single-node UI only) | Yes |
| Runs cross-node coordinators | No | Yes |
| Can be attached to a command node | Yes | Yes, and it then becomes a leaf |

- **What makes a command node is having subordinates.** Any node becomes a
  command node as soon as another node is registered under it. A setting
  exposes the ability to register nodes; an Electron app on its own local
  backend always has it, so the desktop is a command node whenever it
  commands anything (and is the natural command node by default).
- **A node is either commanding or subordinate, never both.** When a node
  that has its own subordinates is attached to another command node, it
  switches to **leaf mode**: it stops controlling its own subordinates and
  its coordinators stop acting as cross-node coordinators, because
  coordination belongs with the top-level command node (see
  [Leaf mode](#leaf-mode)). Its own projects,
  environments and agents keep running and are controlled by the command
  node above it. Its suspended registry is not exposed to the controller;
  the controller sees only that node's own projects and environments.
- **A leaf can have several command nodes.** It may be attached to more
  than one command node at once and still be used directly (its own UI) by
  connecting to it as the target. It keeps a record of the command nodes
  attached to it and which one contacted it most recently, and uses that to
  decide where updates that need a destination go (see
  [Updates from leaves](#updates-from-leaves)).
- A standalone backend (for example a VPS) is a leaf until it has
  subordinates of its own.

## Clients

- A client connects to exactly one target node at a time. Normally that is
  a command node, and the client sees one interface covering it and all of
  its subordinate nodes.
- A client can choose a leaf as its target instead and work with that leaf
  directly through the leaf's own single-node interface.
- Switching targets is a connection switch (the existing server switcher),
  not a merge. Clients keep only a short list of targets they can connect
  to; they never keep a registry of a command node's leaves.
- Web and iOS connect to a command node (or directly to a leaf) exactly as
  they connect to a backend today, and receive the UI from it.
- **The command node changes only when the user changes it**: with the
  title bar's command-node switcher, in Settings → Machines, or by opening a
  machine in a new window. The switch hands command over (see [Handing command over](#handing-command-over)),
  so the machine chosen really becomes the command node. Opening an
  environment on another machine, or creating one there, shows that
  machine's workspace in the window's central region and never changes the
  window's command node. Saving a machine on a device
  (`connect` with `select: false`) does not switch to it on any client.

## Settings

Settings belong to the command node the client is connected to, and apply
to everything it runs, on every machine it controls.

- **In the client.** A leaf's view keeps the leaf's per-project repository
  settings and machine-specific globals. Only inherited preferences are
  overlaid from the command node (`layerConfig` in
  `lib/portal/command-node-config.ts`). Every read and save names its two
  nodes (`ConfigTargets`: the command node, and the machine or `null`), so
  layering never asks which renderer it runs in. A node scope's settings
  parent (`settingsParent`) supplies them: a leaf scope inherits from its
  window's command scope. Each scope's `configStore` holds that
  node's effective config (`effectiveConfig(scope)`), and a leaf's store
  re-lays the command scope's preferences whenever they change. Whole-global
  saves and patches send preference changes to the command node and
  machine-specific changes to the machine, preserving the other node's
  values (`runConfigCommand`, `runScopedConfigCommand`). Each settings
  section names the owner of its preferences and machine-specific controls.
- **Editing each machine.** With machines attached, the Settings header
  lists them (`SettingsMachineStrip`): the command node first, then each
  machine it controls, defaulting to the machine on screen. The choice is
  the sections' `useAccountMachine()` context; every call they make names it
  (`machineInvoke`: another machine's own scope while the window holds it
  warm or live and the command is a workspace one, otherwise `invoke_on_node`;
  relayed node events for live updates), and the general form reads and saves that machine's
  config through the same split as a leaf window (`invokeGlobalConfigCommand`
  with a `machine`), held apart from the window's own config store
  (`settings-config.tsx`). Sections only the command node has — Machines,
  Review, Messaging, the web client and Control MCP (its credentials are
  excluded from `invoke_on_node`) — keep the command node chosen.
- **Handed down to leaves.** The command node sends the inherited subset
  of its settings (`@orkestrator/protocol/controller-settings`: agent
  defaults and models, review instruction and test coverage mode, terminal,
  messaging, Auto-steer and similar preferences) to each leaf when the link connects and whenever its config
  changes (`sync_controller_settings`, never routable through a workspace
  grant or `invoke_on_node`). The leaf lays them over its own config
  (`ConfigRepository.loadConfig`), so a launch on the leaf that falls back to
  defaults — a coordinator's `launch_environment` with a `nodeId` and no
  model, a build or review step — uses the command node's.
- **The leaf's own settings are kept underneath** (`loadOwnConfig`) and come
  back when the command node detaches. A whole-config save on the leaf that
  echoes an inherited value keeps the leaf's own; a changed value is stored
  as the leaf's own but stays overridden while the command node is attached.
  `get_node_status` reports which command node's settings are in use
  (`inheritedSettingsFrom`).
- With several command nodes attached, the leaf follows the one whose
  settings changed most recently; equal timestamps prefer the later receipt.
  Each snapshot is complete: omitted inherited keys use product defaults,
  while the leaf's persisted own values remain underneath.
- The automatic-account ticks (`agentAccountAutoSwitch`) travel like the other
  preferences, matching accounts by email, and each machine applies them to the
  accounts it has. Its logins, its active account, a pin left by a manual switch
  and the tick of an account with no email stay on the machine. An older leaf drops
  the key and keeps working; see
  [agent-accounts.md](agent-accounts.md#automatic-switching).
- Machine-specific settings never travel: credentials and API keys, paths
  (including the default projects folder a copied project is cloned into),
  installed tools, container budgets, network policy, previews, MCP servers
  and logs.
- One exception, made only when the user asks: Use it here in a command
  node's Linear tab copies a connected leaf's Linear key to the command node
  once, over the node link (`copy_linear_connection_from_node`). Otherwise the
  window sends the key to each machine itself, and only board links and
  disconnects (by key fingerprint) sync; see
  [tickets.md](tickets.md#linear).
- **Enabled agent platforms are each machine's own, and a leaf takes over newly
  enabled ones.** The command node sends its list beside the preferences
  (`enabledAgentPlatforms` in `sync_controller_settings`). The leaf enables what
  was added since the last list it received, in its own config
  (`ConfigRepository.enableAgentPlatforms`), and then downloads the tool itself
  ([host-updates.md](host-updates.md#when-tools-are-downloaded)).
  - A machine that was just added, or attached again after a detach, takes over
    the whole list. One that was offline gets the difference when it connects.
  - The leaf remembers the list (`controller-settings.json`), so a platform the
    user disables on that machine stays disabled there until it is disabled and
    enabled again on the command node.
  - Disabling a platform on the command node disables nothing on its leaves, and
    a platform that was taken over stays enabled after a detach.
  - For a leaf attached before lists were sent, the first list is only
    remembered: updating Orkestrator enables nothing by itself.
  - With several command nodes attached, a platform newly enabled on any of them
    is enabled. It does not change which one the leaf follows.
  - If the leaf cannot save it, the preferences still apply and the next send
    (a settings change or a new connection) tries again. An older node on either
    side ignores the list.

## Node registry (on the command node)

- Stored in the command node's backend: node identity (installation ID),
  display profile (name, colour), routes (HTTPS/Tailscale and SSH), the
  leaf's gateway credential (in the backend's sensitive store, never sent to
  clients; OS-keychain encryption is a later hardening),
  route preference and enable/disable state.
- Every route is verified with the authenticated hello before use; identity
  mismatches and host-key or certificate failures are blocked, not bypassed
  by trying another route.
- While connected, the link repeats the hello every 30 s
  (`NODE_HEARTBEAT_MS`). It names this command node
  (`x-orkestrator-controller`), so the leaf records the contact and answers
  `controllerAttached`: one request notices both a leaf that stopped
  answering and a user who detached this command node there. A leaf from
  before that answer omits it, and the link asks `list_controllers` as well
  (network-bytes 2015).
- SSH routes are run by the command node's backend using the host's OpenSSH
  (owned loopback forwards, host-key trust, no remote install). Interactive
  SSH prompts are relayed to the user through the portal; unattended
  reconnects use key/agent authentication only.
- The registry is managed from the portal's Machines settings. Removing a
  node from a registry only forgets it on that command node; it never stops
  or deletes anything on the node.

## Attachment

- A command node attaches a node by connecting to it with that node's
  gateway credential and registering itself on the node (its identity,
  display name and the time). The attached node records the attachment.
- While at least one command node is attached, the node is subordinate. If
  it has subordinates of its own, its command activity is suspended (not
  deleted) and resumes when it is no longer attached anywhere.
- Detaching happens when the command node removes the node from its
  registry, or when the user detaches it on the node itself. Neither stops
  the node's work.
- Attaching is refused if it would create more than two levels: a node that
  is currently subordinate cannot register subordinates, and a node cannot
  attach the command node that controls it.

## Handing command over

Choosing another machine as the command node makes it the command node, in
one step:

1. The command node in charge (the window's own, or, from a leaf's window,
   the command node controlling it) previews the handover
   (`preview_command_handover`): the machines it controls that the target
   does not, and whether it can follow as the target's leaf (it needs an
   HTTPS address and its gateway token, or a usable record already saved on
   the target).
2. If the target lacks machines, the client asks which to bring (all are
   chosen by default). On the desktop the list also offers machines saved
   only on this device; Electron main adds their tokens.
3. `hand_over_command` sends the chosen registry entries, with their
   credentials, and itself, to the target over its own link
   (`accept_command_handover`). The target registers them, then detaches
   every command node that controlled it, as if by the user there, so none
   re-attaches by itself. The old command node forgets the target and the
   machines it moved (each is told to detach), and becomes the target's
   leaf once the target attaches.
4. The window switches to the target and reloads in its multi-machine view.

The target can refuse the command node in charge, so the handover cannot use
its link. One cause is a loop: the target lists that command node among its
own machines, for example after it was added from the target's window. The
other is that the target's user detached it there. A refused link does not
retry, and the source cannot fix either record. On the desktop, Electron
main usually has its own connection to the target. It reads both records
there for the preview and passes the target's machines to
`preview_command_handover` (`targetNodeIds`), because the source's link cannot
read them. The dialog then always asks for confirmation and says what it will
clear. A connected target keeps its existing source record, including routes
and credentials saved only there. Otherwise, on confirm, Electron main removes
the source record that blocks attachment (`forget_node`) and allows a detached
source again (`allow_controller`), as needed. It resolves required credentials
before these writes. These repairs persist if a later step fails; the dialog
explains this before confirmation and the error reports it afterward. The
source then reconnects (`reconnect_node`) and hands over. The source becomes
the target's machine again through the handover itself if it has usable access.

Execution rechecks the previewed source and target identities, inspection
completeness, and exact repair set before writing. A changed plan returns to
confirmation. If either target read failed, the preview marks inspection as
incomplete, disables automatic execution, and cannot authorize repairs discovered
later. Without its own connection to the target, or from a browser, the
handover fails with the refusal's own message. A standalone source skips
handover only when its registry is empty; refused or pending machines still
need the full preview and confirmation flow.

Credentials travel only backend to backend (or from Electron main to a
backend), over the routes the command node already uses, and are stored in
the target's sensitive store. The commands are excluded from routing, grants
and the relay, so only a client holding the command node's gateway token
(the user) can start one. A target the command node does not control yet is
registered first with the token saved on the device. Handing command back
works the same way: the old command node clears its own record of having
detached the target before it hands over.

Before changing topology, the source checks the target's registry capacity;
the target repeats the check atomically with adoption. A shortage rejects the
whole handover. Machines already registered on both sides are cleaned up on
the source even when the client selects no additional machines. Their tokens
can fill a missing credential on the target.

The source persists a pending handover with a unique ID before removing the
target. It retains the authenticated transport until acceptance finishes,
including an SSH tunnel opened with an interactive password or passphrase.
The target persists adoption and an acceptance receipt together, then detaches
its controllers. Retrying the same ID resumes unfinished detach work or returns
the original counts. The target keeps the most recent 64 receipts. Lost
responses do not restore the old topology: the source retries immediately and
keeps unresolved work for its background retry loop and restart recovery.
Capacity and controller-authorization refusals restore the source's saved target
record and clear the uncommitted journal. Edits to existing machines and overlapping
handovers are refused while recovery is pending. Adding another machine remains
possible, but neither registration nor desktop migration can re-add the pending
target, whose registry slot remains reserved for rollback. Detach tombstones
continue retrying even when the source becomes a leaf.

SSH private-key file paths are local to the source and are omitted from
handover entries. The target may need its own SSH configuration. Independently
saved standalone machines with no fleet switch directly through the desktop
connection API. Native bridges without handover capabilities also keep their
native connection-switch flow.

## Updates from leaves

Every attached command node keeps its own subscription to the leaf's event
stream, so status, activity and environment changes reach all of them. Within
a command node the read model and the event relay share that one stream
(`nodes/node-event-hub.ts`, network-bytes 2015), so a watched leaf's changes
cross once.
Updates that have a single destination are routed intelligently:

- A reply goes back to whoever sent the message it answers: a command
  node's coordinator through the outbox, a coordinator on the leaf itself
  locally.
- Mail to "the coordinator" and task completion reports go to the
  coordinator that last contacted that environment (launched it, delegated
  to it, started a workflow in it, prompted it or mailed it), whether that is
  one of the leaf's own coordinators or a command node's. An environment the
  leaf's own coordinator launched reports locally until a command node's
  coordinator contacts it, and back again once the local coordinator does
  (`LeafNodeMail.route`, `localCoordinatorContact`). A worker's report
  therefore always reaches the coordinator waiting on it: the 2026-10-26
  incident was three release workers' reports never reaching their local
  coordinator.
- With no coordinator contact at all, mail goes to the command node that
  contacted the leaf most recently, for its main coordinator of the
  repository, even when the project has a coordinator on the leaf:
  coordination happens on the command node, and the leaf's coordinator cannot
  act across nodes. A closed main there is reopened with the default agent.
- An agent names either end itself. `"local-coordinator"` reaches the
  coordinator on its own machine and is for when the user asks for that one;
  `"command-node-coordinator"` goes up even from a worker a local coordinator
  is working with. The `send_message` result names where it went.
- A command node with no coordinator for the repository hands an agent's mail
  back (`return_node_outbox_mail`), and the leaf's own coordinator receives it
  with a line saying why. With no coordinator there either, it stays in the
  outbox.
- If that command node is unreachable, the update waits in the leaf's
  outbox until a command node collects it; it is not dropped or sent to a
  different command node silently.
- The leaf's own main coordinator uses the same outbox. Its reply to a
  command node coordinator's mail goes back to that conversation; a new
  message to `"command-node-coordinator"` goes to the command node that last
  mailed this project's coordinator, else the most recent one, for its main
  coordinator of the repository (`LeafNodeMail.routeCoordinator`).

## Leaf mode

A command node attached to another command node operates in leaf mode:

- Its coordinators know they are in leaf mode. Their context says the node
  is subordinate to the named command node, and their cross-node tools
  (controlling other nodes, creating environments elsewhere, file transfer
  to other nodes) are unavailable. If one receives a message, it handles it
  as an agent on a leaf would — acting on its own node and replying — and
  does not start acting as a command node. It can still launch environments
  and workers on its own node. Its one cross-node action is mail to the
  command node's coordinator for the repository: a reply to that
  coordinator's request, or a new message to `"command-node-coordinator"`,
  both through the outbox, and its context tells it to hand on anything it
  cannot do itself this way rather than leave it stranded. Every other node
  tool still refuses.
- Notices for a repository's coordinator (status, pull request, automatic switch,
  usage-limit stop) go to the command node's main coordinator for that repository, not
  to its own, through the same outbox. It keeps the ones for repositories the command
  node lacks (or has not yet named on a collect) and those whose command node
  has been gone for an hour. Fallback claims the notice durably
  before delivery, excluding concurrent collection. Once collected, the command
  node owns delivery until it acknowledges or explicitly declines: a lost ack
  is ambiguous, so timeout or detach cannot safely send a second copy locally.
  Collected notices remain pending through silence, including outages longer than
  an hour, while that controller stays attached. Once the controller
  detaches, ambiguous collected notices are retired with `notice.collected-retired`
  rather than silently occupying the outbox or risking duplicate local delivery.
  A policy-parked notice (no open main and creation disallowed) stays queued but
  does not block the ordinary mail drain used to close worker delegations.
  A worker's close notice still reaches the
  coordinator that delegated to it. See
  [Who hears a notice](coordinator.md#who-hears-a-notice).
- Its coordinator conversations are kept, because they may hold important
  information, but they are mostly hidden: the portal and the node's own UI
  do not show them by default. They can be opened behind a warning that the
  node is in leaf mode and that coordination happens on the named command
  node ("the command node" when no controller name is known). Until the
  node's portal status has loaded, the coordinator tab shows only "Checking
  repository coordination…", so the coordinator neither flashes nor starts
  before the node's mode is known; a failed status read counts as loaded and
  opens the coordinator as on any other node. Opening it anyway is
  remembered per node and project for the rest of the app session
  (`openedLeafCoordinators` in the UI store, not persisted), so the warning
  returns after a restart.
- A leaf's workspace shown in a window follows the window's sidebar
  grouping. The repository list (the sidebar's full list since 2.39, design
  EL01) links each repository's projects across machines, so the leaf's
  coordinator is replaced by the same warning, with a link to the command
  node's coordinator for that repository; if the command node has no copy of
  it, the leaf's coordinator opens directly. Compact links them the same way
  and counts as the repository list. Sorted by activity, the machines are not
  linked and the leaf's coordinator opens directly. A stored "by machine" or
  "by project" grouping from an earlier build reads as the repository list. The leaf's
  workspace is in the window's own tree, so its coordinator gate
  (`LeafModeCoordinatorGate`) reads the grouping from the window's stores
  (`useWindowGrouping`, `coordinatorDefersToCommandNode` in
  `lib/federation/window-grouping.ts`).
- When the node is no longer attached anywhere, it returns to being a
  command node and its coordinators regain their cross-node tools.

## Portal (aggregated interface)

- The command node keeps a live read model of every connected node's
  projects and environments (summaries, status, activity), fed by its own
  subscriptions to each node's event stream. A subscription that receives
  nothing, not even the node's 25 s keepalive, for 75 s is reopened (a
  half-open route never errors on its own), and every connected node is
  re-read every 60 s by the named `node-summary-reconcile` activity due job as a last resort; a re-read that finds nothing new
  announces nothing.
- Summaries carry what the project search matches on, bounded and
  additive: a project's `repositoryHint`, its checkout directory's last
  segment (`pathName`, at most 128 characters, never the path) and its
  configured `defaultBranch`; an environment's branch, type, worktree
  directory name (`worktreeName`) and `createdAt`. The command node asks a
  node for default branches with `get_projects { includeDefaultBranch: true }`
  (never combined with a conditional read, since config changes do not move
  the project manifest). A node older than that ignores the argument and sends
  none; its rows match on what is present and "primary" falls back to `main`.
  Config resource changes trigger a summary re-read, so changed default branches
  appear without waiting for the next reconcile. The 60 s reconcile remains a
  fallback for missed events or changes made without an event.
- Every resource is node-qualified (`{ nodeId, projectId }`,
  `{ nodeId, environmentId }`), so identical IDs on two nodes never collide.
  Commands from the portal carry the node reference and the command node
  routes them to the owner.
- Each environment shows its node's colour dot before its name. Unavailable
  nodes keep their last-known state, labelled, with writes disabled.
- **Anything else on request.** The summaries stay small; a portal view that
  needs more of another node's state reads it and subscribes to it:
  - *Reads* go through `invoke_on_node` with the node's own command (for
    example `changes_get_view`, `get_environment`, `get_agent_registry`).
    `isNodeReadCommand` treats a read verb at the start of the name, or
    after one namespace (`changes_get_…`), as a read: it is never recorded
    as outcome-unknown and does not refresh the summaries. Reads that name
    their subject first (`graph_run_get`, `graph_template_get`, the code
    rewind previews) are listed by name, and so are the writes the verb rule
    would misread (`graph_describe_start`, `_cancel`, `_dismiss`), so the
    classifier agrees with each defined command's `read`
    (plan item 7007).
  - *Events* are relayed on request. A client leases a watch on a node for
    some event prefixes (`watch_node_events`, renewed every 30 s, expiring
    after 90 s; `unwatch_node_events`). A window renews all its leases in one
    `renew_node_event_watches` (network-bytes 2016). The relay (`nodes/node-event-relay.ts`)
    takes its events from the read model's own stream to the node, shared
    through `nodes/node-event-hub.ts`: the stream asks for the union of both
    consumers' prefixes, and a change to that union reopens it from its
    cursor, so it resumes rather than starting fresh. A consumer that joins an
    open stream is told it opened, which the relay passes on as a `resync`. Portal badge and hover
    events share a stable prefix superset so opening or closing a card does
    not reconnect the stream or resync unrelated views. Other prefix additions
    may expand the subscription; removals filter locally until the last watch
    leaves. Accumulated prefixes are bounded. The relay filters against the
    current watch union and re-emits each matching event as
    `relayed-node-event:<nodeId>` `{ nodeId, kind: "event", event, payload }`.
    A `{ nodeId, kind: "resync" }` frame (every stream open, every gap) means
    re-read what is shown from that node. Terminal output is never relayed.
  - *Relayed frames have their own replay window.* The gateway keeps them in
    a second ring (512 frames, 512 KiB; `relayedEventReplay`), with its own
    generation and revisions, so a busy leaf can only expire relayed cursors
    and never forces a client's main stream to reconcile. A renderer's main
    stream asks for none of them (`relayedEvents=per-node`) and reads them on
    one extra stream filtered to its watched nodes
    (`includeEvents=relayed-node-event:<nodeId>,…`,
    `@orkestrator/protocol/relayed-event-stream`). Changing the filter reopens
    that stream from its cursor, so nothing is lost and nothing re-reads. A gap
    the ring cannot cover reaches each watched node as a `resync` frame.
  - *The desktop's relay does the same for its windows.* A remote window
    keeps its listeners in the preload, which
    tells main the per-node names it starts and stops listening to
    (`orkestrator:relayed-events:*`) and resets them when a new document loads.
    Main asks for none on its main stream and runs one filtered stream per
    connection (`BackendHttpClient.setRelayedEvents`) for the union of what the
    windows bound to that connection listen to
    (`DesktopWindowContexts.syncRelayedEvents`), and forwards a frame only to
    those windows. A window closing drops its listens, and a window
    moving to another connection takes them along. Local windows have their own gateway streams.
  - *No old shared name.* A main stream never carries relayed events, whatever
    it asks for (`relayedEvents` is still sent but no longer read), and the
    renderer always opens per-node listeners. The old shared-name delivery
    (`relayed-node-event` frames and resyncs on the main stream, and
    `relayedEvents=legacy`) was retired with legacy support on 2026-11-14
    (to-do 8108).
  - *Qualified between two backends in a browser* (2026-11-13,
    `mise run test:agent:federation:two-profile`; 5840 (retired), read it with
    `git show 17d28238c:docs/todo/cross-cutting/5840-relayed-events-live-evidence.md`).
    With a command node and its leaf as two `dev:test` profiles, the page's
    main stream carried no relayed frame, its one relayed stream named the
    leaf, and 40 leaf file changes moved the relayed ring by 10 and the main
    ring by 0. A tab hidden and offline while the leaf changed and started a
    turn reopened its relayed stream from its cursor and showed the leaf's
    badge and activity within 0.3 s of coming back, and again after a reload.
    Two real machines are in the
    [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).
  - In the renderer, `lib/federation/node-events.ts` holds one lease per
    node for every view and tells each view when to read (first after its
    subscription, then after any possible gap). The sidebar's change badge
    (`node-change-projections.ts`) and the environment hover card
    (`node-environment-reads.ts`) are built on it; the command node's own
    environments, shown from the window's full stores, subscribe directly
    (`subscribeCommandNodeEvents`).

## Opening an environment on another node

The window always stays on its command node. Its title bar, toolbar row,
sidebar, settings and background services are the command node's and never
reload. Clicking an environment (or a project) of another node shows that
node's workspace in the window's **central region**: the toolbar for the
environment, its tabs and panes, and the files panel. Only that region gets
its data from the other node; it runs this client's own code, served by the
command node. A link in an agent's reply opens an environment the same way
([environment-links.md](environment-links.md)).

That workspace renders in the window's own React tree, on the node's own
**node scope**, on desktop, browser and iOS: the same workspace components
the command node's own workspace uses, under a provider that names the
node ([federation.md](federation.md#node-scopes-one-scope-per-node-in-the-windows-tree),
[node-scopes.md](../development/node-scopes.md#a-nodes-workspace-in-the-windows-tree)).

- **A node scope.** The node's client, store instances, services and tier
  live in its own scope of the window (`NodeScope`, inside the window's
  `WindowScope`), so its state is never read for another node: ids are
  node-local, and each node has its own instances rather than shared,
  re-keyed stores. On the desktop main opens the window's scope on the node
  (`apps/desktop/electron/node-scopes.ts`, `node-ipc.ts`) and the renderer
  reaches it through `window.orkestrator.node(nodeId)`; in a browser or the
  iOS app the page's node-client registry
  (`lib/node-scope/node-clients.ts`) talks to the node's gateway. The
  command node is a scope too, the **command scope**, through which the
  window reaches the portal (registry, grants, layout, outcomes, handover).
  A lint boundary keeps multi-machine views off a node's workspace transport.
- **Opening** asks the command node for a workspace grant, direct first, then
  over the command node's own route. The desktop holds it in main for the
  window's node scope; a browser or iOS page holds it in its node client. It is
  renewed while the scope is open and revoked when it is released. Removing a
  grant, by any route or because it expired, closes the leaf's terminal sockets
  and event streams it authorized and refuses their queued terminal operations
  ([terminal transport](remote-gateway.md#compression-and-terminal-transport)).
- **Relayed event streams share one request.** Over plain HTTP/1.1 a browser
  holds at most six connections to the command node's origin, the window's
  own streams take four, and every relayed leaf's main event stream takes
  another. Once two or more relayed leaves shown in the window's own tree
  are warm at once, their main streams move onto one request,
  `GET /__orkestrator/nodes/events?nodes=a,b`
  (`nodes/node-event-multiplexer.ts`, `lib/node-scope/multiplexed-relay-stream.ts`,
  wire format in `@orkestrator/protocol/multiplexed-relay-events`; plan item
  5005). The command node opens one subscription per leaf with the cursor
  the client sent and forwards the leaf's frames unchanged, tagged with
  their node, so each node keeps the main stream's replay contract: a gap is
  that leaf's to replay or reconcile, and a leaf that drops is reopened from
  the last cursor forwarded. Each node needs a workspace the client opened
  for it on this command node; a node without one is refused and reads its
  own stream. At most 8 nodes per request and 32 requests per command node;
  leaf frames up to 8 MiB; a response holding more than 16 MiB is closed and
  every node resumes from its own cursor. Any failure answer (a 404 or 405
  included) moves the browser to one stream per leaf for a minute, then it
  tries the shared request again.
- **Switching** never reloads the window and never stops work on any node.
  Another environment of a node already held is a selection on that node's
  scope. A node switched away from stays **warm** (its main stream and light
  stores), is **suspended** after the host's idle time (15 minutes on the
  desktop, 5 in a browser, 2 on iOS: streams closed, cursor kept) and goes
  back to **summary** only under memory pressure, least recently shown first
  and never the shown node (plan item 4002), so going back to a node is
  instant or a resume from its cursor. A node opened again from summary, or
  after a restart, paints at once from a bounded local snapshot of its
  projects and environments, marked stale and read-only until the node's
  authoritative reads land (plan item 4003). Heavy data (transcripts,
  artifacts, images) is held in byte budgets shared by the whole window.
  Selecting one of the command node's own environments returns the central
  region to the window's own workspace, whose selection was cleared while
  another node's was shown.
- **Creating on another node** uses the window's own New Environment dialog
  (`CreateEnvironmentFlowDialog`), which stays mounted whichever machine it
  creates on. An entry point aims it at a machine and nothing else: it opens
  over whatever the window shows (`openMachineWorkspace` with
  `createEnvironment`, rendered by `AppDialogHost`), and the window goes to
  that machine only once the environment exists.

  The dialog's header has a Machine dropdown beside its close button
  (`CreateEnvironmentMachinePicker`), listing the machine the dialog opened on
  and reachable machines holding a project for the same repository
  (`repositoryHint`, `useCreateEnvironmentMachines`). Matching uses a held node's
  loaded project list when available. An alternate needs a local checkout or
  confirmed Docker availability.

  Picking another machine changes only the target
  (`useCreateEnvironmentTarget`). In the background
  `prepareCreateEnvironmentTarget` opens the machine's node scope
  (`holdInTreeScope`) and loads what the form reads there: its project,
  settings, Docker state and saved model lists. Until that is ready the form
  stays on the machine it had, usable, with only Create disabled (after 400 ms
  the button names the machine it is connecting to). Then the node scope around
  the form changes in place, so the create, its agent settings and its start
  are that machine's, with the command node's inherited settings laid over its
  own. The target's scope is pinned while the dialog is open
  (`ScopeLifecycle.pin`), because it is used without being shown.

  Everything in the form stays: the prompt and its attachments, the name, the
  Build choice and Feature build details, network access and whether the agent
  launches. The type and the agent with its model and effort are kept where the
  machine has them, replaced by its own where it does not, and come back when a
  later pick (or a model list that arrives late) has them again. A worktree
  folder belongs to the machine it was picked on. Ports the user left alone
  follow the target project's defaults, and terminal or native is each
  machine's own setting. The draft kept on close is the opening machine's.

  A machine that cannot be the target (it cannot be reached, the project is
  missing, it has neither a checkout nor Docker, or 30 seconds pass) leaves the
  form where it was and a toast gives the reason. So does a target whose scope
  closes, which returns the form to the machine it opened on. Closing the
  dialog drops a pending pick. A dialog opened on another machine shows a
  cancellable "Connecting to…" until that machine is ready, and going elsewhere
  in the window drops it.
  The [mixed-version browser check](../development/agent-testing.md#mixed-version-create-environment-handoff)
  exercises the destination's project reads and create command separately.
- **Project and environment menus** of another node offer what the node's
  own sidebar does. Dialogs (Repository settings, Delete project, an
  environment's Settings) open on the node's scope, so they read and write the
  node's own state and a project is deleted with its environments as there;
  Fork and Restart are routed commands; Open repo on GitHub uses the
  project's repository hint; folders are arranged through the owner's
  sidebar layout.
- **The title bar** shows the shown environment's name, host meters and agent
  information trigger; for another node the meters are that node's
  (`useMachineSystemUsage(nodeId)`) and the popovers are ordinary ones with
  the node's data.
- **Native views** a node's workspace opens on the desktop (browser previews)
  are the node scope's own preview runtime in main, placed in window
  coordinates (`apps/desktop/electron/node-previews.ts`, plan item 2009).
- **The sidebar is symmetric.** The command node is listed from the window's
  full stores with the ordinary rows; every other node is listed from the
  command node's summaries, whatever its scope's tier. Both are drawn with the
  same row layout, so a row lines up the same whichever node owns it, and the
  row whose workspace the central region shows is the selected one, whichever
  node owns it.
- **The sidebar order is the command node's.** The command node keeps the
  cross-machine order every client shows (`get_portal_layout`,
  `update_portal_layout`, `update_repository_environment_order`,
  `portal-layout-changed`;
  `@orkestrator/protocol/portal-layout`): the machine order (the machine
  tiles, and the environment list ordered by machine), the repository order,
  and each repository's hand-arranged environment order (`environmentOrder`,
  used when the sidebar orders environments "Manual"). The Manual command
  merges one repository order under the layout lease and persists it in
  `portal-environment-order.json`. Older backends can rewrite
  `portal-layout.json` during a downgrade without erasing those orders. On
  re-upgrade, the read combines both stores. The read advertises
  `manualOrderSupported` so renderers can use By machine with older command
  nodes. `projectOrder` and
  `projectFolders`, written by the retired "by project" list, are kept and
  still seed the repository order's default. Which node the central region
  shows never moves anything. Until the user drags something, the command node
  comes first, then the other nodes in registry order; in the repository list
  the command node's projects come first and every other node's follow.
  Anything new goes after whatever precedes it in that default; a new
  environment in a manual order goes after the last one of its own machine in
  that repository. A node that is not connected is hidden from the list but
  keeps its entries, so its projects and environments return to their place.
  The machine order is set by dragging the machine tiles or rows in
  Settings > Machines, and every other list of machines follows it. Menus,
  pickers and checklists list machines where their tiles are (`inTileOrder`;
  `useTileOrder` and `inKnownTileOrder` in `lib/portal/machine-order.ts`),
  whatever order their own source gave them: a repository heading's "New
  environment on" items and home activity (`membersInMachineOrder`), the
  machines `linearMachineTargets` offers (the New Environment machine picker,
  the Build launcher, the Linear connect dialog, the project page's machine
  dropdown), the copy-project and file-sync dialogs, the repository settings'
  project folders, the Capabilities machine lists, the ticket-sync strip, the
  setup-approval results and the handover checklist. The Settings lists keep
  the command node first wherever its tile is (`inMachineOrder`): Settings >
  Machines, the Settings machine strip, the agent accounts table. The
  command-node switcher lists the machines the command node controls in tile
  order, then any saved connection to another machine in the device's saved
  order; in a browser tab its targets are the current command node and the
  machines with an enabled HTTPS route. The machine tiles show each machine's CPU (`useMachineCpu`, one coordinated read per machine, routed
  through the command node in one `get_nodes_system_usage` request per cadence; network-bytes 2016). Ordered by machine, a node's environment order belongs to
  that node: a drag within its run is written to the owner
  as a move before or after an anchor in the current order (`arrange_environment`).
- **Presentation.** Per-node state (layouts, drafts) is namespaced by node
  identity; window-level state (sidebar, zoom, and what is collapsed in the
  multi-machine sidebar, by machine-qualified key) stays with the window's own
  machine.
- **One intentional difference.** A workspace grant cannot perform a
  node's administrative commands (gateway token, web-client access, control
  MCP token, node registry); those stay in the command node's
  Settings → Nodes.
- **A node can be this computer.** When the command node is another machine
  and this computer is one of its leaves, this computer's own environments
  are still reached through a gateway. The renderer compares the node with
  this computer's installation ID (`localInstallationId`, from the desktop's
  main process) in `backendOnThisDevice(node)`. What launches a window on the
  backend's host (Open in VS Code or Cursor) follows
  `isBackendOnAnotherDevice(node)`; what depends on the route itself (loopback
  proxying, preview handoffs) keeps following `isRemoteGatewayConnection(node)`.

## Agent chat and the coordinator

An agent in a leaf environment has two separate conversations:

- **With the user, directly.** The client opens the environment's agent
  chat straight to the leaf (transcripts, streaming responses, prompts,
  approvals and questions), using a scoped grant from the command node. The
  leaf arbitrates its own approvals exactly as it does today.
- **With the coordinator, by message.** The two never share a chat.
  - When the agent needs to tell the coordinator something, it sends a
    message. The leaf routes it to the right command node (see
    [Updates from leaves](#updates-from-leaves)).
  - When the coordinator needs the agent, it either **reads directly** —
    a read-only link to the environment's transcripts, activity and state,
    to see what it is doing — or **sends it a message**. A message arrives
    as an ordinary incoming message: the agent processes it, which may
    change what it is doing and may lead it to send a message back.

The command node can see any leaf chat through the same read-only link, so
the portal can show attention (waiting, approvals) and coordinators can
follow progress, without relaying the conversation.

### Showing the connection path

The environment's info panel (the one that shows context, usage and runtime
details) shows how the client is connected to that environment: direct to
the leaf or relayed through the command node, the route in use (for example
Tailscale HTTPS or SSH via the command node), and the node it belongs to.

## Coordinators

Coordinators run on the top-level command node only. A coordinator can:

- **Create environments** — on the node the user names, otherwise on its own
  node unless load or OS gives a clear reason to use another connected node
  (`list_nodes` reports both). When the user asks for all free machines, it
  spreads independent work over them within the project notes; see
  [coordinator.md](coordinator.md#choosing-a-machine).
- **Control environments on every connected node** — start, stop, prompt,
  answer — including on command nodes acting as leaves.
- **Delete environments only when the user asks.** A coordinator never
  deletes an environment on its own initiative. The user may ask for it in
  the coordinator chat; the deletion then goes through an explicit
  confirmation naming every environment, project and machine in a batch.
  Use one `request_environment_deletion` with `targets` for multiple workers
  ([coordinator.md](coordinator.md#multiple-machines)).
- **Restart Orkestrator on machines only when the user asks**
  ([coordinator.md](coordinator.md#restarting-orkestrator-on-a-machine)).
- **Message** agents in environments on every connected node, and receive
  their messages. Mail addresses are node-qualified; the command node
  delivers the coordinator's messages to the leaf and collects replies.
  With `toEnvironmentId: "coordinator"` it asks that node's main
  coordinator for the repository, which answers by mail
  ([coordinator.md](coordinator.md#coordinators-on-two-nodes)).
- **Interrogate** any environment on any connected node through a direct
  read-only link: status, activity, transcripts, diffs, files, test results.
- **Transfer files and folders** of any size to and from environments on
  connected nodes, in the background and directly between the two machines where
  possible, with a receipt and no content in logs
  ([file-transfers.md](file-transfers.md)).
- **Send a pasted image** to anyone it can message on any connected node, or
  copy one to an environment with `transfer_files`; see
  [Images between nodes](#images-between-nodes).

Coordinators keep their existing per-project ownership and read-only
boundary on their own checkout.

### One tool family, every node

Every environment and workflow tool of the coordinator's Control MCP takes
an optional `nodeId` and works on that node's copy of the project with the
same contract as on the command node: `get_launch_options` (that node's
agents, models, defaults and base branch tip), `list_environments`,
`get_environment`, `list_tabs`, `list_agents`, `get_tab_state`,
`get_tab_transcript`, `launch_environment`, `launch_job`,
`send_prompt_to_tab`, `send_message`, `start_environment`,
`stop_environment`, `get_repository_context`, the build pipeline tools,
the Multi Review tools (custom Address Findings and reviewer tabs included) and the worker
surfaces `launch_terminal`, `open_worker_browser`, `edit_worker_tab`,
`create_pr`, `resolve_conflicts`, `get_worker_changes`, `fork_worker`,
`stop_worker_turn`, `list_worker_commands` and `run_worker_command` (see [coordinator.md](coordinator.md#worker-surfaces)), and the ticket tools
(`create_ticket`, `update_ticket`, `get_ticket`, `list_tickets`,
`add_ticket_comment`; see [Tickets across nodes](#tickets-across-nodes)). Without a `nodeId`, `list_environments` also lists
the project's environments on the other nodes. The older `*_node_*` tools
remain and use the same paths.

- **Authority stays on the command node.** Idempotency receipts, workflow
  associations and delegations are kept there with the resource's `nodeId`
  (`CoordinatorWorkflowAssociation.nodeId`); a reservation is written before
  the routed side effect and completed after it
  (`commands/registry-coordinator-nodes.ts`). A build start or restart is
  answered once the node has recorded it, and a missing answer says to repeat
  the same `requestId`
  ([coordinator.md](coordinator.md#starting-work-on-another-machine-answers-in-time)).
- **The node runs the work** through its ordinary commands and a few
  controller commands that reuse the button and local-coordinator logic
  with the node's own defaults and model catalogue
  (`commands/registry-controller-workflows.ts`).
- **Operator clients too.** An external Control MCP client and the
  `orkestrator` CLI reach the same leaves through public actions with a
  `nodeId` (`--node`), routed by the command node with the caller's
  authority relayed to the leaf; see
  [control-mcp.md](control-mcp.md#leaf-nodes).
- **Delegations and wakes behave as locally.** Mail across the node link is
  same-project coordinator mail (see
  [agent-messaging.md](agent-messaging.md#node-mail)): it wakes the worker,
  and the worker's report wakes the coordinator or is held while the
  coordinator waits on that worker. A remote delegation closes when the
  node shows the worker's turn has ended, or its environment failed,
  stopped or disappeared. Before closing on a turn end it collects the node's
  outbox and waits only for that worker's own mail: the outbox must have been
  read to its end with none of the worker's items failing to deliver
  (`NodeMailCollector.collectFrom`). Another item that keeps failing, such as
  a notice for a coordinator whose mailbox is full, does not hold it open.
  When the worker's own item fails only for lack of room in agent mail here,
  the delegation waits, but a new request to that worker is accepted
  ([coordinator.md](coordinator.md#delegation-round-trip));
  build pipelines, Multi Reviews and pull requests
  the coordinator follows on a node send status wakes whose suggested calls
  carry the `nodeId`. A followed pull request is read from the node's
  `get_environment` and the PR monitor health its summaries relay (check
  counts, merge permission, `prMonitorConfirmed`), so "ready to merge" on a
  node needs its summaries to be current. The node's relayed
  `resource-changed` events (`environment` and `environment-pr-health`
  included) make this prompt; the maintenance sweep covers
  missed events, and an unreachable node changes nothing
  (`coordinator/remote.ts`, `nodes/node-coordinator-remote.ts`).

### Images between nodes

A coordinator's `send_message` with `attachments`
([coordinator.md](coordinator.md#passing-a-pasted-image-on)) works across a node
link in both directions, under the `node-mail-attachments` hello capability. A
batch of images waits in a private spool on each machine
(`<dataDir>/mail-attachment-spool/<batch>/`, the node file scope
`{ mailAttachments }`) and moves through the file-transfer framework, verified by
size and hash, with no content in a log or receipt.

- **Down (command node to leaf).** The command node reads and checks the images,
  and asks the leaf `prepare_node_mail_attachments` which it still needs. That
  also refuses a recipient that cannot take them (a stopped container, an
  environment with no workspace) before any bytes move. It transfers those, then
  calls `deliver_node_mail` with `attachments`. The leaf places the files
  (`place_node_mail_attachments`) before storing the mail. A failure at any step
  means no message, and the coordinator is told why.
- **Up (leaf to command node).** A command node reaches its leaves, never the
  reverse, so the leaf cannot push. The leaf's main coordinator copies the images
  into `outbox-<batch>` in its spool and queues the mail with their description
  (`OutboxItem.attachments`). When the command node collects its mail it fetches
  the files, places them in the destination conversation's attachment directory,
  and only then delivers and acknowledges. A failed fetch leaves the item queued
  for the next attempt. The spooled copy goes on acknowledgement. A retry after
  that is recognised (`acknowledgedAttachmentMail`, bounded), so it neither
  copies nor delivers again. Spooled images are capped at 256 MiB per command
  node; past that a new send is refused, never dropped.
- **Who may read a batch.** The scope is not a coordinator's: only the backend's
  own commands use it, and a coordinator's command invoker refuses
  `prepare_node_mail_attachments` and `place_node_mail_attachments`. Workspace
  grants exclude both.
- **A disconnected node is refused,** as for other node operations, before
  anything moves. A leaf with mail queued for a disconnected command node keeps
  it until that node next collects.
- **Every node takes images.** Neither end checks the other for image mail
  any more (legacy support was retired on 2026-11-14, to-do 8108): a leaf's
  outbox offers mail with images on every collect, and a node that cannot
  take them fails the send like any other error.
- **Abandoned batches** (a process that stopped between staging and placing) are
  swept after a day; an `outbox-` batch never is, since it is the only copy.
  The same maintenance pass, which runs on every backend, removes images placed
  for a project home whose record is gone or that are past mail retention. Those
  are kept in `<dataDir>/project-home-mail-attachments/`, never in the user's
  checkout. A connected node's project home cannot be messaged, so they are only
  ever placed on the sender's own node.
  `transfer_files` puts images in the same place, with the normal receipt and
  no mail.

`bun scripts/qa-coordinator-image-mail.ts` checks this on the real stack. It
starts a command node and a leaf from source, each with a temporary data
directory, an ephemeral loopback port, a private token and an isolated `HOME`,
and has the command node attach the leaf over its gateway. Each backend runs in
its own unprivileged user and mount namespace in which the other node's
directory is an empty tmpfs (`start(node, { hide })`), so the two share no
files, as on two machines: an image found on the other node got there over the
link. The script checks that blindness first. No agent runs: each
coordinator is created with no session and an image is pasted through
`write_coordinator_attachment`. The workers are created directly, not launched
by a coordinator, so the script turns on `coordinatorOtherEnvironments` in the
command node's temporary project once it has checked the default. It checks that:

- by default, mail to either worker is refused and leaves no message or image,
  because this coordinator did not create them;
- a worker's agent tab on the same node, a side agent, a worker on the leaf and
  the leaf's coordinator each receive the image, and the leaf's coordinator's
  image reaches the command node's coordinator through the outbox;
- the leaf drops its outbox copy once the command node has collected the mail;
- `transfer_files` from attachments returns a completed receipt;
- a retry adds nothing, the copy is Git-excluded, and deleting the worker
  removes it;
- every refusal leaves no message: another conversation's file, traversal, a
  symlink, a non-image, too many images or too large an image, and a
  disconnected node.

The script shares its harness with `qa-command-nodes.ts`
(`scripts/qa-command-nodes-support.ts`). Both backends still share one kernel
and talk over loopback: a slow, SSH-forwarded or dropped link is not exercised.

That a recipient's agent can open what arrives is checked on the landing places
themselves, which are the same on every route
([coordinator.md](coordinator.md#passing-a-pasted-image-on)):
`coordinator/mail-attachments-read-live.test.ts` runs the pinned Claude and
Codex CLIs against a scripted loopback model.

## Tickets across nodes

A project's Kanban board is shared with every leaf that has a copy of the
same repository. The command node's board is authoritative and a leaf holds a
copy of each ticket under the same id; the full model (cursors, the leaf's
ticket outbox, conflicts, tombstones) is in
[tickets.md](tickets.md#sync-across-machines).

- **Direction.** The command node dials out here too: it sends the leaf the
  board's changes after the leaf's cursor, and collects the changes the leaf
  queued in its ticket outbox, exactly as it collects leaf mail. A leaf never
  reaches the command node.
- **When.** On every connect and stream resync, when the leaf announces queued
  changes (`ticket-sync-outbox-ready`), a moment after any change to a shared
  board here, and every 60 s. While the leaf's event stream has stayed open
  and continuous since the last pass (no fresh open, reconcile frame or
  revision gap), its announcements have all arrived, so that pass, Linear sync
  and the mail collect run only every 5 min for that leaf
  (`nodes/node-poll-schedule.ts`, network-bytes 2015). A stream that drops
  returns them to the minute at once, and a change to the repositories this
  node tells leaves about is sent on the next pass.
- **Commands.** `apply_ticket_sync`, `get_ticket_sync_cursor`,
  `collect_ticket_sync_outbox` and `ack_ticket_sync_outbox` run only over the
  link of an attached command node; like the mail outbox they are never
  routable through `invoke_on_node`, a workspace grant or the relay.
  `get_ticket_sync_status` feeds the board's sync line, and
  `sync_node_tickets` syncs now.
- **Disconnection.** Ticket changes wait durably on both sides (the board
  itself, the leaf's outbox) and apply in order, once each, on reconnect.
  Launches and other changes to a disconnected node are refused, not queued;
  the coordinator that tried is woken once when the node reconnects
  (see [coordinator.md](coordinator.md#tickets-on-other-machines)).
- **Compatibility.** Every leaf is assumed to sync (the capability gate was
  retired with legacy support on 2026-11-14, to-do 8108). Only a leaf whose
  `ticket-sync` domain range shares no version with the command node's is
  reported as needing an update and left as it is.
- **Several command nodes.** Each syncs its own board with the leaf. A ticket
  made on the leaf goes to the command node that synced that project last.
  When a command node detaches, the leaf keeps its copies as its own tickets.

## Read a machine's logs and diagnostics

In **Settings → Machines**, open the settings for a connected machine and
choose **View logs**. Use **Refresh** for another snapshot. Type text and
choose **Apply** to filter the log. **Copy snapshot** copies the displayed
snapshot, including collapsed failures and container details, as JSON.
If refreshing fails, the old snapshot stays visible with a warning. Check the
capture time. Both machines must run a version that supports this read.

On the command node the main coordinator can call `list_nodes`, then
`get_node_diagnostics` with the leaf's `nodeId`. Without a `nodeId` it reads
its own machine and gets the same answer; that works in every mode, a leaf
included. Neither needs a copy of the project or an environment. The
coordinator's context tells it to read this before it asks the user to run a
command on a machine. For example, to look for recent setup errors,
call `get_node_diagnostics` with these arguments.

```json
{"nodeId":"bk_worker","lines":50,"since":"2026-12-18T09:00:00Z","filter":"setup.*failed|disk","regex":true}
```

The command node routes the read through `invoke_on_node`. The internal
`nodes` command `get_node_diagnostics` takes the remaining optional arguments.

| Argument | Meaning |
| --- | --- |
| `lines` | 1–500, default 100, oldest matching line first in the returned tail |
| `since` | Inclusive ISO date and time with a zone, up to 40 characters |
| `filter` | Case-insensitive substring of the redacted line, up to 128 characters |
| `regex` | Default false. True allows literals, anchors `^` and `$`, dot, `.*` and alternatives separated by a vertical bar. Groups, character classes and other repetitions are refused. |
| `setup` | Default false. True adds [how Orkestrator is set up](#how-orkestrator-is-set-up-on-a-machine). The coordinator's tool always asks for it |
| `machine` | Default false. True adds [what the machine can run and what keeps it busy](#what-a-machine-can-run-and-what-keeps-it-busy). The coordinator's tool always asks for it |
| `lookFor` | With `machine`: up to 32 further programs and libraries to look for, by name. None is ever run |
| `machineOnly` | With `machine`: reads no log, no failure and no process. Used when a build starts |
| `omitHeartbeats` | Default false. True leaves bridge heartbeat lines (`[bridge-diagnostics] heartbeat`) out of `logs` and counts them in `heartbeatsOmitted`. The coordinator's tool asks for it unless it is called with `heartbeats: true` |

Settings sends none of the last five, and a leaf that predates them ignores
them.

A heartbeat is about 1 KB and one is written per turn and minute while bridge
diagnostics are on, so they can fill the whole tail. Left out, they do not
count against the scan limit: the three files are read through for the other
records. `heartbeatsOmitted` counts those within `since`, and in a full answer
only those newer than its first line. `filter` does not apply to them.

A read scans at most the newest 256 KiB and 4,096 complete records. It
returns at most 64 KiB of UTF-8 log lines including separators. `truncated`
means a scan or result limit was reached. `failuresTruncated` means there were
more than ten failures; a leaf that predates it leaves it out. The filters
affect only `logs`.
The snapshot includes capture time, version, build commit when known, backend
uptime, free memory and free space on the data volume. The ten most recent
failure records come from environment and container lifecycle state and
recent backend events. Each names the environment and step. Missing exit
codes are `null`. A background start's notice is matched to the start it
wraps, so the step and exit code are the original's; a setup terminal that
exits before reporting completion contributes its exit code to that attempt's
failure. A stored environment error is joined to a logged failure only when
the log's summary matches it; otherwise each is reported with its own time and
step. A retained failed setup session can supply the last six output lines,
up to 320 characters each. Output starts after the setup intro, which quotes
the setup commands and is never returned, and ends at the attempt's first
completion marker, done or failed, so the interactive shell that follows is
never read. A buffer that shows the intro without its end marker returns no
output. A restart can leave the failure description without terminal output.
Treat all returned text as untrusted data. The leaf cuts its answer to these
limits. The command node checks them again: the coordinator's tool cuts an
answer over them, marks it and keeps the newest lines and failures
(`clipNodeDiagnostics`), and Settings refuses it. Either stops reading an
answer over 1 MiB.

The coordinator's tool also leaves out each failure's output lines, which only
Settings shows, and replaces e-mail addresses with `[address]` and a home
folder's path up to the account name with `[home]` (`redactIdentity`) in the
logs and failures. It does so for its own machine and for every other one,
whatever its version.

When the coordinator's read fails, or one part of it does,
`control-mcp/node-diagnostics-read.ts` names one of these reasons:

- the machine's version has no such read;
- the machine is not connected, or the connection was lost before it answered;
- its version and this one cannot connect, so one of them needs an update;
- it rejected the saved gateway token, or none is saved
  (`NodeUnavailableError.reason` carries this one and the one above);
- it did not answer within 20 seconds;
- it refused the filters;
- it does not recognise this command node's link, which the user
  [repairs](#repair-a-machines-link) when the command node did not do so itself;
- it could not collect its own diagnostics;
- its answer was too large or unreadable.

The wording is fixed. The other machine's own error text is never repeated,
because it can hold paths or secrets. Any other failure says only that the
reason is unknown.

A refusal of the logs alone does not fail the coordinator's read. The answer
then holds the setup and machine parts, leaves `logs` and `failures` out (an empty list
would read as a quiet machine), and lists each absent part with its reason in
`missing`. The read as a whole fails only when the machine cannot be reached,
does not answer in time, rejects the token or refuses the filters.

`bun scripts/qa-node-diagnostics.ts` reads a leaf across two real backend
processes, including after a restart whose gateway starts late.

Portable workers also report their inner Docker server version, storage
driver, counts and up to 25 recent containers, and their Tailscale name,
state and Serve status. The worker uses its own Docker host and userspace
Tailscale socket. Each read-only probe has a three-second timeout and a
64 KiB stdout limit. Unavailable fields stay unknown. No daemon logs, raw
status dumps, peer lists, keys or command errors are forwarded.

### How Orkestrator is set up on a machine

`setup` in the answer says what Settings shows about a machine, in one read.
It is read by `readNodeSetup` (`core/node-setup.ts`) and put together by
`composeNodeSetup` (`nodes/node-setup-facts.ts`). Nothing in it changes the
machine.

| Field | Meaning |
| --- | --- |
| `run` | `kind`: `desktop` (the app), `service`, `portable` or `manual`. `unit`: the systemd unit or launchd label of a service. `startedAt`, and `restart`: how to restart it there |
| `providers` | Each enabled provider with its `tool` and its `signIn` |
| `github` | `credential`: `gh` for the GitHub CLI's login, `token` for the saved one. Its `tool` and `signIn` |
| `tasks` | The running or last tool repair, image update and `gh` update, and the running or last Orkestrator update, newest first. `needsRestart` marks a repair that only a restart puts to use |
| `image` | The container image: `ready`, `outdated`, `incompatible`, `missing` or `no-docker`, and how many environments run an older one |
| `restartInterrupts` | What a restart would end: agents at work or waiting, pipelines, shells on the machine (`hostShellsEnded`), host servers. `containerShellsDetached` counts shells in containers: they keep running and only their tab's connection ends |
| `unknown` | Every part that could not be read |

A `tool` is `managed` (Orkestrator's own copy, with its version), `path` (a
copy on `PATH`, whose version is not read), `missing`, or `built-in` for
Cursor, which has no separate program. `pinnedVersion` is what this release
installs.

A `signIn` is `working` only after the provider accepted it in a real request.
A stored token alone is `not-checked`.

| Sign-in | How it is checked |
| --- | --- |
| Claude, Codex, Cursor | The provider's free usage endpoint, as the plan usage card reads it. A 2xx is `working`, a 401 is `expired`, and anything else settles nothing (`checkSignIn` and `signInVerdict` in `plan-usage/reader.ts`). For Cursor only the exchange of the stored key counts, so each check makes a new one |
| OpenCode | The same, for the OpenCode Zen key only; the answer says so |
| Grok, Pi, Antigravity, an API key for Codex, a Claude login from the environment | No free check exists, so a stored one is `not-checked` |
| GitHub | `gh api rate_limit` with the stored credential (`git/github-sign-in-check.ts`) |

An accepted check is used again for ten minutes and a refusal for 30 seconds.
The answer belongs to the credential it was given for, named by a digest: a
replaced login or key is checked itself, also when it was changed outside
Orkestrator. Reads at the same time share one check.
`checkedAt` says when it was made. No model request is ever made, and a
provider that answered 429 is not asked again before its wait is over. An
isolated test profile does not check GitHub.

A stored Claude or Codex access token that is past its own expiry is never
sent. It is `expired` when no refresh token is stored with it. With one it is
`not-checked`, with a note that the next agent run renews it.

Each part has a six-second limit, and the log scan twelve. One that hangs or
fails is `null` or `unknown` and is named in `unknown`; the rest is answered.
A task's `error` is one of a few fixed causes, because the stored text can be
what `docker` or `tar` printed. Account names, e-mail addresses, environment
names and paths are not in the answer.

**Older machines.** A leaf without this part ignores the argument or refuses
the read. The command node then asks it what Settings asks,
`get_host_maintenance`, `get_agent_sign_in_status` and `get_github_cli_status`
(`control-mcp/node-setup-read.ts`). The service's name and which providers are
enabled stay unknown, and a stored sign-in is `not-checked`. GitHub is
`unknown` when that machine reports no login: its version says the same when
`gh` is missing, its login cannot be read or a saved access token is used. Both
reads share the 20 seconds, and the second gets at most eight of them.

### What a machine can run and what keeps it busy

`machine` and `processes` in the answer come from
`apps/backend/src/core/machine-condition/`. Everything there only reads: it
stops no process, starts no graphical program and runs nothing that a caller or
a project named. `null` and `unknown` mean that it was not found out, never
zero or missing.

| Field | Meaning |
| --- | --- |
| `machine.canRun` | One entry each for Git, Docker, Docker's buildx and compose, a display, the libraries Electron, Chromium, Firefox and WebKit need, and on macOS the Xcode command-line tools and Xcode's first-launch setup, then every name in `lookFor`. `state` is `present`, `missing` or `unknown`. `missing` names the libraries that were not found |
| `machine.disks` | The volume with Orkestrator's data and the one with new environments, one entry when they are the same: size, free space, and for 5 minutes and 1 hour `busyPercent` (how much of the time the disk had work) and `writeMs` (how long a write took on average) |
| `machine.pauses` | For the same windows, the longest time the backend could do nothing else (`longestPauseMs`) and its longest write to its own database (`longestWriteMs`, null when nothing was written) |
| `processes` | Up to ten, by processor use over one second: program name, pid, start time, `coresUsed` (1 is one whole core), memory and `belongsTo` |

**Who gets it.** What the machine can run, its disks and its pauses need no
[link proof](#storage-and-access). The processes do, as the logs do: without it
they are not even read, and `missing` names them.

**What it can run.** Docker counts as present only when it answers, so a stopped
one is missing, with a note. A display counts only when something answers on its
socket. Libraries come from the loader's own list (`ldconfig -p`) for the
machine's processor. A system without that list, such as one that uses musl, is
unknown. Each engine's list holds the names that the common distributions agree
on, so a present entry is a strong hint and not a proof. A Mac needs no further
libraries. There `xcode-select -p` is asked first: without the command-line
tools `/usr/bin/git` and `xcodebuild` are stand-ins that open an installer, so
they are not run. A present answer is used again for ten minutes and any other
for one. Every caller waits at most five seconds for an entry, and a probe that
hangs is not started a second time.

A project names further programs and libraries under `machine` in
[its rules file](test-step.md#what-a-machine-must-have). The coordinator's tool
passes those names on as `lookFor`. A name is looked up in `PATH`, in the usual
tool folders and in the loader's list, and anything but a plain file name is
refused. One read looks up at most 32 names, and `projectNeedsProblem` says how
many more there are. Reading the rules file gets three seconds of the read's own
limit. When that is not enough, the machine is asked without the names and
`projectNeedsProblem` says so.

**Disks.** Linux counts in `/proc/diskstats`. The whole disk is measured, because
another partition keeps it just as busy. macOS reports how long writes took but
not how long a disk was busy, and not which of several disks holds a volume: its
`busyPercent` is always null, and `writeMs` is null on a Mac with more than one
disk. An idle disk and a mounted disk image count as disks too. Volumes without a
device of their own, such as a network share, have no activity. Of a reading that
began before a window only the part inside it counts, and time in which a disk
reported nothing is not counted as idle. A folder that cannot be found out leaves
its own volume unknown. The counters are read once a minute by the [load
job](recurring-work.md) (B29) and kept in memory, so after a restart
`coveredSeconds` is small.

**Processes.** The name is the program's file name. Arguments, folders and
environment variables are read only to tell whom a process belongs to, and are
never in the answer, and neither is a user name. Where the program cannot be told
from its arguments the name is `process`. A process that was already running but
is missing from the first of the two listings is left out, because its use over
that second is not known. macOS does not list the kernel's own work among the
processes, so there the list can add up to less than the machine's load.
Each `belongsTo` entry has a `kind`: `environment`, `test-profile`, or
`orkestrator` for what the backend runs for itself. Its `state` is:

| State | Meaning |
| --- | --- |
| `exists` | This Orkestrator has the environment, or the profile's folder is there |
| `gone` | It was deleted, and the process is left over. Only the id is given |
| `not-recorded` | Its worktree is there, or its container is another Orkestrator's, but this one does not know it |

The owner is found from the recorded server processes, the container, the working
folder, the program's own folder and `ORKESTRATOR_ENVIRONMENT_ID`, of the process
and of what started it. Only when none of these says anything do paths in its
arguments count, and only for an environment or a profile that is there: what
such a path names otherwise is not repeated. An id from a variable or a container's
label counts only in the form Orkestrator gives its ids. Each container is looked
up once a read. On macOS the variable is not read, so a left-over process that
changed its folder and lost its parent has no owner there. A list is used again
for 15 seconds.

**When a build starts.** `start_build_pipeline` compares what the ticket's checks
need with the chosen machine (`control-mcp/build-machine-needs.ts`) and adds
`checksNeed` to its answer: what is `missing` and what is `unknown`, each with the
check that needs it. The needs come from the project's rules and from the program
each command starts, such as `docker buildx`, `playwright` or `cargo`. A tool's name
in a path, an argument or a line that is no command counts only through a project's
rule. So a missing entry is a strong hint that a check will fail, not a proof. This
is done after the start, within six seconds. It never refuses, delays or fails one.
A build in a container is not compared, because a container has its own programs.
What counts is where the build runs: one that reuses an environment has that
environment's type, whatever the call asked for.

**Older machines.** A leaf from before this part ignores the arguments, and
`missing` says that the machine did not send it. At a build's start its needs are
`unknown`.

### Storage and access

Every backend writes enabled structured entries to
`<dataDir>/backend/logs/node.log` (on the portable volume,
`~/worker/backend/logs/node.log`). Rotation keeps `node.log.1` and
`node.log.2`, newest backup first. Each file holds at most 2 MiB, 6 MiB
total. The backend appends across restarts. An entry over 8 KiB becomes an
omission marker. Writes are asynchronous and can drop entries on overload,
disk failure or abrupt exit. The optional daily logs in `<dataDir>/logs`,
Electron's log and a standalone unit's `<dataDir>/backend/logs/service.log`
are separate. The node read opens only the three fixed diagnostic files.
The daily log setting and cleanup do not remove this history.

The backend scrubs each whole line, timestamp included, before writing and
scrubs text again before filtering and returning it. A relayed record's
timestamp is replaced by the receipt time unless it is canonical. A row left
without its newline by a crash or a failed write is cut off before the next
append. Scrubbing covers gateway tokens, portable pairing codes and sessions,
link proofs, client grants, Tailscale keys, GitHub and provider keys (including
Cursor `key_` and OpenAI `rt_` tokens), authorization headers, credential
value assignments, credentials passed as command-line flags (`--password`,
`--token`, `-u user:pass`) and URL credentials. Setup output is scrubbed as one
text before it is split, so a label on one line and its value on the next are
both caught. The replacement is `[redacted]`. Never put secrets into setup
output. Pattern matching cannot identify an arbitrary unlabelled string as a
secret.

A regular gateway client, cookie session, workspace grant or relay cannot
read the logs, failures, busiest processes or worker status directly. A client
with the gateway token that asks for `setup` or `machine` gets that part, free
disk space included with `machine`, and `withheld` names what it did not get
and why. It could read the setup part from the Settings commands too; the
machine part holds no path, account name or environment. Grants and the relay do not reach the command at all. A machine's own
coordinator needs no proof: the backend marks its in-process call
(`CommandInvocation.ownDiagnostics`), which no request can set. The node link sends a proof on
authenticated attachment, this read, [remote shell](remote-access.md)
exchanges and Remote access settings calls. Shell exchanges and settings
changes also require a signature by a controller key the leaf's user
[trusted separately](remote-access.md#controller-keys). The link proof is an
HMAC of the command node's own
gateway token for that leaf, so it is the same after a restart of either
machine. The leaf stores its digest with the controller's attachment on the
first attach and checks it before collecting data and again when everything,
the setup part included, has been read. A later attach
under the same controller ID with a different proof does not replace it, so
another client holding the leaf's gateway bearer cannot take over or lock out
the binding. The gateway token is known only once the gateway has bound, which
is after the node links open. A link that connects before then attaches
without a proof and attaches again with it as soon as it is known. The same
holds for an imported machine whose identity is still provisional: the proof
names the leaf, so it is made only from the identity the leaf proved. A command
that needs the proof waits for that attachment, and is not sent when the link
was disabled or changed its route or token meanwhile. Detaching, by the user on
the leaf or by forgetting the node on the command node, clears the binding;
attach again to re-pair, for example after rotating the command node's gateway
token. Only a gateway bearer can establish a binding. Each controller has a separate binding.

Command nodes before 2026-12-30 made up a proof for the life of their process
when a link connected before the gateway had bound. The leaf kept that proof,
so every read after the next restart was refused. A command node now says that
its proof is stable (`x-orkestrator-node-link-stable`), and the leaf records it
(`linkStable`). A binding without that mark may be a lost proof or a working
one, and the leaf cannot tell which. So a stable proof replaces it, once, only
when the attachment is signed with the
[controller key](remote-access.md#controller-keys) the leaf's user trusted for
that command node. The signed arguments carry the proof's digest
(`linkDigest`), so the signature vouches for no other proof. This happens when
the link next connects, within about 30 seconds of the leaf's restart, and the
key stays trusted.

A leaf without a trusted key for the command node, or one that has not been
updated, keeps its binding. If that proof is lost, the command node
[repairs the link by itself](#repair-without-the-user) when the leaf says that
the bound proof has no mark and nothing there would end. In every other case the
user [repairs the link](#repair-a-machines-link). A holder of the leaf's gateway
bearer alone cannot replace a binding with its own attachment. It can still
detach that controller, or have the leaf release its proof as the repair does.
Either also clears the trusted key.

Portable workers keep their separate
[GitHub trust rules](portable-worker.md#github-access).

### Repair a machine's link

A connected leaf that is bound to a proof this command node no longer has works
in every other way, but refuses its logs. **Settings → Machines** then shows
**Repair link** in the machine's row and in its log view. The repair has the leaf
let go of the old proof and attaches again with the current one, without touching
the command node's own record of the machine. The name, routes, token, settings,
environments and the work followed there stay.

How the leaf lets go depends on its version:

- **A leaf with the `node-link-release` capability** takes `detach_controller`
  with `linkOnly`. It drops the bound proof and the trusted key
  (`releaseControllerLink`) and stays attached, so mail, queued ticket changes,
  ticket copies, file transfers and inherited settings are not interrupted. It
  changes nothing when the caller's proof is the bound one already, and answers
  `keyTrusted` when it trusts a key that the user has not agreed to end.
- **An older leaf** has to detach. Until it is attached again, one round trip
  later, it has no command node: a message a worker sends to its coordinator then
  goes to another attached command node, or is handled as on a machine without
  one, and a ticket change made there does not reach the command node. The
  command node cannot prevent that, so the user is always asked first.

`repair_node_link {nodeId, accepted?}` runs it (`nodes/node-link-repair.ts`):

1. It reads the leaf's diagnostics. An answer Settings can show means the link
   works: it answers `not-needed` and changes nothing. Any failure other than a
   link refusal, or an answer it cannot read, is an error that also changes
   nothing. A leaf without the read has to be updated.
2. It looks up what the repair would end there:
   - `remote-access-key` when the leaf's user trusts a controller key for this
     command node. Only a leaf that does not know `get_remote_access` counts as
     having none; an answer this version cannot read stops the repair.
   - On an older leaf, `ticket-changes` when ticket changes made there are still
     queued after a sync, or cannot be read, and always `work-in-transit`.

   A loss that is missing from `accepted` is answered with `confirm`, and nothing
   has changed. Settings names them, lets the user cancel, and afterwards says
   what to check or set up again: **Trust key** on that machine, or a fresh
   pairing code for a portable worker.
3. On an older leaf it collects waiting mail, holds ticket sync
   (`NodeTicketSync.hold`) and does steps 1 and 2 again, because the link may
   have reconnected, or someone there changed a ticket, meanwhile. The hold keeps
   a sync from spanning the detach, which would leave the leaf with an old cursor
   for copies it has released. A sync starts when the hold ends.
4. `NodeLink.rebind` sends `detach_controller` and `attach_controller` over the
   live route. It sends nothing when the connection is not the one that was
   checked (its epoch), and no attachment once the link was stopped, rerouted or
   forgotten. Forgetting the machine waits for a request already on its way. The
   heartbeat pauses. The connection and its SSH tunnel stay open. The link's
   epoch goes up, so inherited settings, a transferred GitHub login and the event
   streams are sent or opened again.
5. It reads the diagnostics again. A leaf that still refuses is reported: another
   client may be using its gateway token. So is an answer it cannot read.

A repair that stops after the first request drops the connection, and every
connect attaches. So do the heartbeat, when the leaf says this command node is
not attached, and the next start of the command node. Mail already queued is kept
per command node and survives a detach. File transfers pause and resume on an
older leaf. Shells open under a trusted key end.

The command node knows which leaves refuse from `linkAccepted` in the answer to
an attachment that carried a proof, and from a refused read
(`connection.linkRefused`). An answer that holds the setup part but withholds
the logs because of the link (`withheld.reason` is `link`) counts as refused
too, so a coordinator's read does not take the button away. A leaf that predates `linkAccepted` shows the button
after the first refused read. An older leaf is repaired with commands it already
has.

#### Repair without the user

Most refused links have nothing to decide about, so the command node repairs
those itself when it connects (`NodeLinkRepair.repairByItself`). It does so only
when all of this holds:

- The machine is connected and refused this command node's proof on this
  connection (`linkAccepted: false`).
- In the same answer it said that the proof it holds has no mark of a lasting
  one (`boundLinkStable: false`). A leaf that leaves the field out cannot say,
  and is left to the user. An answer that arrives after its connection ended, or
  after a repair on it, is ignored, so it cannot allow a repair on the next one.
- It has the `node-link-release` capability, so it stays attached and no ticket
  change, message or file transfer is at risk. An older leaf would have to detach.
- It trusts no key for this command node. Steps 1 and 2 above run as for the
  user, and any loss ends the attempt.

`detach_controller` then also carries `unmarkedOnly`. The leaf keeps a proof
that was marked as lasting since it answered, and a key that was trusted since,
in the same write that would release them.

A lasting proof that is not this command node's is never replaced this way. It
can mean that someone else holds the leaf's gateway token, and the user has to
see that the machine refuses its logs.

The command node looks once per connection. It asks a leaf to let go at most
once while its process runs and the machine stays registered, whether that
worked or not: a failed attempt drops the connection, so a try on every
connection would be a loop. If only the answer was lost, the next connection
attaches with the current proof, and that counts as repaired. So does a leaf that
took the proof but whose logs could then not be read for another reason than the
link (`link.auto-repair-unread` in the log). If the connection was lost during
that read, the next one decides. Nor can two command nodes take a binding from
each other in turns, because a repaired binding is a lasting one. After a
failure, or when a loss was found, **Repair link** is offered as before. A user
who presses it while an automatic repair runs waits for that one, and for the one
that a reconnect starts after it.

The command node writes `link.auto-repaired`, `link.auto-repair-held` or
`link.auto-repair-failed` to its log, with the machine's ID and no proof or
token. It keeps the time of a repair in the registry record
(`linkRepairedAt`) until a window takes it with
`take_node_link_repair_notice {nodeId}`. Only the first caller is answered
`taken: true`, and that window names the machine in a notice that stays until it
is closed (`LinkRepairedNotice`). If the machine refuses its link again by then,
the notice says that instead and points to Settings → Machines. A hidden window
does not ask, so the notice waits until the user looks at the app, also across a
restart of the command node. If the answer to that one call is lost, the notice
is not shown again.

**What an attacker gains.** The leaf's rules for a binding are unchanged.
`linkOnly` clears no more than the detach any holder of the gateway token can
already send, and ends the trusted key and its shells as that does.

| Who | Before | With the repair |
| --- | --- | --- |
| A client with only the leaf's gateway token | Cannot replace a binding. Can detach the controller, and then bind its own proof. | The same, with or without `linkOnly`. Attaching now also says whether its own proof is the bound one, which a diagnostics read already told it, and if not, whether the bound one is marked as lasting. That is new to it, but it is no digest and allows nothing. `unmarkedOnly` only makes a release do less. `repair_node_link` and `take_node_link_repair_notice` cross no link, grant or relay. |
| The same client, binding an unmarked proof of its own after a detach | The command node's logs were refused until the user repaired the link | The command node takes the binding back by itself, once. A second time, or with a proof marked as lasting, the user sees the refusal |
| The same client, racing the gap between the two requests | Could do the same after its own detach | Can bind first. The final read then fails and the user is told to change the token. |
| Another command node of the same leaf | Has its own binding | Its binding is not read or changed. |
| The coordinator, an agent, a workspace grant or a command relayed from another node | Cannot forget or add a machine | Cannot repair one, start an automatic repair or take its notice. The reason in the coordinator's answer names the button. |
| An administrator of the command node | Can forget and add the machine | Can repair it. The trusted key is dropped either way, and only the leaf's user trusts a key again. |

## Usage readings across nodes

The newest plan-usage reading of each agent login (provider, email and
organisation) is shared the same way: the command node dials out, collects each
connected node's newest readings (`collect_shared_usage_readings`), keeps the
newest per login centrally and sends each node the readings of the logins it
has (`apply_shared_usage_readings`). It runs on every connect and stream resync,
when a node announces a reading it took (`agent-usage-readings-changed`), when
the command node takes one, and every 60 s. Both commands run only over the
link of an attached command node and are never routed. Only usage figures,
reset times, the plan, the reading time and the machine that took it travel,
never a credential. A node whose collect fails (an unknown command included)
is reported as failed for that pass. The model
is in [agent-accounts.md](agent-accounts.md#shared-readings).

## Self-improvement across nodes

A self-improvement run on a command node reads each connected leaf as well as
itself. The command node dials out over its own link: it collects each
leaf's diagnostics bundle (`collect_self_improvement_diagnostics`) and its
unread conversation parts after read positions the command node keeps for it
(`collect_self_improvement_conversations`). Both commands only read, run only
over the link of an attached command node and are never routed. The command
node merges the signals, runs the model and files the tickets on its own
board. The summary lists each leaf it contacted, including failed attempts.
Offline leaves are left out of collection. Diagnostics verdicts remain pending
when an affected leaf cannot supply enough evidence. The model is in
[self-improvement.md](self-improvement.md#leaf-nodes).

## Projects on leaf nodes

- **Moving a checkout on its machine.** Repository settings groups copies
  by their Git remote and lists every real checkout of that remote on a
  machine, so two registrations of one repository are both shown. The section
  also renders in a window that holds only leaf scopes. The folder picker and
  move both run against the chosen machine's project ID. The owning backend
  checks for running work, file transfers and launch-base fetches, refuses a
  destination inside any environment's worktree or around a worktree folder,
  moves the checkout and repairs linked worktrees before publishing the new
  path. The project, project home and coordinator paths commit in one
  transaction; a notification failure after it never rolls the files back.
  Across disks the copy is verified, the original is moved aside and kept if
  any of its files changed afterwards, and rollback restores the original
  first and only reclaims a destination that is still its own copy. A journal
  under `project-moves/` in the data directory records each destructive step,
  and startup restores (or, if the commit landed, keeps) an interrupted move.
  Every linked worktree stays registered
  ([below](#worktrees-during-a-project-move)).
  The status read keeps the latest outcome under its request key, so a
  refusal because the location changed is shown, and a start whose reply was
  lost is matched with its job. For older nodes it reads the path with
  `get_project` and disables the move. The command node refreshes copy
  locations by node and project ID without putting paths in summaries.
- **Copying a project to another machine.** Any project's menu offers
  "Copy to Machine…" for every machine the command node controls, in either
  direction (command node to leaf, leaf to command node, leaf to leaf). The
  copy is a fresh clone of the project's Git remote at the target's default
  projects folder (configurable per machine; otherwise where most of its
  projects are, else `~/Projects`), plus the untracked and ignored files the
  user ticks. `.env` files and the project's files to copy are ticked;
  dependency and build output (`node_modules`, `.venv`, `target`, `dist`, …)
  is listed but never ticked, because it is installed on each machine. The
  safe repository settings (branches, port mappings, files to copy, agent
  overrides, the review test coverage mode) are copied too, and the ticked files can be added to the
  copy's files to copy. The source is never changed. The command node runs
  every copy (`nodes/node-project-copy.ts`): a background clone on the
  target, then a [file transfer](file-transfers.md) that never replaces a file
  the target already has, so running a failed copy again finishes it. Files of
  any size are copied; with an older machine, those over 64 MiB are left out
  and named.
  The location can be typed or browsed
  (`apps/web/src/components/federation/ProjectCopyLocation.tsx`). **Browse**
  opens the folder picker on the chosen machine at the location's parent,
  over a connection held only while browsing. The folder picked is the
  parent: the copy goes into a folder inside it named after the last part of
  the location shown, unless the picked folder already has that name and the
  machine reports it as one a clone can go straight into (the listing's
  `emptyDirectory`: not a link, and holding nothing at all). Copy waits while
  that is checked, and nothing is copied until the user confirms. Each machine keeps its
  own location, and a coordinator's suggested one applies only to the machine
  it named. A machine that already has the project keeps its folder. When a
  machine cannot be reached for browsing, the dialog says why and a typed
  path still works.
- A coordinator stores its approval requests on its own machine. Each client
  listens for `node-action-requests-changed` on its command node and every
  connected leaf, even when their workspaces are closed. It reads each
  pending list after subscribing and on resync, and identifies a request by
  both the machine and the request ID. A handover does not move the records.
  Reconnecting the original machine restores any pending requests.
  The admin client can route `list_node_action_requests`,
  `preview_agents_md_update` and `resolve_node_action_request` over the node
  link. Workspace grants cannot use these commands. The owner accepts one
  decision and announces the resulting change to all clients. The preview
  is classified as a read, so a lost reply is never recorded as an
  uncertain write.
- A disconnected machine keeps its last pending list in every client, so an
  open review and its edits survive the outage; only a machine removed from
  the fleet takes its requests out of the queue. A request also leaves every
  client's queue at its own deadline (`expiresAt`), connected or not: the owner
  expires it only when it is next asked and announces nothing, so the client
  keeps the time and then reads the owner's list again. Each row is checked on its
  own (`apps/web/src/lib/portal/action-request-rows.ts`): a kind the client
  does not know, or a record its review cannot render, is announced and never
  offered for approval, while the other requests stay reviewable. The
  approval dialog, its watcher and these row checks load just after first
  paint, off the startup path; if they fail to load, a notice asks for a
  reload. A review's
  code loads on demand inside a lazy boundary; when it fails to load, the
  request stays pending with Retry, Reload and Reject.
- A request can name a machine its owner no longer reaches, for example
  after a handover turned the former command node into a leaf (a leaf opens
  no outbound link). The owner checks the route before an approval consumes
  the request (`NodeActionRequests`, `unavailable`), refuses it with
  `route-unavailable` and lists the reason as `approvalUnavailable`; the
  client offers only a rejection.
- Every pending deletion, single or batch, from every connected machine shares
  one popup (`DeletionRequestsDialog`), whatever order the requests arrived in.
  Other kinds keep their own popups, and deletions waiting behind one are still
  shown together.
  - Each environment is listed once with its project, machine and warnings,
    even when two requests name it. If one of them carries no preview, the row
    says "Status unknown" beside whatever the others read.
  - The tick box covers what was listed when it was ticked. A request that
    arrives later joins the list and clears it, as does one that could not be
    approved then and now can, so nothing is deleted that the user had not
    seen. One press then approves every listed request on the
    machine that holds it.
  - A request with an `approvalUnavailable` reason, or whose environments could
    all not be verified, is listed apart and can only be rejected. One that
    names an environment already listed points at that row. Cancel rejects
    every listed request, those included.
  - The window sends one approval at a time for each machine
    (`apps/web/src/lib/portal/deletion-requests.ts`), and machines take turns.
    Approvals and the reads that follow a deletion have at most two HTTP
    requests open together (`deletion-slots.ts`), because more would use up a
    plain-HTTP browser's connections
    ([budget](remote-gateway.md#browser-connection-capacity)). With `detach`,
    the owner answers a deletion that takes longer than five seconds while the
    request is still `approved`. The approval's turn ends there, so the next
    request for the same machine is sent. The window then reads that one request
    (`list_node_action_requests` with `requestId`) on each
    `node-action-requests-changed` event, and every ten seconds without one,
    until it has its outcome. It does the same when the approval's own answer
    was lost, also while the owner cannot be read at first. An older owner
    ignores `detach` and answers at the end.
  - Requests that would delete the same environment follow each other: the later
    one finds it gone. One with a preview goes first. If its owner refuses it,
    the one without a preview is not sent and stays pending. One message follows the whole press. While a
    machine is still deleting, it says so with the step reported there, beside
    the results already known, and then it changes to the result and names each
    environment that was not deleted, with the reason.
- Batch deletions (`delete-environments`) check routes per target, so losing one
  route does not block the rest. This distinct kind keeps clients that cannot
  show the batch details from offering approval. The owner looks up each
  worker in its copy of the coordinator's project and stores the preview.
  It cannot delete a worker it could not verify for review, even after a
  reconnect. On approval it checks the machine, project and worker again and
  calls `delete_environment` directly or through the normal node link. It
  reads the warnings again too, and refuses a target with a warning the
  stored preview did not show. A deletion is sent once. When its reply is lost, which
  includes any that takes longer than the link's 60 seconds, the owner of the
  request asks the machine by reading until the deletion has ended
  ([how](environment-deletion.md#following-a-deletion-on-another-machine)).
  Each machine deletes up to four environments at once, counted over all
  approved requests (`nodes/deletion-turns.ts`), and waits for no other
  machine. One that is out of reach gives its turn back. Progress is saved
  before and after each write and while one
  is awaited, and the request stays `approved` meanwhile. After a restart the
  kept outcomes stay (an unknown one that was already given up is marked
  `ended`), a write in flight is asked about, the rest is
  `not-attempted`, and nothing is sent again. The request is `executed` only
  when every environment is gone. A node that is stopping sends no further
  deletion, saves nothing more and mails nothing; the next start goes on. A
  single deletion resumes the same way, and a request of that kind that names
  several environments runs them as a batch does. One mail lists all outcomes,
  after the last one is known. The end is saved together with the note that its
  mail is owed (`mailPendingSince`). A mail that could not be delivered is tried
  again for a day, with the other interrupted requests. An approval counts once
  it is saved: when the save fails, the request stays pending and nothing is
  sent. A single deletion keeps its original route check. The
  owner stores the same preview for it, and on approval refuses a project, a name
  or a warning the preview did not show. A single deletion the owner could not
  read, or one stored by an older release, has no preview: its status is shown as
  unknown and there is nothing to compare on approval. One whose environment has
  already gone settles as `stale`.
- A coordinator never creates a project on a leaf without asking.
  `request_project_on_node` (with an optional location and suggested files)
  creates a request the user reviews in the same copy dialog, where the
  location and files are settled before approving; the outcome wakes the
  coordinator. `request_root_changes` uses the same request flow (kind
  `apply-root-changes`) for a worker on the coordinator's own node or, with
  `nodeId`, on a leaf: the coordinator keeps the request on its own node,
  builds the patch from its checkout after approval, and
  only that patch (at most 16 MiB) crosses the link to the leaf's
  `apply_controller_root_patch`; see
  [coordinator.md](coordinator.md#worker-surfaces). So does
  `propose_agents_md_update` (kind `update-agents-md`): the request and its
  review belong to the coordinator's node, and with `nodeId` the section is read and
  the pull request opened, and merged when the user approved that, on the leaf
  that owns that copy (`read_project_agents_md_section`,
  `open_project_agents_md_pr`, `merge_project_agents_md_pr`, routed); see
  [coordinator.md](coordinator.md#saving-decisions-to-agentsmd). So does
  `answer_worker_question` (kind `answer-worker-question`): the request stays
  on the coordinator's node, and with `nodeId` the question is read from the leaf's
  worker tab and the approved answer sent through
  `answer_controller_worker_question`, a node-link-only command; see
  [coordinator.md](coordinator.md#worker-surfaces). A plan needs no request: the
  command node checks who started the work, then sends the decision through
  `answer_controller_worker_plan`, node-link-only too, to a node with the
  `coordinator-worker-plans` capability; see
  [coordinator.md](coordinator.md#reading-and-answering-a-workers-plan).
- Creating an environment on a leaf follows the same rules as creating a
  local environment today: a worktree (or container) is made from the
  project, then the project's `.env` files and other files selected in the
  project's settings are copied into it from the project root.
- On a leaf, those files come from the leaf's copy of the project root.
  Where the leaf's project has none (for example a project newly added from
  its git remote), they are copied from the command node's project root as
  part of environment setup, using the same per-project file selection.
- If both have a selected file, **the leaf's copy wins**.
- Setup commands a branch changes need approval on the machine that runs
  them; the approval panel can record it on every machine with the project
  ([setup-approval.md](setup-approval.md#several-machines)).
- File contents are never written to logs, receipts or transcripts.

### Worktrees during a project move

A `git worktree prune` deletes Git's record of a worktree (its index, HEAD and refs)
when the record looks dead. Orkestrator prunes when it deletes an environment, and
since Git 2.5x the maintenance that any `git fetch` starts prunes in the background.
Beside a move of the project folder, a prune could do that to a healthy environment:

| Step of the move | Can a prune remove a worktree's record? |
| --- | --- |
| Copying to another disk, and before the folder moves | No |
| The instant the project folder is renamed | Yes, even a locked one: prune looks for the record at its absolute path, which has just gone, and deletes it by a path relative to its working directory, which moved along |
| Folder moved, record not yet repaired | Only with relative links (`worktree.useRelativePaths`), which then point nowhere |
| `git worktree repair` writes the record | Yes: Git empties the `gitdir` file before it writes the path |
| Record repaired, new path being published | No |
| Undoing the move, or recovering it after a crash | As for the move itself: the same rename and repair |

Those are the answers for a move that renames the folder. A prune can also be
suspended between finding a record dead and deleting it, for longer than the move
takes, so nothing done after the rename can make up for it. Worktrees inside the
project folder are not affected: such a move is refused.

A project move therefore never renames the project folder
(`environments/project-move-transfer.ts`). It moves what is in it to a new folder,
which then gets the new name:

- The old folder stays where it is until the new path is published. In it stays a stub
  of each worktree's record, with the two files prune decides by: `gitdir`, which names
  the worktree, and Git's own lock. As long as the folder is there, a prune finds a
  valid, locked record, so it does not decide to delete one, and no late deletion can hit
  a move that was undone. Undoing moves the contents back.
- After publication the live records are in a folder that no earlier process has as its
  working directory. What is left of the old folder is removed, as is what is left of the
  new one after an undone move ([below](#removing-the-emptied-records)). A file that
  something has written there meanwhile is kept, and the move reports it.
- Each move gives the records new names, `<name>-moved-<random>`, and undoing it the
  former ones. Only the folder in `.git/worktrees/` is called that: worktree folders,
  branches and what `git worktree list` shows stay as they are. The journal has both
  names. A move whose journal would be too large for recovery to read (more than about
  2,000 records with very long names) is refused before it touches anything.
- A former name stays reserved in the checkout, as a folder in `.git/worktrees/` with
  nothing but a lock. A new worktree of that name gets Git's next one, `<name>1`. Git
  neither lists nor prunes a reservation. Names of more than 250 bytes are not reserved,
  because Git could then not add a worktree of that name at all.
- A worktree that is added to the new place before an undone move ends is kept. Its record
  gets a name of its own, which each attempt to undo that move works out again.
- A record that is a link, or whose `gitdir` file is one, stops the move: writing there
  would change a file outside the checkout.
- Moving the contents is one rename per entry and copies no project files. Across
  disks, also for a mounted folder inside the project, the move is a verified copy, and
  the original is set aside the same way. A process that still has the old folder as its
  working directory does not follow the move, as with a copy. The new folder has the
  permissions of the old one, but not its extended attributes or access control list.

`environments/project-move-guard.ts` sets Git's lock (`.git/worktrees/<name>/locked`),
which prune respects, on every linked worktree, also those that are no environment. It
protects the records at the new place until they are repaired:

- The reason names the project and a random id of this move, which the journal keeps. A
  lock is taken away only when it has that id. One that somebody else has set is left as
  it is, during the move and afterwards.
- A lock appears together with its reason, so a crash leaves none that nobody can place.

The journal is written before the first lock, so a start after a crash finds the locks
and wherever the contents are. Recovery puts the contents back (or, if the commit landed,
leaves them), repairs the records, and only then takes the locks away. The journal stays
until all of that is done, also when the new disk is offline or one lock could not be
removed, and the next start tries again. Another move of the project finishes the earlier
one first. Deleting an environment also takes away the lock a project move left on its
worktree. Moving a single environment is protected separately
([disk-usage.md](../development/disk-usage.md)).

#### Removing the emptied records

A prune that was started before the move can still be at work in the old folder when what
is left there is to be removed, and can be suspended anywhere in its work. It opens
`.git/worktrees`, reads the names, looks at each record, and closes the folder only after
it has judged and perhaps deleted the last one. So a prune that does not have the folder
open cannot decide about a record any more
(`environments/project-move-readers.ts`):

- **New prunes are kept out.** `.git/worktrees` loses the permission to be read. A prune
  that comes now cannot open it and ends without a report. One that is already at work
  still finds every record complete and locked, because searching the folder stays allowed.
- **Running ones are waited for.** The move looks for Git processes that have the folder
  open, with `/proc` on Linux and `lsof` on macOS, until there is none. That takes a
  fraction of a second, unless something suspends the prune.
  On a busy Mac `lsof` sometimes fails for a moment. That answers nothing, so the move
  looks again: it goes on only after two looks in a row that worked and found no process.
- **Then `worktrees` leaves in one rename** and is deleted as
  `.git/orkestrator-emptied-worktrees-<move id>`, where Git does not look. When something
  else was written to a record, all of them stay where they are, locked. One that it was
  written to after the rename stays as well, with its lock.

So no prune reports or deletes a leftover record. The records of a whole copy that is
deleted, after an undone move across disks or as the backup of a finished one, leave the
same way first.

The wait for the records of a backup can take seconds. So the backup is checked for changes
once more after it, however it ended. When a file in it has changed meanwhile, the backup is
kept with its records in their place, and the user is told, as when it had changed before.

**When a prune does not end within ten seconds**, or `lsof` still fails then, the
leftovers stay, whole, locked and readable. The move itself is finished or undone all
the same, and the project can be used. The user is told that the rest is done at the
next start, and the journal says that only that is left (`committed` or `undone`).
Another move of the project, also one back to that folder, finishes it first, and is
refused for as long as Git is still reading there.

The ten seconds are for the whole move: a copy across disks has two folders to clean up,
which share them. No look is repeated after that, and a repeated `lsof` is stopped at the
end of them. A folder whose turn comes later is still looked at, for at most five seconds a
look, and goes when two looks in a row find nobody.

**The backup of a finished copy is the exception to the next start.** When only its
records cannot be removed, and no file in it has changed, it stays, whole and with its
locks, and the message names its place. The journal is cleared, and Orkestrator does not
try again: the user deletes the backup. When something else is left to do as well, the
next start does that, takes this move's locks off the backup and keeps it. It could no
longer tell whether a file there has changed since the copy.

**What this cannot see** is a prune of another user or one on another machine that shares
the disk, and the permission does not stop one that runs as root. Such a prune can find a
record gone and then reports `not a valid directory` or `gitdir file does not exist`. The
new and the reserved names are for that case: when the project has returned to the same
path, a late deletion there hits a name that no record has any more, or the reservation of
that name. The first one uses up the reservation, so a second could delete a worktree that
was added under that name since. The same holds for names of more than 250 bytes, and for
a name whose worktree was deleted after an undone move, when the project moves to the
refused path later.

The removal deletes only what a move leaves there. It never follows a link, and the random
id of the move in the folder's name keeps it from taking anything else for its own.

A backend that stops during the removal finishes it at the next start.

### Comparing and updating project files across leaves

Coordinators get project-level tools for the project's `.env` and other
selected files across every node that has the project:

- **Compare:** for each node, which selected files exist and how they differ
  from the command node's copy — files missing or extra, and for `.env`
  files the keys added, removed or changed. Values are shown as "differs" or
  "same" (compared by fingerprint), not as plain text, so secrets do not
  enter the coordinator's model context or transcripts.
- **Update:** push the command node's version of chosen files (or chosen
  keys) to some or all nodes in one action. Content is copied node to node
  by the file-transfer framework without passing through the model, and the
  user approves the update, which lists the nodes and files.

### How files move between nodes

Every copy between two machines is a transfer of the file-transfer engine:
any size, directly between the two machines where one can reach the other, and
resumed after a break ([file-transfers.md](file-transfers.md)). Callers use
`NodeFileTransfer` (`nodes/node-file-transfer.ts`).

The rest of this section is the older method, which that class still uses when
either machine does not advertise the `node-transfers` capability. The command
node moves every file through itself, up to 64 MiB a file and 256 MiB and
1,000 files a transfer. A larger file or a folder is refused with the machine
to update.

- **Small files go in batches.** `read_node_files` and `write_node_files`
  (`nodes/node-file-batch.ts`) carry up to 200 files and 4 MiB per call, so a
  copy of many small files costs a few round trips, not five per file. Each
  file still gets the single-file path's own scope, path, hash and publication
  checks and its own result, so one failure does not hide which files landed.
  The next batch is read while the last one is written.
- **A file already there costs no content.** A transfer that keeps existing
  files (a project copy) asks the destination which of the next 200 paths it
  has (`check_node_files`, sizes only) before reading any, and reads the
  missing ones, so running a failed copy again moves only what is missing. The
  write still leaves alone a file that appeared since. Skipped files take
  nothing of the 256 MiB bound.
- **Large files go in 4 MiB chunks**, reading one chunk ahead of the write.
- **A guarded write stays per file:** one that names the destination's expected
  SHA-256 (file sync) is never batched.
- **An older node** answers `unknown-command` to a batch command, before
  anything ran there. The transfer then uses the per-file commands with that
  node. Either end may be old.
- **A lost answer to a batch write** is reported as `commit-outcome-unknown`
  and never repeated: some of its files may be in place.

One host with a simulated link, 2026-12-22 (100 source files, 1.7 MB; one
32 MiB file). A run between two real machines has not been measured:

| Leaf to leaf | 30 ms, 100 Mbit/s before / after | 80 ms, 50 Mbit/s before / after |
| --- | --- | --- |
| 100 small files | 18.2 s / 0.29 s | not measured (50 files: 22.3 s) / 0.54 s |
| 100 small files from the command node | 11.4 s / 0.29 s | 26.3 s / 0.38 s |
| 32 MiB, incompressible | 6.5 s / 4.8 s | 13.1 s / 7.8 s |
| 32 MiB of source text | 3.1 s / 2.0 s | 6.0 s / 4.1 s |

### Syncing a file across machines

The All Files browser offers **Sync across machines…** on a file's menu
(never on a folder) when the window's command node has at least one other
machine attached, and the panel shows an environment's local workspace or a
project's own checkout. Running container workspaces use the scoped container
reader and can serve as sources. It copies that one file to the same relative path in other
machines' copies of the same project. The command node runs every step,
whichever machines the file and its targets are on
(`nodes/node-file-sync.ts`, `@orkestrator/protocol/file-sync`):

- **Machines** (`get_file_sync_machines`): every machine except the file's
  own, the command node included. Copies are matched by repository identity,
  as for project-file comparison. A machine that is not connected, has no
  copy of the project, or runs an Orkestrator that does not advertise the
  `node-file-sync` capability is listed with the reason ("Update Orkestrator
  on … to sync files to it") and cannot be ticked.
- **Comparison** (`compare_file_across_machines`, per ticked machine): the
  command node reads both files through the node file commands, counts lines
  (`countRawLineChanges`, the same raw-lines count as the Changes tab) and
  keeps nothing. The dialog shows `+added −removed`, "New file (+N)" when the
  machine has none, "Same" (skipped by a sync), or "Differs" without counts
  when either file is binary or over 1 MiB. When counting reaches its budget,
  the text preview remains available. Each answer carries an opaque fingerprint
  that binds the contents or absence to the machine, scope, and path under a key that never leaves the
  command node's process, never the hash itself.
- **Preview** (`read_file_sync_diff`): clicking the counts opens a read-only
  Monaco diff of that machine's copy against the file. The preview verifies
  both fingerprints and requires a new comparison when either version changed. This is the only
  command that returns content, and only to the user's own window.
- **Sync** (`sync_file_to_machines`): after a confirmation ("You're about to
  overwrite N files on M machines and create the file on K machines"), the
  file is copied by the node file transfer to each ticked machine that
  differs, and machines marked Same are checked again. Each target is written only while it still has the fingerprint
  the user saw: the command node checks it first, then the destination
  itself checks the expected SHA-256 at `begin_node_file_write` and again at
  commit (`expectedSha256`, sent only to `node-file-sync` machines, because
  an older node would ignore it and overwrite). A target or source that
  changed is reported as "changed since it was compared" and left alone,
  and the dialog offers to compare again. Each target verifies the approved
  source hash. A lost commit reply is shown as unconfirmed and can be reconciled
  by comparing again. The dialog keeps completed rows out of retry selection.
- Writes land only under the target's project root: the destination's
  `NodeFiles` refuses absolute paths, `..`, `.git` and any path whose real
  location leaves the root, and never replaces a symbolic link. Guarded uploads
  stage and publish through the same directory handle on Linux and macOS.
  Overwrites preserve ordinary target permission bits. New files are owner-only
  and gain owner execute permission when the source is executable. Node-file
  commits serialize by destination inside the backend. An independent process
  can still edit a file between the final check and rename. File content
  is never logged or put in an error, receipt or result; the log event
  `file-sync.finished` carries outcome counts only.

## Security

- Leaf credentials live only on the command node's backend, in its
  sensitive store (0600, secure-delete database). Clients never receive
  them.
- A command node has **full control** of its leaves to begin with.
  Finer-grained permissions (for example read-only access) are a later
  addition.
- Data-plane grants for direct streams are short-lived, revocable and
  never the leaf's gateway token, and they cannot be used for
  administration (token rotation, attachment, grants, registry, the
  machine's global settings and credentials, rollout switches, desktop
  connections, installation-wide Docker limits and cleanup, host updates).
  The operator `public_action` entrypoint is refused in full: workspace
  renderers use the workspace commands, while public actions can also retry
  operations and dispatch to other nodes under operator authority. Grants do
  run the workspace: agent chat, terminals, previews, files, repository settings and
  the project boards. Grants and the relay run an **allow-list**: exactly
  the commands whose definition declares `access: "workspace"`
  (`admitsWorkspaceCommand`, `nodes/workspace-grant-scope.ts`; plan item
  7012). `admin` and `internal` commands, a command without a definition and
  an unknown name are refused (403), and a backend that cannot report a
  command's access refuses every command, so the list fails closed: a new
  command is refused through a grant until its definition says otherwise
  ([version-compatibility.md](version-compatibility.md#domain-contracts)).
  The relay applies the command node's own list, so a command a newer leaf
  added is refused through the relay (not through a direct grant, which the
  leaf checks) until the command node knows it. A refusal is not logged.
  (A debug-only cross-check against the old deny-lists ran for one release
  and was removed on 2026-11-10.) Settings reaches another machine's settings through
  `invoke_on_node` instead, which routes everything but
  `NODE_ROUTING_EXCLUDED_COMMANDS` (`nodes/node-routing.ts`). The
  first version is a workspace grant: one leaf, one controller and one client
  session. Narrowing to one environment and one stream (one terminal
  session, one preview, one download) is a later hardening.
- Leaves still enforce their own approval and execution policies.
- Closing a connection, hiding a node, detaching or forgetting a node never
  stops remote work. Unknown outcomes after a lost connection are recorded
  against the owning node and never resubmitted automatically. A deletion is
  followed to its end by reading instead
  ([environment-deletion.md](environment-deletion.md#following-a-deletion-on-another-machine)).

## What carries over from the current branch

The client-side federation already on this branch is reworked into the
command node:

- **Reused as is:** node identities and references (`packages/protocol`
  `federation.ts`), machine profile and colours, the authenticated hello and
  endpoint roles, the loopback client gateway, outcome-unknown semantics,
  the colour dot and sidebar components, and the aggregation projections.
- **Moved into the command node backend:** the machine registry and route
  catalogue (today the desktop device catalogue), route verification,
  fallback and epochs (today `ConnectionManager`), the OpenSSH tunnel
  supervisor (today in Electron main), and the per-node read model (today
  renderer `BackendRuntime`s).
- **Reworked:** machine panels (a workspace bound to one leaf, talking to it
  directly) became a leaf's workspace in the window's central region, on the
  leaf's node scope: opening a leaf environment shows the leaf's workspace
  there while the window stays on its command node (see
  [Opening an environment on another node](#opening-an-environment-on-another-node)).
  It is authorised by scoped grants from the command node instead of
  credentials the client holds, and falls back to a relay through the command
  node when the leaf is unreachable. (History: for a while the whole window
  moved to the leaf and reloaded; that was replaced by workspace realms,
  separate documents per node, and those by node scopes in the window's own
  tree, plan items 6001-6003.)
- **Removed:** renderer-side multi-backend runtimes and registry, the
  client-owned machine catalogue (clients keep only their list of targets),
  and clients holding other nodes' gateway tokens.

## Delivery outline

Built in milestones with tested commits on one branch, reviewed as one PR.

1. **Registry, attachment and leaf mode** in the backend: node registry and
   routes (HTTPS and SSH from the backend), hello verification and
   fallback, attachment records on leaves, leaf mode, two-level rule,
   migration of saved desktop connections into the local registry.
2. **Portal:** aggregated read model and node-qualified command routing in
   the command node; one sidebar served to every client; leaf workspaces
   opened directly from the client with scoped grants and relay fallback;
   connection path in the info panel. Removal of the client-side
   federation runtime and catalogue.
3. **Cross-node coordinators:** environment placement (a named node, else its own unless load or OS says otherwise),
   messages to and from leaf agents with routing to the right command node,
   direct read access to leaf transcripts and state, deletion only on user
   request with confirmation.
4. **Files:** file-transfer framework, project creation on leaves with
   approval, environment file copying from the leaf's or the command node's
   project root, and `.env`/selected-file compare and update across leaves.

## Decided

| Topic | Decision |
| --- | --- |
| Leaf with several command nodes | Allowed. The leaf tracks attachments and the most recent contact and routes single-destination updates accordingly. Direct connection to a leaf stays possible. |
| What makes a command node | Having subordinate nodes registered. A setting exposes registration; the desktop always has it. |
| Agent chat | Direct between client and leaf; the command node can read it. Coordinator and agent communicate by message, or the coordinator reads the agent's transcript directly. |
| Fallback | Relaying through the command node is acceptable when the client cannot reach the leaf; the info panel shows the path in use. |
| Selected files on both | The leaf's copy wins; coordinators can compare and update project files across leaves. |
| Command node in leaf mode | Coordinators know they are in leaf mode and lose cross-node tools except mail to the command node's coordinator; their conversations stay accessible behind a warning. |
| Leaf permissions | Full control first; permissions later. |
| Deleting environments | Only on the user's request, which may come through coordinator chat, always with an explicit confirmation. |
| Files for leaf environments | Same as local environments: worktree or container, then `.env` and selected files copied from the project root (the leaf's, else the command node's). |
| Hierarchy | Two levels only. A command node attached to another becomes a leaf (leaf mode). |
| Dial direction | The command node dials out to its leaves. |
| Projects on leaves | Created only with user approval and an explicit location. |
| Existing saved desktop connections | On upgrade they are attached as leaves of the desktop's local command node. A saved machine that commands its own leaves switches to leaf mode when attached. |
| `.env` values for coordinators | Fingerprint-level differences only by default; plain text only on an explicit user request in that conversation. |
| Leaf origins | Attaching registers the command node's portal origin on the leaf, so clients can reach the leaf directly with scoped grants. |

## Open decisions

None at present.
