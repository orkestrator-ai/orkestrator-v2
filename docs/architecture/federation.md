# Federated multi-machine client

Status: **Living, for the client side of multi-machine Orkestrator.** The
multi-machine architecture is [command-nodes.md](command-nodes.md): clients
connect to one command node, which keeps the registry of leaf nodes in its
backend, aggregates them, routes commands and runs cross-node coordinators.
This file describes what the client keeps of the earlier client-side
federation (identities, the hello, machine profiles and colours, the desktop's
connections and routes, the sidebar) and how one window shows every node: one
renderer per window holding a **node scope** per node it works with, inside
one window scope.

> **History.** The client-side federation first held one runtime per machine
> in the renderer and showed machines side by side in panels. That was
> reworked into the command node: the registry, routes, SSH tunnels and
> per-machine read model moved into the command node's backend, and a
> desktop's saved machines are imported once into its command node's registry
> (`importSavedMachinesOnce`; see
> [command-nodes-handoff.md](../development/command-nodes-handoff.md)).
> Another node's workspace was then shown as a **workspace realm**, a separate
> copy of the client per node (a child view on the desktop, a same-origin
> frame in a browser or the iOS app). Realms are retired: since plan items
> 6001-6003 (2026-11-07) every node's workspace renders in the window's own
> tree, on its own node scope, and the realm code, its window-to-realm
> protocol and the desktop realm partitions are deleted. The design and its
> reasoning were in the unified federation report, retired with its plan on
> 2026-12-09 (`git show 57152c1e1:docs/reports/unified-federation.md`).
> Do not extend the client-side runtime design; build on command-nodes.md.

Other references: SSH operator setup in
[ssh-routes.md](../development/ssh-routes.md), upgrade and rollback in
[federation-migration.md](../development/federation-migration.md), synthetic
measurements in
[federation-benchmarks.md](../development/federation-benchmarks.md), the
store recipe in [node-scopes.md](../development/node-scopes.md).

What exists today: one desktop window, or one hosted browser page, shows
projects and environments from several Orkestrator backends ("machines").
Each environment row starts with a coloured dot naming its machine. A
machine can be reached over HTTPS/Tailscale, over an OpenSSH tunnel, or both.

## Properties that carry over to command nodes

- A slow, offline or incompatible machine never blocks another.
- Each backend stays authoritative for its projects, environments, agents,
  workflows, approvals, files and Git. Hiding a machine, changing the
  filter, closing a panel or forgetting a machine never stops remote work.
- SSH carries the existing authenticated client API. It is not a second
  execution path, and gateway authentication still applies on top of it.

The transitional code below connects to every machine from the client and
keeps per-project coordinators inside their own backend. Under
command-nodes.md, connections move to the command node and coordinators on
command nodes span all connected nodes.

## Ownership

| Concern | Owner | Client role |
| --- | --- | --- |
| Projects, environments, agents, workflows, approvals, files | Owning backend | Render summaries; send explicit commands to the owner |
| Machine name, colour token, profile revision | That backend (`backend-profile` store) | Cache and display; edit with compare-and-swap |
| Saved machines, routes, SSH settings, encrypted tokens | Desktop native catalogue (the hosted browser keeps none) | The renderer sees safe summaries only |
| SSH processes, host-key trust, prompts | Desktop main process (`apps/desktop/electron/ssh/`) | React never spawns SSH or builds argv |
| Machine filter, collapsed sections, recently used | Client presentation (`machineViewStore`) | Persisted locally, by machine identity |
| The sort menu's choices: sorting, project order, activity order, environment ordering, sidebar view | Command node (`sidebar-view-settings` store) | Mirrored in `uiChromeStore` and `machineViewStore` ([Sort menu choices](#sort-menu-choices)) |
| Environment-local tabs and layouts | Owning backend (unchanged) | Rendered in the window's tree, on that machine's node scope |

## Components

| Layer | Module | Responsibility |
| --- | --- | --- |
| Protocol | `packages/protocol/src/federation.ts` | `BackendId`, `RouteId`, composite refs, structured keys, resource links |
| Protocol | `packages/protocol/src/backend-profile.ts` | Profile, palette, default colour, hello contract and parser |
| Protocol | `packages/protocol/src/device-catalogue.ts` | Catalogue v2 schema, validators, v1 migration, v1 down-projection |
| Protocol | `packages/protocol/src/connections.ts` | Renderer-safe `ConnectionSummary` fields, transport/identity vocabulary |
| Backend | `apps/backend/src/gateway-auth.ts`, `gateway-lifecycle.ts` | `GET /__orkestrator/hello`, loopback client listener |
| Backend | `core/storage/preview-services.ts`, `core/commands/registry-backend-profile.ts` | Profile store and commands |
| Desktop | `electron/connection-manager.ts` (+ `connection-*.ts`, `backend-hello.ts`) | Catalogue, bindings, observations, routes, handover |
| Desktop | `electron/connection-catalogue-store.ts` | Native catalogue file, backup, v1 snapshot |
| Desktop | `electron/ssh/*` | OpenSSH tunnel supervisor |
| Desktop | `electron/federation-ipc.ts`, `ssh-prompt-broker.ts` | IPC, per-node relayed listens, askpass prompts |
| Desktop | `electron/node-scopes.ts`, `node-ipc.ts`, `node-previews.ts`, `node-workspaces.ts` | A window's node scopes: their workspace grants, node-addressed IPC and per-node previews |
| Desktop | `electron/realm-partition-cleanup.ts` | Startup removal of the retired realms' `persist:orkestrator-realm-*` partitions (plan item 6003) |
| Renderer | `apps/web/src/lib/node-scope/*` | `WindowScope`, `NodeScope`, node clients (browser registry, desktop node IPC), tiers and budgets, scoped stores, services and snapshots |
| Renderer | `apps/web/src/lib/portal/*` | The command scope's portal APIs: summaries, `invoke_on_node`, outcomes, node workspace grants |
| Renderer | `apps/web/src/lib/federation/*` | Aggregation, sidebar layout, relayed node events, in-tree scope holds, window grouping and attention, workspace requests, explicit-owner actions |
| Renderer | `apps/web/src/components/federation/*` | Provider, machine views, filter, dots, rows, sections, the central region and a node's in-tree workspace, snapshot preview, effects |
| Renderer | `apps/web/src/components/settings/machines/*` | Machines settings: list, settings, updates, SSH dialog, device toggles |

`.oxlintrc.json` forbids `@/lib/native/backend`, `@/lib/backend`,
`@/lib/native/events` and `@/lib/native/authoritative-events` imports under
`apps/web/src/lib/federation/**` and `apps/web/src/components/federation/**`.
Multi-machine views reach other nodes through the command scope's portal
APIs (`lib/portal`), which the command node routes, or through a node's own
scope. Elsewhere in the renderer, too, a transport is reached from a scope;
shrink-only source guards hold what is left
([linting.md](../development/linting.md#transports-only-through-a-scope)).

## Identities

| Identity | Source | Lifetime | Used for |
| --- | --- | --- | --- |
| **Backend ID** | `installationId` from the hello. It is the `instanceId` of the backend's `backend-identity` store, the same value as `installationId` in `backend-instance.json`. | One installation and data directory | Machine identity, route merging, storage namespaces, `ProjectRef`/`EnvironmentRef` |
| **Generation** | Hello `generation` (the storage resource generation) | One backend process | Deciding whether an event-stream replay cursor survives a route change |
| **Route ID** | `https-…` / `ssh-…` (`connection-records.ts`); migrated routes are `https-<v1 id>` | One saved route | Route order, quarantine, session tokens, tunnel leases |
| **Connection epoch** | Desktop: `ConnectionManager.nextEpoch` (Local is always `0`). Browser: incremented per event-stream reconnect. | Client process | Fencing late reads and events after a reconnect, retarget or token change |

A machine with no verified identity gets `provisional:<catalogue entry id>`
(`provisionalBackendId`). Provisional entries are never merged and never fail
over to another route. An address, host name, display name, colour or
forwarded port is never an identity.

Keys are structured JSON, never delimiter-joined: `environmentKey(ref)` is
`["<backendId>","environment","<id>"]`. React keys, aggregation, attention
toasts and links all use these keys. The wire protocol to one backend still
carries ordinary local IDs. The client picks the connection first.

## Hello handshake

`GET /__orkestrator/hello` (`BACKEND_HELLO_PATH`) sits behind normal gateway
authentication on every listener. A missing token gets `401`; any method other
than GET gets `405`. The response (`parseBackendHello`) contains:

- `schemaVersion: 1`, `installationId`, `generation`, `appVersion`
- `clientApi: { minVersion, maxVersion }`. The client requires
  `CLIENT_API_VERSION` (1) to fall inside that range.
- `capabilities`: name to version, at most 64 entries
  (`BACKEND_CAPABILITIES`). The backend sends `backend-profile` and
  `summary-reads`, `loopback-client-gateway` while that listener is serving,
  and, in node mode, the node capabilities (`node-attachment`,
  `public-action-relay`, `node-mail-steer`, `node-coordinator-mail`, `node-coordinator-build-origin`,
  `node-coordinator-build-ticket`, `coordinator-notices`, `node-mail-attachments`, `node-mail-return`,
  `ticket-sync`, `node-file-sync`). Only backend-to-backend code (a command node about its
  leaves) acts on them; the desktop only lists their names in its connection
  summaries, and the renderer parses the hello only to check a node's
  identity and `endpointRole` (`openLeafWorkspace`).
- `nodeMode`: `standalone`, `command` or `leaf`, when the backend has one.
- `profile`: the canonical machine profile.
- `endpointRole`: `control` on the loopback control listener, otherwise
  `client`.
- `authorizationScopeId`: defined in the contract but never sent today.
- `buildCommit`: optional. The commit this backend was built from, sent only
  when the build has one ([releasing.md](../development/releasing.md#build-commit)).
  A value that does not match `/^[0-9a-f]{7,40}$/` is dropped and the hello
  still parses.
- `domains`: contract domain name to the version range `{ min, max }` this
  backend accepts ([Domain contracts](version-compatibility.md#domain-contracts)),
  from the command registry's defined commands (`CommandRegistry.helloDomains`).
  Always sent, empty while no domain has a defined command. It is a top-level
  field, never a capability, and `schemaVersion` stays 1. The parser keeps
  unknown names and accepts at most 64 entries, names in the capability
  pattern and integers `0 <= min <= max <= 1000`. Anything else drops the
  whole field (logged as `contract hello.domains-malformed` with a `reason`
  only) and the hello still parses. A hello without `domains` is a
  pre-contract backend (`isPreContract`); `domainRange(hello, name)` reads one
  range.

The hello never includes data paths, the auth-file path, the token or the
process ID. It is served with `cache-control: no-store`.

`checkBackendRoute` (`apps/desktop/electron/backend-hello.ts`) runs the
handshake before a route is used:

- Redirects are refused. A 3xx response is a `protocol` error, so a token
  never follows a redirect.
- Any other answer fails the check as a `protocol` error, like any other
  failed connection: a non-200 status, a body over 64 KiB, or a 200 that does
  not parse as a hello. There is no fallback to `/__orkestrator/status`.
- A `401` maps to `authentication-required`, an incompatible API range to
  `incompatible`, and a timeout or network failure to retryable
  `timeout`/`unreachable`.
- SSH routes also require a real hello whose `endpointRole` is `client`
  (`assertSshOutcome`). A control listener gives `control-endpoint`, and that
  route is quarantined.

## Machine profile

- Stored in the backend's `backend-profile` document store
  (`PreviewServicesRepository.getBackendProfile`) as `{ version: 1, revision,
  displayName, colorToken, updatedAt }`.
- It is created once, on first read, under a storage lease. The name is the
  host name without `.local`, or `Orkestrator` if that is empty. The colour is
  `defaultMachineColor(installationId)`: FNV-1a over the ID, modulo the
  palette. An unreadable record is replaced with a revision above the old one,
  so stale edits still conflict.
- Palette tokens (`MACHINE_COLOR_TOKENS`): `violet`, `blue`, `teal`, `green`,
  `amber`, `orange`, `rose`, `slate`. The backend stores the token, never CSS.
  `apps/web/src/lib/federation/machine-colors.ts` maps tokens to theme
  classes. A token this client does not know renders as `neutral` (dashed
  outline, "Unknown colour"). The stored token is never rewritten.
- `get_backend_profile` takes no arguments.
  `update_backend_profile { expectedRevision, displayName?, colorToken? }` is
  compare-and-swap. A stale revision fails with `backend-profile-conflict: …`
  and writes nothing. On success the revision goes up by one and the backend
  emits `backend-profile-changed` with the new profile.
- The desktop applies profile events whose revision is not older than the
  cached one, and writes `profileCache` into the catalogue. That cache labels
  an offline machine (`profile.cached: true`). A command node's read model
  records each node's profile events in its registry and announces the
  change, so the renderer's summaries follow. Profile edits send the newest
  revision the client has seen. Nothing ever recolours a machine
  (`duplicateMachineColors` in `aggregate.ts` finds collisions, but no page
  shows them today). On a profile conflict the Machines page shows the
  current values and does not retry.
- Names are normalized: control and bidi characters removed, whitespace
  collapsed, at most 64 characters. A machine has this one name: no
  client keeps a name of its own for it. Nicknames saved by earlier versions
  (`localAlias`) are dropped when the catalogue is read, and one an older
  iOS app still reports is ignored (`connectionDisplayName`).
  Local shows the same name once its backend answers, in the server switcher
  (marked "This device"), the window title and the Window menu; before that
  they say "Local". The public site's browser client reads the profile of the
  server it is connected to, follows `backend-profile-changed` and re-reads it
  on every new event stream (`apps/web-public/src/connection-profile.ts`). It
  keeps the last one with each saved server; a server without a profile shows
  its hostname.
- Without a profile, a verified ID falls back to `defaultMachineColor`. An
  unverified machine shows the `provisionalColor` persisted with its device
  catalogue entry (derived from the entry ID when it was saved), labelled as
  cached; the canonical profile replaces it once the machine publishes one.
  The renderer's fallback for a token it does not know is `neutral`.

## Device catalogue (version 2)

The desktop keeps the catalogue in its own data directory, not in the local
backend. It stays readable and writable while Local is stopped or crashed.

| File (under `<userData>/connections/`) | Purpose |
| --- | --- |
| `device-connections.json` | The catalogue: `{ version: 2, activeConnectionId, backends[], features, migratedFromVersion?, migratedAt? }` |
| `device-connections.backup.json` | Previous good primary, copied before each save. Used when the primary does not parse. |
| `device-connections.v1-snapshot.json` | The version-1 list as it was at migration. Written once (`wx`, mode 0600). |

- Writes are serialized. Each save writes a unique temporary file (`wx`,
  0600), fsyncs it and renames it over the primary. The directory is 0700. The
  catalogue is limited to 1 MiB.
- Each `SavedBackend` has: `id`, `verifiedInstallationId?`,
  `fallbackName`, `routeOrder`, `routes`, `autoConnect`, `lastConnectedAt?`,
  `profileCache?` and `provisionalColor?`. Each route has `id`, `enabled`,
  `encryptedToken` (an OS `safeStorage` blob in base64, or `""` when the token
  is held for this session only) and `lastConnectedAt?`, plus either an HTTPS
  `origin` or the SSH fields `destination`, `sshPort?`, `identityFile?` and
  `remoteGatewayPort`.
- Limits: 64 machines, 1–8 routes per machine. Route IDs must be unique, and
  `routeOrder` is repaired to list every route exactly once.
- Validation: HTTPS origins only (HTTP only for loopback), with no
  credentials, path, query or fragment. SSH destinations are checked by
  `validateSshDestination`, ports must be 1–65535, and an identity file must
  be an absolute or `~/` path to a key file, never key material.
- Migration from v1 and the downgrade path are described in
  [federation-migration.md](../development/federation-migration.md).
- The hosted browser has no catalogue. It talks only to the command node
  that served it, and other machines come from that node's registry.

## ConnectionManager (desktop main process)

### Bind

- Every window scope is bound to one machine: normally Local, the desktop's
  command node. Its renderer, title, previews and request authorization all
  use that machine (`use`, `release`). The `default` scope follows
  `activeConnectionId`.
- A window's node scope is its own scope, `<windowScope>:node:<nodeId>`
  (`node-scopes.ts`), pointed at another node's workspace with the client
  grant the command node issued (`retargetScopeToWorkspace`, connection ID
  `workspace:<workspaceId>`). The grant is held for that scope only, never
  saved, and revoked when the scope is released. The window's own scope never
  moves off its command node.
- There are no observation leases: other machines are seen through the
  command node, not through extra connections. `invokeOn(connectionId, …)`
  runs a command only on Local or a machine this device is connected to;
  there is no fallback to Local or to the first entry. A connection with no
  bindings is torn down (`releaseIfUnused`).

### Queues and locks

- Each scope has its own queue (`enqueueScope`), so one window's connect never
  waits for another's. Scope generations reject work from a window that has
  closed or rebound.
- Catalogue writes take a short separate lock (`enqueueCatalogue`). It is
  never held while dialling, prompting or waiting for a timeout. A failed save
  leaves memory unchanged.

### Background connections and reconnect

- Background activation is coalesced to one attempt per machine. At most
  **4** background attempts run at once across all machines
  (`MAX_BACKGROUND_ATTEMPTS`). User-initiated connects do not take a slot.
- Background attempts are non-interactive: SSH runs with `BatchMode=yes` and
  never prompts.
- Retryable failures are rescheduled while the machine is still wanted, with
  delays of 1, 2, 5, 10, 30 and then 60 s (`DEFAULT_RECONNECT_DELAYS_MS`),
  each drawn from the upper half of its rung so desktops that lost the same
  machine together do not retry it in lock-step.
  Credential, trust and compatibility failures are not retried.
- Timeouts: 10 s per connection check, 3 s for `probe`, 3 s for the local
  hello.

### Route selection (`connection-route-selection.ts`)

1. The candidates are enabled routes of a kind this client supports, in user
   order, minus quarantined routes. The current route is tried first on a
   reconnect.
2. Each candidate opens its transport. SSH acquires a tunnel lease. Then the
   hello runs. A route is usable only after an authenticated hello.
3. A hello whose `installationId` differs from `verifiedInstallationId` is
   `identity-mismatch`. That is a trust failure: the route is quarantined with
   a reason (`blockedRoutes`) and selection stops. A fallback route that
   cannot prove identity is treated the same way.
4. **Fallback** to a later route happens only when all of these hold:
   `routeFallback` is on, the machine is verified and not in `conflict`, and
   the failure is retryable. Grant equivalence is **the same gateway token
   string** as the first route. A route holding a different token is skipped
   and needs an explicit **Use** (`useRoute`). If the first route has no token,
   selection stops.
5. Trust failures (`host-key-unknown`, `host-key-changed`,
   `identity-mismatch`, `control-endpoint`) quarantine the route. Credential
   failures become `authentication-required`. Unsupported configurations
   become `incompatible`. None of these are hidden by trying another route.
   `useRoute` clears the quarantine and retries interactively.

`connect` (HTTPS) and `connectSsh` add routes. A new address (Add machine)
that proves an installation already verified on this device is refused
(`identity-duplicate`) with guidance: matching IDs alone are not trusted to
merge. "Add connection method" (`connectionId`) requires the machine to be
verified already, and the new route must prove the same installation. With
multi-machine views on, adding a machine uses `select: false`: it is added
beside the window's machine instead of switching the window. If two saved
entries prove one identity, both show `identity: "conflict"` and fallback is
disabled. Removing a route is refused for a machine's last route. Use Forget
for that. Changing the route order never moves a healthy active route.

### Handover and epochs

A handover happens when a tunnel closes, a route is disabled or removed, SSH
routes are turned off, a retry fires, or three consecutive event-stream drops
occur while an alternative route exists and fallback is on. It:

- increments the machine's epoch at once and re-establishes the route,
  current route first;
- makes commands issued meanwhile wait (`invokeRemote` awaits
  `remote.handover`), so there is one mutation destination at a time;
- calls `BackendHttpClient.retarget(baseUrl, token, { preserveCursor })`
  instead of creating a new client. The terminal input sequencer and its
  ambiguous-send fence therefore survive the route change. The SSE replay
  cursor is kept only when the new hello reports the same generation;
- never resubmits a write. An in-flight read may be abandoned.

A token change (`updateToken`, `setGatewayToken`) also retargets and bumps
the epoch.

### Events

A remote connection's events go to (`relayBackendEvent`, `desktop-window-contexts.ts`):

- every window whose scope is bound to that connection and listens to the
  event, over `orkestrator:event`. Local windows receive backend events on their own gateway streams;
- every window node scope on that connection, over `orkestrator:node-event`,
  tagged with the node (`mapNodeConnection`), for event names that window's
  document listens to on that node. The preload reports its first and last
  listener of each name (`orkestrator:nodes:listen`, `orkestrator:nodes:unlisten`,
  and `orkestrator:nodes:listens-reset` for a new document), so an event no
  renderer listens to never crosses IPC. A reset can arrive before main has
  registered the window (the startup document loads first); it is then a
  no-op, and registering a window clears anything recorded for its renderer,
  so a window always starts with no listens. The stream's own state
  (`native-event-stream-connected`, `node-scope-released`) always does. A
  document at `MAX_NODE_LISTENS` names on one node keeps its registered events
  and receives a registration error for new names. The terminals among those
  listens are the ones a leaf workspace
  carries output for
  ([remote-gateway.md](remote-gateway.md#leaf-terminals-from-the-desktop)).

Which connection an event belongs to comes from the receiving connection,
never from the payload. Per-node relayed events are listened to explicitly
(`addRelayedListen`), so a renderer receives only the nodes it asked for.

### Local backend unavailable

If Local fails to start and a native catalogue with saved machines exists, the
desktop starts anyway. `createUnavailableLocalBackend` rejects every Local call
with a plain message, and remote machines work normally. With no saved
machines, startup fails as before. An unexpected Local exit marks Local
unavailable and leaves remote windows connected.

## Renderer: summaries, relayed events and node scopes

A window always stays on its command node and sees the other nodes in three
ways: **summaries** the command node keeps, **events** the command node
relays, and **node scopes**, each one node's own client, stores and services
inside the window's renderer, for the nodes whose workspaces the window
opens ([Node scopes](#node-scopes-one-scope-per-node-in-the-windows-tree)).
The command node's side is in [command-nodes.md](command-nodes.md).

### The portal channel

The portal APIs (inherited settings, the node registry, grants, portal
layout, project copy, outcomes, action requests and handover) are calls on
the window's **command scope** (`lib/portal/command-scope.ts`:
`commandScopeInvoke`, `commandScopeListen`, `commandScopeListenAuthoritative`,
`commandScopeBackendClient`; plan item 5004). In an app window, and for every
node shown in its own tree, that is the command scope's ordinary transport.
No renderer file reads the page's portal global, `window.orkestratorPortal`
(the `window-orkestrator-portal` source guard, no baseline): its last reader,
the page adapter of the realm documents, and the old `portal-transport.ts`
aliases went with the web client's realms (plan item 6002).

**One machine by node id.** `machineInvoke` (`lib/backend/client.ts`, used by
agent accounts, MCP and the other machine-aware `lib/backend` functions) and
Settings' machine calls (`machine-access.ts`) go through `invokeOnMachine`
(`lib/portal/machine-scope.ts`): to the node's own scope when the window holds
it warm or live (`NodeScope.tier`) and a workspace grant admits the command
(`access: "workspace"`), otherwise through the command scope with
`invoke_on_node`. Admin commands (host updates, profile writes, diagnostics)
and commands this build has no definition for always take `invoke_on_node`,
which runs with the command node's authority.

### Summaries

- **Reading.** `portalStore` (`lib/portal/portal-store.ts`) reads
  `get_node_status` and `get_node_summaries` on the command scope. It
  re-reads, debounced by 100 ms, on
  `node-summary-changed`, `nodes-changed`, `node-status-changed` and
  `native-event-stream-connected`. A backend that predates command nodes is
  marked `unsupported`. A `node-summary-changed` names its node, and the
  projects whose rows changed when it can (`projectIds`, at most
  `MAX_SUMMARY_CHANGED_PROJECTS`); the store then reads that node alone, or
  only those projects' rows (`get_node_summaries` with `projectIds`, whose
  answer carries `projectIds` so the store keeps its other rows). A command
  node that predates `projectIds` answers whole nodes, which replace the held
  ones. The reconnect read (`native-event-stream-connected`) is always whole,
  which is what finds a missed announcement.
- **Coordinator activity.** Project summaries include working or waiting
  alongside the last prompt time. Idle is absent. A coordinator transition,
  workspace change or observation with cause `content-revision` (including
  an inline question appearing or clearing) refreshes the leaf's `list_coordinator_activity`
  snapshot without fetching environments. Full reads reconcile missed changes.
  A leaf that predates the summary field sends rows without it, which reads
  as idle, so a full read whose rows carry no activity also asks for the
  snapshot and takes it as authoritative; a leaf that answers neither stays
  idle. The activity read runs in the same slot as full reads, after any
  one in flight, and an answer from a dropped or replaced connection is
  ignored. Warm scopes take this field from the summary only, never from
  their own project records. Stale or disconnected machines do not animate
  a last-known coordinator state.
- **Icons by hash.** Each summary project carries its icon's name
  (`iconHash`, 32 hex digits of its SHA-256). A reader lists the names it
  holds (`knownIconHashes`) and is sent the name alone for those, then fills
  in the bytes it kept. The command node does the same towards each leaf
  (`get_projects` with `knownIconHashes`), so an icon crosses each hop once
  per hash. A leaf that predates it sends every icon; the command node names
  them itself.
- **Where they come from.** The command node's read model
  (`apps/backend/src/core/nodes/node-read-model.ts`) subscribes to every
  connected node's event stream and keeps its projects and environments. Reads
  are fenced by the link epoch, so a late answer from an older connection
  never applies. They are capped at 500 projects (`MAX_SUMMARY_PROJECTS`) and
  500 environments per project (`MAX_SUMMARY_ENVIRONMENTS_PER_PROJECT`), past
  which `truncated` is set, with at most 4 reads at once
  (`SUMMARY_READ_CONCURRENCY`), and every connected node is re-read every
  60 s (`SUMMARY_RECONCILE_MS`). A node that becomes unavailable keeps its
  last-known summaries, labelled `stale`; a new link epoch marks it
  `catching-up` until it is read again.
- **What a summary holds.** Names, status, activity, tab references, the PR
  readiness states and `prRef`: the owner, repository and number of the pull
  request an environment recorded, which its own node checks and bounds and
  sends only on a summary read, so an open pull request can
  [name its environments](github-pull-requests.md#environments-of-an-open-pull-request).
  A node that predates `prRef` sends none and nothing is inferred for it.
  Summaries never carry the PR URL, transcripts or opening prompts. The read
  leaves out settled opening prompts (`omitSettledInitialPrompt`); the PR URL
  is in the rows the command node reads and is dropped when it projects them.
- **Conditional reads.** The read of another node sends the digest of each
  project's rows it holds (`get_environment_snapshots` with `knownDigest`);
  a node answers `{ unchanged: true, digest }` when the enriched rows (PR
  monitor health, pipeline and mail markers, Docker availability included)
  still hash the same, so an idle leaf's 60 s pass costs a few bytes a
  project. A node that predates `knownDigest` answers the rows. Digests are
  held in memory only, so the first read after a command-node restart is
  whole. A connection costs one hydrate, taken when the node's event stream
  opens; a stream that reopens by cursor reads nothing unless the node sends
  a reconcile frame.
- **The provider.** `FederationProvider`
  (`components/federation/FederationProvider.tsx`) starts `portalStore` and
  names the **bound machine**: the command node (the portal's `selfId`),
  whichever node the central region shows. `kind` is `desktop` when the
  preload provides `isolatedViewState`, otherwise `browser` (the hosted page
  and the iOS app). `enabled` is true when the command node has other nodes.
- **Machine views.** `useMachineViews`
  (`components/federation/useMachineViews.ts`) gives one `MachineView` per
  machine. `useBoundMachineView` projects the bound machine from the window's
  own full stores (projects, environments, active builds), so it is never
  read twice. `useRemoteMachineViews` maps every other node's summary
  (`viewFromNodeSummary`), and takes the rows of a node whose scope the
  window holds warm or live from that scope's stores
  ([Summaries and scopes together](#summaries-and-scopes-together)). The
  order is the command node's registry order, then the user's portal layout.
- **Writes** are offered only while `isMachineWritable`
  (`lib/federation/aggregate.ts`): the bound machine, or a node whose
  connection is `connected`. There is no offline queue.

`useBoundMachineView` is the renderer's projection of its own stores. The
`BackendRuntime` class in `apps/backend/src/core/backend-runtime.ts` is
unrelated: it is the process state of one backend instance
([backend-runtime.md](backend-runtime.md)). The renderer has no runtime by
that name.

### Relayed events

`lib/federation/node-events.ts` is the subscription that matches reads routed
through the command node. A view names a node and the exact events it applies
(`subscribeNodeEvents`), and gets `onResync` once the subscription is in place
and again whenever events may have been missed, then `onEvent` for each event.
One lease per node (`watch_node_events`, dropped with `unwatch_node_events`
when the last view leaves) covers every view's events. Every 30 s
(`NODE_EVENT_WATCH_RENEW_MS`) the window renews all its leases in one
`renew_node_event_watches` (network-bytes 2016). A lease the command node no
longer holds comes back unrenewed and is leased again with
`watch_node_events`, which resyncs its views. A command node from before that
command answers `unknown-command`, and each lease is then renewed on its own,
as before. The renewal keeps running while the window is hidden, because
remote prompts and attention arrive on these leases. Becoming visible again
renews at once, so a lease that lapsed while the tab was suspended is
recovered then. Frames arrive under the node's
own name (`relayed-node-event:<nodeId>`) when the command node relays that way,
or under the single old name `relayed-node-event` from an older command node,
so both are listened to. The command node's own resources need no relay:
`subscribeCommandNodeEvents` listens on the portal channel directly.

### Push subscriptions to other nodes

A view in another node's scope subscribes to push through the window's
command node, never on the leaf
([design D10](push-events.md#d10-the-command-node-owns-a-leafs-subscriptions);
the wire is in [push-events.md](push-events.md#relayed-nodes)). The leaf scope's
push client sends its set with `nodeId` on the command scope's own stream
(`pushRouteFor`, `lib/push/push-subscriptions.ts`), and acts on that stream's
changes that name its node. On the command node,
`NodePushSubscriptionController` (`core/nodes/node-push-subscriptions.ts`,
owned by `NodePortal`) reference-counts every window's keys per node and
holds one union on the push connection of the relay's shared stream to that
node (`NodeEventRelay.holdForPush` keeps that stream open while a key is held,
asking only for the `push.` prefix). The leaf call carries the command
node's own node credential, and a workspace grant cannot make a `nodeId` set
(it cannot use the relay either). A command node that does not offer
`nodes: true` leaves leaf keys on their polling cadence.

### Explicit-owner actions and unknown outcomes

`federated-actions.ts` and `federated-lifecycle.ts` (start, stop, restart and
fork, loaded with the first one) take the concrete `EnvironmentRef`/`ProjectRef`
they were started with and send the node's ordinary command through
`portalStore.invokeOnNode`, which calls `invoke_on_node` on the command node
(or the command itself when the ref is the command node's own). Later focus or
filter changes cannot retarget it. A delete confirmation names the machine.

When a routed write's answer is lost, the command node records an
outcome-unknown entry against the node and answers `outcome: "unknown"`;
`invokeOnNode` throws `OutcomeUnknownError` and the write is **never resent**.
`UnknownOutcomesNotice` lists that node's records (`list_node_outcomes`) under
its section until the user dismisses them (`dismiss_node_outcome`). A delete is
the exception: it is
[followed to its end](environment-deletion.md#following-a-deletion-on-another-machine)
by reading, and its message replaces the record.

<a id="machine-panels-one-realm-per-machine"></a>
<a id="workspace-realms-one-realm-per-other-node"></a>

## Node scopes: one scope per node in the window's tree

Opening an environment of another node shows that node's workspace in the
window's central region, rendered by the window's own React tree on that
node's **node scope**. The window (title bar, sidebar, settings, the portal)
never leaves its command node and never reloads. The pieces are in
`apps/web/src/lib/node-scope/`; the recipe for code that runs in a scope is
[node-scopes.md](../development/node-scopes.md).

- **The window scope** (`WindowScope`, one per renderer window): the
  node-qualified selection, the window-wide byte budgets, the lifecycle of
  the node scopes it holds, and the registry of node scopes, exactly one of
  which is the command scope. Other window-level state stays in ordinary
  window stores and modules every node shares: the read policy
  (`read-window-policy.ts`), chrome, sidebar and dialogs.
- **A node scope** (`NodeScope`): the node's id, its role (`command` for the
  node the window is connected to, `leaf` for any other), its `NodeClient`
  (invoke, listen, terminals, connection state, the node's negotiated domain
  versions and hello capabilities), its lazily created store instances
  (`scope.store(def)`), its running services (`scope.service(def)`), its
  version-adapted domain clients (`scope.domain(def)`), its tier and its
  health. Its lifetime is an Effect `Scope`, a child of the window's;
  `dispose()` stops its services, drops its stores, releases its byte-budget
  reservations and disposes its client. Unmounting a provider never disposes
  a scope (invariant 2).
- **The command scope** carries what the realms used to reach through the
  portal channel: inherited settings, the node registry, grants, portal
  layout, project copy, outcomes, action requests and handover
  ([The portal channel](#the-portal-channel)).
- **One workspace implementation.** `App` renders the command node's
  workspace, and `InTreeWorkspace` another node's, with the same components
  (`WorkspaceContent`, `NodeWorkspaceLayout`), each inside its own
  `NodeScopeProvider` and `NodeErrorBoundary`. Hooks read the nearest scope,
  and workspace components call their own node (`useScopeBackend`), so
  per-node state cannot be read for another node. Ids are node-local
  (Kanban ticket ids, pane ids and tab ids repeat across nodes), which is why
  each node has its own store instances rather than re-keyed shared ones.

### Opening a node

`RemoteWorkspaceRegion` renders `InTreeWorkspace` for each node it holds, and
`holdInTreeScope(nodeId)` (`lib/federation/in-tree-scopes.ts`) opens the
node's leaf scope in the window scope and hands it to the window's
lifecycle, which starts its warm services (`WARM_SCOPE_SERVICES`:
change feed, store bindings, connectivity, pane-layout persistence,
completion notes, snapshots).

- **Desktop.** Main owns one node scope per (window, node)
  (`apps/desktop/electron/node-scopes.ts`, `${windowScope}:node:${nodeId}`),
  opened with `open_node_workspace` through the command node, direct first,
  then relayed (`node-workspaces.ts`: renewed every 10 minutes, a relayed
  scope retries direct every 5 minutes of use). Direct hellos run together.
  The first authenticated match wins. After 400 ms (`DIRECT_GRACE_MS`),
  or sooner if every route fails, main uses the command node's relay or
  checks its local SSH forward. Direct checks can still win while the
  forward is being checked. Background upgrades and opens without a relay
  get the full 3 s (`DIRECT_PROBE_TIMEOUT_MS`). With no usable relay, main probes
  the routes that only timed out once more, together, for up to 12 s
  (`PATIENT_PROBE_TIMEOUT_MS`), so a loaded leaf that answers slowly still
  opens; a leaf that answers on none fails with node-unavailable. Releasing
  a scope cancels its probes. An immediate reopen waits for the old grant's
  revocation attempt through the command node to settle. The renderer reaches the scope through
  `window.orkestrator.node(nodeId)` and the `orkestrator:nodes:*` IPC
  (`node-ipc.ts`); node events arrive on `orkestrator:node-event` tagged with
  the node, only for names the document listens to ([Events](#events)). Main
  refuses machine administration for a leaf
  (`node-admin-refused`). A scope no renderer holds is released after
  15 minutes unused (`NODE_SCOPE_IDLE_RELEASE_MS`), and every scope of a
  window when it reloads, closes or changes connection. Previews of
  the node run in that scope's own preview runtime
  (`node-previews.ts`, partition `node:<nodeId>`).
- **Browser and iOS.** The page's node-client registry
  (`createNodeClientRegistry`, `lib/node-scope/node-clients.ts`) opens one
  workspace grant per (window, node) with `openLeafWorkspace`
  (`lib/portal/workspaces.ts`): probes the origins together for up to 3 s
  and uses the first direct route whose hello answers with the node's identity and `endpointRole: "client"`,
  otherwise relayed through the command node. The grant lives only in the
  registry's closures, never in storage or the URL. A lapse, a refused
  credential or a back/forward-cache restore opens a new grant and hands the
  same transport the new bearer (`setCredential`), without a reload;
  `pagehide` revokes every grant with a keepalive `close_node_workspace`.
  Leaf terminals use the WebSocket transport, and two or more warm relayed
  leaves share one multiplexed event request
  ([command-nodes.md](command-nodes.md#opening-an-environment-on-another-node)).
- **Which nodes are held.** The node shown, and what is selected there, is
  the window's one node-qualified selection `{ nodeId, projectId,
  environmentId }` (`WindowScope.selection`, `stores/windowSelectionStore.ts`;
  plan item 3006). Each node scope's `uiStore` projects it: its
  `selectedProjectId` is the selection's project while the selection is on that
  node and `null` otherwise, and selecting there moves the selection to that
  node. `remoteWorkspaceStore` derives `active` from it (the selection while it
  is on a held node, `null` for the window's own workspace) and keeps
  `openNodes`, the nodes the central region holds, least recently shown first,
  with the window's latest request for each (`requests`, applied on the
  node's stores by `NodeWorkspaceHost` once they have what it needs). No count
  caps them: the tiers below decide what each costs. The command node's
  selection survives a reload of the window (session storage).

### Tiers

The window's lifecycle (`WindowScope.lifecycle`, `ScopeLifecycle` in
`lib/node-scope/lifecycle.ts`; plan item 4002) moves each leaf scope it
manages between four tiers. The command scope is never managed and is always
`live`.

| Tier | What exists | Streams |
| --- | --- | --- |
| `summary` | No scope: the node is listed from the command node's summaries and heard through its relay | none of its own |
| `warm` | The scope, its light stores and warm services; reads paused while hidden (`setReadCoordinatorScopeHidden`) | the node's main stream |
| `live` | The shown node: warm plus its workspace's heavy data (transcripts, terminals, files, previews) | plus terminals and previews |
| `suspended` | Light store data kept; services stopped, `client.suspend()` (cursor kept) | none |

A hidden node turns `warm`; past the host's suspend time it turns
`suspended`; shown again it resumes from its cursor, and a gap there takes
the ordinary resync path, so its stores re-read authoritative snapshots.
`InTreeWorkspace` keeps a node's views mounted while it is warm, live or
shown; a suspended hidden node unmounts them (its light stores stay), and a
node taken back to `summary` reopens when the selection shows it again.
Switching nodes never stops work on any node: suspending closes only this
window's streams. Before a scope's streams close, its attention is handed to
the command node's relay (`attentionHandoff`, plan item 5001), so a question
on a suspended node still notifies.

Something that uses a hidden node's scope pins it
(`ScopeLifecycle.pin(nodeId)`, the New Environment dialog aimed at that node):
the scope is protected from the suspend timer and memory pressure until the
pin is released. Target preparation acquires its pin as the scope joins the
lifecycle and keeps it until the dialog releases that target. A hidden
document on iOS still suspends pinned scopes, which resume when the document
becomes visible.

### Budgets

Memory is bounded per window, never per node, so more nodes do not multiply
it (invariant 11).

- **Byte budgets** (`ByteBudget`, `lib/node-scope/byte-budget.ts`): one per
  kind of heavy data, shared by every node scope of the window (transcripts
  32 MiB, artifacts 16 MiB, images 32 MiB by default; half of each on iOS).
  Each entry reserves its bytes under its node; the budget evicts other
  nodes' least recently shown entries first, then this node's, never the
  shown node's.
- **Memory budget** (`HOST_LIFECYCLE_DEFAULTS`, `lib/node-scope/lifecycle-config.ts`):

  | Host | Suspend after | Budget | Reading |
  | --- | --- | --- | --- |
  | Desktop | 15 min | 1 GiB of renderer heap | measured heap, else estimate |
  | Browser | 5 min | 512 MiB | `performance.measureUserAgentSpecificMemory` where allowed, else heap, else estimate |
  | iOS | 2 min, and when the page is hidden | 128 MiB for the node scopes | estimate (24 MiB per warm or live scope, 4 MiB per suspended one) |

  Above the budget the pressure path runs one step at a time, re-reading
  after each: drop a hidden node's heavy data, then suspend the least
  recently shown warm node, then dispose the least recently shown suspended
  one back to `summary`. It never touches the shown node. An iOS memory
  warning (`orkestrator:memory-warning`) is a sweep: every hidden scope drops
  its heavy data and suspends, and every scope already suspended goes back to
  `summary`.
  Every value is a placeholder until per-scope cost is measured on an iPad
  and on a packaged desktop build ([Measured costs](#measured-costs)), and
  can be overridden per window (`WindowScopeOptions.lifecycle`).

### Measured costs

Measured on `dev:test` profiles with fake models, development renderers, one
local environment with a terminal per node and no transcript (plan items 4006
and 0004: `e2e/agent-testing/multi-node-window.spec.ts`, six leaves and the
command node). Click to terminal showing, ms:

| Measure | Mac, browser | Mac, desktop | Linux, browser | Linux, desktop |
| --- | --- | --- | --- | --- |
| First open of the command node's environment | 788 | 594 | 298 | 219 |
| First open of a leaf (six, one after another) | 240–345 | 205–307 | 316–424 | 208–318 |
| Warm switch between leaves (12 switches) | 178–289 | 185–297 | 231–437 | 191–245 |
| Reopen of a leaf from summary | 304 | 234 | 928 | 271 |

- Mac: Mac A (Apple M5 Pro, 18 cores), 2026-11-07 at `9d061d7aa`, Chromium and
  Electron. Linux: Linux host A (x64, 16 cores), 2026-12-09 at `c99e02ba0`,
  shared host at load about 6, Electron on Xvfb. The single-sample rows (command
  node, reopen) are one run each.
- **Memory.** A warm in-tree scope cost 1.2–1.6 MB of collected JS heap on
  the Mac and 0.4–0.6 MB on Linux, against the 24 MiB per scope the iOS
  estimate assumes. With six leaves warm the estimate was 168 MiB against a
  measured heap of 164–179 MiB before GC, well inside the browser and
  desktop budgets. A budget of the estimate minus 2.5 scopes left
  `suspended ×3, warm ×2, live`; a budget of one scope left only the shown
  leaf.
- **Realms, for comparison** (2026-11-07, before they were deleted): a
  realm cost 340–410 MB of process memory on a development desktop, 22–33 MB
  of JS heap per Chromium frame, and 44–171 MB each in WebKit's one
  WebContent process. A realm's first open took 1.8–1.9 s in Chromium.
- **Not measured:** Safari itself, an iPad (cold open, WebContent memory and
  the jetsam point), a real LAN or tailnet, and a packaged desktop build.
  The first three are Cross-cutting items in the
  [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md#0004-safari);
  record their results in this section.

The method, every run and the realm-era tables are in the retired
measurements report (`git show 57152c1e1:docs/reports/unified-federation-measurements.md`).

#### Transport

On 2026-11-07, Chromium reported `http/1.1` for the same-origin relay
through the command node, in both Resource Timing's `nextHopProtocol`
and CDP's response protocol. For the direct loopback request to a leaf, CDP
also reported `http/1.1`. Its cross-origin Resource Timing entry masked the
protocol because the leaf sent no `Timing-Allow-Origin` header. The
[5380 checklist item](../todo/manual-test/7568-manual-test-checklist.md#5380-route-protocol)
covers real routes. See the Transport table in the retired measurements
report cited above for the loopback baseline.

### Snapshots

A node opened again after its scope was disposed, or after a restart,
paints at once from a local snapshot (plan item 4003; `lib/node-snapshots.ts`,
`lib/node-scope/snapshot-store.ts`). A warm scope writes its light-store
snapshot (projects, environments, presentation config, pane layout ids, the
last selection, and for the visible environment only the shape of its panes:
splits, sizes, visible tab types and the active tab, never a title) to IndexedDB
under its node id: 5 s after it opens, every
30 s, when it turns `live` and when it stops, and only once it holds
authoritative projects and environments. Records are bounded (256 KiB per
node, 2 MiB in total, 32 nodes, least recently used evicted) and decoded
against an allow-list schema that refuses anything else, so a snapshot never
holds transcripts, terminal or file contents, prompts or credentials
(invariant 12). On open the scope is hydrated from it before its services
start and marked `resyncing` (`snapshot-sync.ts`); `NodeSnapshotPreview`
shows the node read-only with a "Saved …" marker (`SnapshotStaleMarker`)
until the authoritative reads land, and its mutations wait (at most 30 s,
then `ScopeResyncingError`). When the snapshot holds the selected
environment's shape, the preview is `SnapshotLayoutReplica`: an inert picture
of that environment's tab strips and panes, with generic labels ("Claude 1")
and placeholders inside, drawn where the live layout will be (plan item 3003).
It reserves the pane switcher on phones. On desktop it also reserves the
toolbar and open files panel in another node's workspace. The project board, and an older
snapshot whose saved Home visibility is unknown, get the project list.
The command scope does the same for
the window's own node (`ScopeSnapshotGate`). A node removed from the registry
loses its snapshot, and every whole-window protected-content clear drops
them all.

Beside the snapshot, the same warm scope writes a **sealed list cache**
(UI-performance item 2005; `lib/list-cache.ts`, loaded on demand, with its
startup half in `lib/list-cache-opening.ts`): the environment rows and
pipeline list rows (no detail, no transcripts) each project last read, with
the manifest generation and revision they were read at. It is a separate
IndexedDB database (`orkestrator-list-cache`), gzip-compressed and then
sealed with AES-GCM under a key the node's backend process gives
(`get_list_cache_key`, random per process and never stored), with the node
id as additional data. Nothing on disk is readable without that live
backend, so the snapshot's allow-list still describes everything stored in
the clear; a restarted backend cannot open an older entry, which is then
dropped. On open the cache fills only what no authoritative read has
replaced (pipelines marked as list rows), for at most 2 s, and the boot
reads name its revisions, so an unchanged node answers its project,
environment and pipeline lists without a body. It is bounded (2 MiB per
node, 8 MiB in total, 32 nodes, least recently used evicted), written only
for a `live` scope under a proven node id, pruned with the registry and
cleared with protected content. A protected clear fences in-flight opens and
writes, and the writer waits for fresh list observations. After reconnect,
a changed connection or manifest generation makes the writer fetch the key
again.

### Summaries and scopes together

Summaries are the floor for every node, whatever its tier: the sidebar, the
⌘K search and the title bar's per-machine readings show every other node
from the command node's summaries, and the command node's own rows from the
window's full stores (`useBoundMachineView`). Attention from a warm or live
node arrives on its scope's client, and from every other node through the
command node's relay (`lib/federation/window-attention.ts`). A node's scope
overlays its full stores where its workspace is drawn: the central region,
its dialogs, the files panel and the bug report sheet on that node read the
scope, never the summaries.

**The overlay** (`lib/federation/scope-overlay.ts`, plan item 5007). The
same reading holds for a node's rows in the sidebar, the ⌘K search and the
title bar's names and merge-ready shimmer of the node on screen: while the
window holds its scope `warm` or `live`, `useRemoteMachineViews` takes its
projects and environments from that scope's `projectStore` and
`environmentStore` (`machineViewWithScopeRows`), so a change the scope hears
on the node's own stream, such as an environment renamed, shows without
waiting for the next summary. Warm services process these collection changes
when the dialog opens a scope in the background, even before its workspace
mounts. Every other node, and a `summary` or
`suspended` one, keeps its summary rows.

- **The same row either way.** The scope's records go through the projection
  the command node applies to the node's summary reads
  (`toNodeProjectSummary`, `toNodeEnvironmentSummary`), with the same caps
  (500 projects, 500 environments per project, `truncated` past them) and
  the same order (each list by the node's own `order`). What a summary read
  adds to the ordinary records is not in the scope's stores and is kept from
  the summary: the PR monitor health (`prMonitorConfirmed`,
  `prViewerCanMerge`, `prCheckSummary`, `prRequireChecks`), the recorded pull
  request's reference (`prRef`), `buildPipeline`, `buildActive`, the
  agent-mail badge, Docker availability (which a row created since the last
  summary takes from the machine's other rows) and a project's
  `defaultBranch`. A project's icon is the scope's, so past the summary's
  shared icon budget (256 KiB per node) a warm node's projects keep theirs.
- **When the scope is used.** Only a leaf scope, while its tier is `warm`
  or `live`, its client hears the node (`connection` `live` or
  `resyncing`), and its stores hold the node's authoritative projects
  (`projectStore.hasLoaded`) and environments (the environment resync's
  `noteAuthoritativeRead`, `scopeAuthoritativeReads`). A scope painted from
  its snapshot ([Snapshots](#snapshots)) therefore shows the summary until
  its own reads land. The view's machine-level fields (connection,
  freshness, `loadedAt`, release) stay the command node's, so writes are
  offered on the same rule as before (`isMachineWritable`).
- **No flicker.** Rows are keyed by node-qualified key on both sources, so
  a tier change re-renders a row in place; with the same data the drawn rows
  are identical, and a row that differs takes the newer source's values.
  `scopeRowsSource` keeps its snapshot's identity while no node's rows
  changed, so the machine views re-render only on a real change.

Detail beyond a row still comes from routed reads (`useNodeEnvironment`,
`node-environment-reads.ts`). The parity tests keep a summary row and a
scope row alike: `environment-row-model.parity.test.ts` (every row case
through both), `scope-overlay.test.ts` (a whole machine view, the bounds,
the readiness rules) and `sidebar-parity.test.tsx` (the drawn sidebar across
summary, warm, live and suspended, and a rename shown before the summary),
next to `remote-row-parity.test.tsx` for a summary row and this window's.

### Failure isolation

A render error in one node's workspace shows that node's `NodeErrorBoundary`
with Try again; the command node's content has its own. A service that
throws on start, or whose `done` rejects, marks only its own scope `failed`
(`NodeScope.health`, retryable). There is no process isolation: every node's
workspace shares the window's renderer, which is why the budgets above
matter most on iOS.

### Retired: workspace realms

Until plan items 6002 (web) and 6003 (desktop), each other node's workspace
was a **realm**: a full copy of the client per node, bound to that node only
(a `WebContentsView` per node on the desktop, a same-origin `<iframe>` in a
browser or the iOS app), with a window-to-realm message protocol, a realm
URL, a realm grant in the tab's `sessionStorage`, a cap of open realms and a
storage partition per desktop realm. Each part's replacement:

| Realm part | Now |
| --- | --- |
| Realm document and its URL (`?realm=workspace`, `@orkestrator/protocol/realm-request`) | `InTreeWorkspace` on the node's scope; requests are `WorkspaceRequest` values in `remoteWorkspaceStore` (`lib/federation/workspace-request.ts`) |
| Window-to-realm messages (select, grouping, visibility, title bar, shortcuts, bug report) | Direct calls and shared window stores (plan items 4005, 5002, 5003) |
| Portal channel (`window.orkestratorPortal`, `portal:invoke`) | The command scope ([The portal channel](#the-portal-channel)) |
| Realm grant in `sessionStorage` | The browser registry's closures; main on the desktop |
| `MAX_OPEN_REALMS`, `DEFAULT_MAX_VIEWS` | [Tiers](#tiers) and [Budgets](#budgets) |
| Desktop realm partitions `persist:orkestrator-realm-<slot>-<hash(nodeId)>` | Abandoned (the design report's Decision 13.7, option A) and removed at startup (below) |

On startup, before any window exists, desktop main deletes every directory
under its own `userData` `Partitions/` whose whole name is
`orkestrator-realm-<slot>-<16 hex>` (Electron's on-disk name for a realm
partition), and nothing else (`realm-partition-cleanup.ts`); it logs only
counts (`realm-partitions.removed`, `realm-partitions.remove-failed`).

### Workspace boot

A window's start, and a node scope opened again after the lifecycle took
it back to `summary`, read the node's data afresh (a snapshot paints first,
[Snapshots](#snapshots)). Three things keep that short and measurable
(2026-11-06, measured on the realm boots of the time: cold opens of
Linux host C from Mac B were
slow, warm opens fast):

- **Render does not wait on the catalogue seed.** `startApp`
  (`apps/web/src/lib/app-startup.ts`) reads the stored host model catalogues
  with `get_agent_model_catalog_cache` `{ seed: false }` (the cache as stored:
  no download, no Pi probe), bounded at 2 s, then renders. The seed (`seed:
  true`, which can start a bridge and CLI per enabled platform with no cached
  list) runs after the render, once that read settles or reaches the timeout,
  and updates the model stores when it answers.
- **A failing seed is not retried every boot.** A failed or empty host
  catalogue download cools down for 15 minutes
  (`HOST_CATALOG_SEED_FAILURE_COOLDOWN_MS`, `host-model-catalog/seeds.ts`; it was
  30 s). An empty catalogue counts as a failure. A completed sign-in clears it
  (`resetCooldown`), and Settings' Refresh downloads without consulting it.
- **The hydration fan-out is bounded and batched.** At most six hydration
  reads are in flight per renderer document, shared by every node the window
  hydrates (`HYDRATION_MAX_IN_FLIGHT`, `hydration-request-limiter.ts`): `get_environments`,
  `get_environment_snapshots`, `list_build_pipelines`, `list_prompt_queues`,
  `list_multi_review_workflows` and `list_environment_hydration`. Docker-reconciling
  `get_environments` reads have a two-request admission limit inside that same
  six-slot bound; waiting environment loads consume no shared slot, so a slow
  Docker snapshot cannot starve persisted snapshot, pipeline or queue reads. The boot
  restore of prompt queues and Multi Review workflows (`App.tsx` through
  `boot-hydration.ts`) collects the environments requested in one task and
  reads them with one `list_environment_hydration` call per 100
  environments, instead of two requests per environment; each environment and
  list still fails on its own. A failed batch falls back to individual list reads
  for its chunk, isolating transport or validation failures; the next batch tries
  the batched read again. A 10-project,
  120-environment boot restores with 10 requests instead of 240
  (`boot-hydration.test.ts`). The manifest resync's own per-environment reads
  (`store-resource-sync.ts`) are bounded but not batched.

**Open timing in the saved log.** Opening a node's workspace writes
content-free `[workspaces]` lines to the desktop's log (the Electron main
process's, see [logging.md](logging.md)), each with `nodeId`, `nodeName` and
`durationMs`:

| Event | Written by | Step |
| --- | --- | --- |
| `workspace.opened` | main process (`node-workspaces.ts`) | The `open_node_workspace` call, which issues the node's client grant; `directRoutes` counts the routes to probe. |
| `workspace.route-probed` | main process | One direct (or loopback) route probe: `route`, `attempt`, and an `outcome` from a fixed list (`hello`, `other-node`, `cancelled`, `unreachable`, `timeout`, `authentication-required`, …); `patient: true` on the longer second probe of a timed-out route when there is no relay. Never the origin. |

## Sidebar presentation

The sidebar header is one row: the project search (`ProjectSearchBar`,
which takes the width the buttons leave), then the sort menu, refresh and
add-project buttons. During bulk selection, the search stays mounted as an
icon beside the selection count and actions. The icon, ⌘K and any open search
remain available.
Compact mode keeps only the sort menu.

When multi-machine views are enabled (`federation.enabled`: the command node
has at least one other node), the machine this client is connected to shows
in the title bar, left of the shown machine's meters
(`TitleBarConnectionSwitcher`; the mobile title bar has a compact icon
button):

- **The command-node switcher** (`CommandNodeSwitcher` in
  `CommandNodeMenu.tsx`) names the command node, with its colour dot and the
  command-node home (`MachineRoleIcon`). Its menu is a direct choice of which
  machine to connect to, not a filter: every target with its colour dot, the
  command node with the home and marked as selected, every other machine with
  a leaf (lucide `Leaf`), then **Manage machines…** (Settings > Machines).
  The targets are the device's saved connections, one per machine
  (`targetsFromConnections`), or in a browser tab the command node's machines
  with a web address (`targetsFromNodes`). The machines the command node
  controls are listed where their tiles are, then any other saved connection
  (`useTileOrder`). Each opening loads a new target list. Active rows use the command node's colour, and saved addresses
  without a node ID or profile (iOS) take the colour and the place of the machine with a matching HTTPS registry
  route. Choosing another machine hands command over (`requestCommandHandover`); one whose token is not saved here
  goes to Settings > Machines first.
- With federation off the same slot is the switch-and-reload
  `ServerConnectionSwitcher`, and a browser tab on a lone server shows
  nothing there (the slot collapses with its separator).
- The filter (`machineViewStore.machineFilter`) is a set of machines; empty
  shows them all. The machine tiles set it. A filter persists across reloads;
  a stored single machine or `"all"` from before 2.39 is read as a one-machine
  set or as all (`sanitizePersisted`).
- **Machine tiles** (`MachineTiles`, design EL01) sit between the sidebar
  header and the list: one rounded square per machine, in machine order, its top half
  the machine's colour with three dark initials (`machineInitials`: orchard-hq
  → OHQ, birch2 → BI2, mill → MIL), its bottom half a darker shade with the
  CPU percentage in white (`useMachineCpu`, one coordinated read per machine
  that the title bar's meters join for the machine on screen). The machines
  read through the command node share one request per cadence
  (`get_nodes_system_usage`, `lib/federation/node-system-usage.ts`,
  network-bytes 2016). The command node bounds each machine to 10 s, so a slow
  machine fails only its own figure. If the command is unknown or its reply
  lacks a nodes array, the window reads each machine with `invoke_on_node`.
  The full sidebar loads the tiles on demand when it has a machine to show
  (`LazyMachineTiles`). While the code loads, a placeholder with the row's own
  layout (`machine-tile-row.ts`, Scroll's overflow and scrollbar included)
  reserves their space, so the list below does not move. It also shows the bound
  machine’s tile when there are no peers.
  A machine that is not connected or has no current sample is dimmed and
  shows "—", never an old figure. The machine on screen is read on its own
  scope, so its tile follows that scope's answers even when the command
  node reports its route to the machine unavailable. A tile is a toggle button whose name gives
  the machine, its CPU and "shown" or "hidden"; its tooltip adds the status and
  any version skew. A green up arrow outlined in black marks an available
  update. When every machine is shown, clicking a tile filters the list
  (`toggleMachineFilter`) to that machine, which stays highlighted while the
  others fade; after that each click adds or removes one machine, and turning
  off the last one shows every machine again, so the list is never empty.
  On desktop and mobile the tiles default to **Scroll**, a single row that
  scrolls horizontally by swipe, trackpad or mouse wheel. Right-click or
  long-press the row, or press Shift+F10 on a focused tile, to choose
  **Scroll** or **Wrap list**. The client saves
  this choice in `machineViewStore.machineTileLayout`. Dragging a tile with
  the mouse (8 px before a press becomes a drag) reorders the machines
  (`PortalLayout.machineOrder`). Touch dragging reorders in **Wrap list**,
  whose tiles set `touch-action: none` so the browser cannot take the
  gesture as a pan and cancel the drag; in **Scroll** they leave panning on.
  Keyboard users can reorder in Settings > Machines.
- Changing the filter is presentation only. It never closes a transport or
  a node scope.
- The fixed **Orkestrator** row in the full sidebar counts all machines and
  their known environments, including those hidden by the filter. It uses the
  latest available rows for offline machines and excludes project homes, as
  repository headings do. A total is stated exactly only when every source is
  complete: while the local list is still loading, a machine has never been
  read (whatever its connection state) or a machine's summary was capped, the
  environment count is a lower bound (`3/16+ environments`), or is left out
  while nothing is known. Until the portal's roster has been read
  (`rosterKnown`) the machine count is left out too; a backend without the
  portal counts only this machine. The compact sidebar keeps just the icon.
- **Active environments beside the total.** Every environment count in the
  sidebar reads `active/total` (`8 machines · 8/19 environments`): the
  Orkestrator row, repository headings, the single-machine project badge and
  its hover card, the activity list's heading and project search results. An
  environment is active exactly when its row shows the turning ring:
  `isEnvironmentRowWorking` in `environment-row-model.ts` is the rule the row
  itself uses, so never count from another status. Running, idle, waiting,
  finished, stopped, deleting and unreachable environments count in the total
  only. This window's own rows are read through `useWorkingEnvironmentIds`,
  whose set keeps its identity while its members are the same; other machines'
  rows are read from their summaries (`useEnvironmentWorking`). Both leave out
  an environment with an action in flight from this client
  (`sidebarActionStore`), whose row shows a spinner instead of the ring. A
  changed count draws no other row: `EnvironmentItem` and
  `RemoteEnvironmentItem` are memoised, the latter by value, since a summary
  read replaces every environment object of its machine. Screen readers and the
  hover card get the count in words (`8 of 19 environments active`).
- **The full list** (`RepositoryEnvironmentList`, design EL01) has one heading
  per repository and every environment listed flat beneath it, whichever
  machine it is on; each row's status marker carries its machine's colour.
  There are no per-machine or per-project sub-headings. A project that
  reports no repository is a heading of its own. A machine the filter hides,
  or that is not connected, takes its rows with it; its entries keep their
  place for when it is back. Notices for a listed machine (unknown outcomes, a
  truncated list) sit above the list. The projections live in
  `environment-list.ts` and `aggregate.ts` and never merge records. Earlier
  builds offered **By machine**, **By project** and **By repository**
  groupings here; a stored grouping from them opens this list.
- **Ordering** ("Order environments" in the sort menu, only with more than one
  machine; `machineViewStore.environmentOrdering`): **By machine** (the
  default) lists each machine's environments together in machine order, each
  in its machine's own order; a drag moves a row only within its own run (one
  project on one machine), is refused outside it, and is written to the owner
  as a move before or after an anchor in the current order (`arrange_environment`). **Manual** keeps one order per repository on the
  command node (`PortalLayout.environmentOrder`, keyed by repository identity,
  entries by environment key), so it survives restarts and is shared by every
  client. A drop replaces one repository’s order through
  `update_repository_environment_order`. The command node rejects an order
  that would exceed the storage limit and keeps all saved positions. A command
  node that does not advertise Manual ordering uses By machine. The menu
  keeps both choices visible and disables Manual while the capability check
  is pending, after a failed check, or when the backend lacks support. Its
  note is available from the focusable By machine option and explains the
  state, including when to reconnect or update the backend. Activating the
  checked fallback keeps the saved preference, so Manual resumes when
  support returns. In Manual ordering, a row can go
  anywhere in its repository. Until the user arranges a
  repository it is the by-machine order; a new environment goes after the
  last one of its own machine there; a drag among the rows a filter shows
  leaves hidden machines' rows in their slots (`placeShown`). Positions are
  kept while a machine is offline, truncated, or still loading its
  environment lists. A confirmed deletion stops affecting insertion positions.
  Switching back
  to By machine keeps the manual order for next time. Repository headings are
  dragged to reorder repositories (`repositoryOrder`).
- **Sorting** keeps **By project** (the list above) and **By activity**, one
  list across the selected machines, with an **Order** radio group.
- **Project order** ("Order projects" in the sort menu, shown with By project;
  `uiChromeStore.projectSortOrder`): **Manual** is the dragged order above.
  **Most recent** (the default) puts the project or repository interacted with
  most recently first (`apps/web/src/lib/project-recency.ts`):
  the newest user interaction in its environments, project homes included,
  the newest creation of one of its environments, or user prompt to its
  coordinators, across every machine it is shown on.
  Accepted composer prompts, newly queued prompts, submissions in tracked
  agent terminals and successful editor saves record an environment's
  `lastUserInteractionAt`. Creation counts too because an environment created
  with an opening prompt has it sent by the backend's launch, which records no
  interaction; without it a new environment, on any machine, left its project
  at the bottom until the first follow-up.
  Node summaries relay those timestamps and each project's last coordinator
  prompt. Older nodes and records can omit `lastUserInteractionAt`; their
  environments are dated by creation. Folders stay together and sort by their
  newest member.
  Undated projects come last, and ties keep the manual order. A project or
  heading that changes place slides there (`ReorderAnimatedItem`, the same
  movement as the activity list's rows; none under reduced motion). Headings and
  projects cannot be dragged while it is chosen, and the manual order is kept
  for when Manual is chosen again. A single-machine window offers the same
  choice; compact keeps the manual order.
- **Compact** is the other sidebar view, also offered in a window that names
  no machines; the menu's **Sidebar view** section offers **Full list** and
  **Compact**. See [Compact sidebar](#compact-sidebar).
- Repository grouping uses only a sanitized `host/owner/name` hint derived
  from the project's Git URL (`repositoryHint`), or an explicit mapping
  argument. Names, paths and branches never group projects.
- A repository heading is a 32 px tile in `repositoryTileColor` (the command
  node's colour while it has a copy, else the colour of the machine it opens
  the coordinator on), `owner/` muted then the repository name, and the
  subtitle "N machines · N environments", or only "N machines" when it has no
  environments. The tile shows `repositoryIcon`: the command node's icon
  for its copy of the repository (none means the house, even when another
  machine has one), else, when the command node has no copy, the first icon in
  machine order. The tile sits in `CoordinatorActivityIcon`, as a project
  header's icon does. It spins while the coordinator the heading opens works
  and shows a halo while it waits. `repositoryCoordinatorActivity` reads the
  bound machine's store or the target machine's project summary. The
  heading's name and title add "Coordinator
  working" or "Coordinator waiting for you". Its members' project-home
  activity buttons follow the name.
  A **+** button labelled "New environment in <repository>" follows them,
  always visible, and opens the window's New Environment dialog aimed at the
  member the heading opens
  ([command-nodes.md](command-nodes.md#opening-an-environment-on-another-node)).
  A chevron sits to its right at the row's right edge, with the same icon
  and desktop styling as a folder heading's. On narrow viewports or with
  a coarse primary pointer, both repository actions are 40 × 40 px. The
  chevron is labelled "Collapse project <repository>"
  or "Expand project <repository>", reports `aria-expanded`, and only shows
  or hides the repository's environment rows (it never opens, drags or
  creates). The heading itself, which opens, carries no `aria-expanded`. The
  context menu's Expand/Collapse and the keyboard (Left collapses and Right
  expands the focused heading) drive the same collapse state, which
  `machineViewStore.collapsedFolderKeys` persists. Right-clicking the
  heading opens its menu, which acts on the member the heading opens and
  names its machine: Open Coordinator (absent where the coordinator is
  gated), Open board, Open repo on GitHub, Repository settings, New
  environment, New environment on each other machine with a copy (in machine
  order, like the tiles), Copy to
  Machine…, Expand/Collapse and Delete project on that machine. Settings,
  creation, copying and deletion are disabled while that machine is not
  writable, as on a project header.
- A project's page reopens on the tab it was last left on (Home, Coordinator,
  Kanban, Linear and so on). Each node's `uiStore` keeps the last tab per
  project (`projectBoardTabs`, newest first, at most 200, persisted with its
  collapsed projects). Both project selection and environment-targeted project
  selection restore it; environment opens carry the same `landingTab` fallback.
  On a directly connected leaf, a remembered Coordinator falls back to Home
  until that project's coordinator gate has been explicitly opened. A project heading, a
  repository heading, a compact icon and a project search hit therefore send
  only a `landingTab` (`WorkspaceRequest.landingTab`): the tab for a project
  with none remembered. Explicit navigation still sends `boardTab`, which
  always wins: Open Coordinator, Open board, a ticket opened on its board, a
  project home opened on Home.
- Leaving an environment for cleanup (Delete, Cleanup, Merge & Cleanup, or a
  backend teardown such as Auto-merge & Cleanup) normally opens the
  environment's project. In repository and compact views, cleanup on an
  in-tree leaf opens the command node's matching repository on Coordinator
  (matched by `repositoryHint`). If the command projects are still loading,
  the leaf project opens immediately and the Coordinator opens when the
  match arrives, provided the user has stayed on that project and tab.
  With activity sorting or no matching repository, the project's workspace
  is the destination. The action bar leaves Home selected until the Home
  cleanup transition itself is observed.
- If the desktop window is connected directly to a backend in leaf mode, it
  can open the matching Coordinator in a new window through this device's
  verified, connected controller connection. The controller it heard from
  most recently is preferred when it has a match. A browser bound directly to a leaf, or
  a desktop with no reachable saved controller holding that repository,
  lands on the leaf project. The coordinator gate still describes where
  the leaf is controlled.
- The project page's tab row ends, at its far right, with a **machine
  dropdown** (`ProjectMachineSwitcher`) whenever another machine has a copy
  of the project's repository (matched by `repositoryHint`, the same match
  the Build launcher and Linear connect dialog use, `linear-machines.ts`).
  The dropdown stays visible when the tabs scroll. On phones it appears in
  Tools while viewing a project. Matching uses loaded project records from
  warm and live scopes when available and node summaries otherwise.
  It lists only those machines, in the sidebar's machine order (as every
  list `linearMachineTargets` feeds does), with the one
  shown selected and a machine that is not connected disabled. Picking one
  opens that machine's copy of the project on the same tab
  (`openMachineWorkspace` with `boardTab`), so Home on the command node
  becomes Home on the leaf. A project with no checkout there has no Home, and
  lands on its Coordinator (`useProjectHomeActivation`).
- Activity order offers **Priority order** (the default for both local and
  federated lists), **Newest first**, and **Oldest first**. Every order keeps
  merged environments below unmerged ones and, within each, working environments
  below the others. Within those groups priority puts unread work first, then
  waiting and idle, newest first within each; the other two order by time alone.
  A machine that predates `prState` in its summary sends none, so its merged rows
  stay with the unmerged ones. The local list, the federated list and `orkestrator environment list --sort`
  share one comparator (`@orkestrator/protocol/environment-activity-order`), and
  this machine's rows rank the activity they display in both lists, so an active
  build counts as working. All three orders use `lastActivityAt`, the time of actual user/agent
  activity, independent of snapshot writes and lease refreshes; priority alone
  falls back to the activity snapshot timestamp for a record without one (an older
  remote backend). Missing or invalid activity times follow dated rows in Newest
  first and precede them in Oldest first. Federated ties use backend ID, project order, environment order, then
  environment ID; local ties use project order, environment order, then environment
  ID; the CLI keeps the backend's order. Timestamps come from different clocks, so
  this is a presentation sort only. The selected order is persisted and applies
  when filtering to one machine too.
- `EnvironmentStatusMarker` sits immediately before every environment name:
  federated rows and the bound machine's `EnvironmentItem`. Its 8 px
  `MachineDot` center sits inside a 16 px ring, without a separate outline. While
  working the ring is a spinner fading from light grey to nothing, in the
  marker's own shape; while waiting for input it is a halo pulsing yellow. The
  machine colour stays steady throughout the animation; clients without a
  machine identity use a neutral center. Under reduced motion the spinner holds
  still. Stopped environments have a faint outline, while running idle
  environments have no halo. Local
  environments use a circle and containers a square. An unavailable machine's
  rows are dimmed and read "Connection lost; last observed …", never "stopped".
  The dot is decorative when the label names the machine, and an image otherwise. In
  forced-colours mode the center uses `CanvasText`; working and waiting keep
  static 2 px `CanvasText` outlines (solid and dashed respectively), while
  inactive and idle halos are hidden. Machine dots keep an outline and compact
  badges show the name. "Compact machine labels" reduces labels to the dot plus
  a tooltip.
- The window's Alerts tab combines local environments and current machine
  summaries, including projects hidden by sidebar filters. A summary can
  include a lifecycle failure flag, the time of the newest failure without a tab
  (`environmentFailureAt`), up to 32 tab references for waiting or failed
  sessions, up to 32 for finished work nobody has viewed (`finishedTabs`;
  `environmentFinished` when no tab owns it), and up to 32 Claude tmux tabs
  showing a prompt with when each prompt appeared (`waitingTmuxTabs`), listed
  even while a sibling tab keeps the environment working. It also lists up to
  32 requests that no agent state shows (`userRequests`: credential requests,
  interaction cards, commands stopped at a prompt, and setup commands that need
  approval) by id, kind, tab and time. The owner keeps those on the environment
  record as they are asked and settled (`environments/pending-requests.ts`). A
  failure or a finish that no tab owns is listed beside the tabs' own, each
  with its time (`environmentFinishedAt` for a finish). The failure is the newest
  without a tab, whether the environment's own or that of a session no tab owns
  ([unread-attention.md](unread-attention.md#what-the-mark-holds)). Finished work has its
  own field because an older reader takes every `alertTabs` entry for something
  that waits or failed; a machine that predates the field lists none. A failed tmux turn is attributed to its tab. The
  question itself and error text stay out of these fields. While an
  environment waits, Alerts reads the owner's registry on subscription and
  on its push frames to locate the tab and interaction. It does not poll. A
  remote machine's frames reach it only while that machine's scope is open
  in the window; otherwise the next summary change triggers the read.
  Account changes (Cursor's sign-in, sign-out and API key included),
  reconnects and a window focus at most once a minute refresh the owner's
  sign-in status. A signed-out host login keeps its alert after the user
  switches to another account. A question shown before its tab is known
  opens that tab once the registry names it, within 15 seconds, unless the
  user goes elsewhere first. Reading or dismissing an alert is kept in the
  window's stored history. Browser tabs on one origin merge each other's
  choices through it; the desktop app's windows each have their own storage, so
  they share the choices about alerts still raised through Electron's main
  process. The
  active issue retains that choice until it clears or a new occurrence
  replaces it; a read that briefly misses an issue does not bring a
  dismissed one back. A machine removed from a roster that was read retires
  its alerts. Alerts keeps the newest 500 resolved rows; finished work leaves
  none, so it goes once viewed.
- **The alerts pane, the title bar and the app icon** read one list, so they
  cannot disagree. `@orkestrator/protocol/attention-list` decides what in one
  environment needs the user, for the window and for the coordinator's
  `list_waiting_on_user`. `AlertObserver` turns that into the window's rows
  (`alertsStore`), and `apps/web/src/lib/attention-list.ts` decides which rows
  each filter lists and which still count. Use `rowsForFilter`, `needsUserNow`,
  `rowsToVisitNext` and `alert-navigation.ts` for anything else that walks the
  list.
  - **Send and go to next** (`next-attention.ts`,
    [the key and the menu](keyboard-shortcuts.md#send-and-go-to-next)) walks it
    too: questions, then failures, then finished work, oldest first in each,
    over every machine. It leaves out accounts, the tab the message was sent
    from, machines that are not connected and alerts that lead to no tab
    (setup approval, an environment's own failure, work no tab owns, what an
    automation reported, a deletion that did not finish, a coordinator that
    stopped). An
    agent's wait whose tab the owner has not named yet is kept: it opens the
    environment, then the tab. If the first choice was settled or its machine
    dropped while the message was sending, the next one chosen opens instead.
    With none left, a brief notice says so and the tab stays; it also says
    when the alerts still list something that is not in a tab.
  - The pane's filters are Needs you (questions, failures, accounts and what
    automations reported), Questions, Failures, Accounts, Automations
    ([automations.md](automations.md#telling-someone)) and Finished, each with
    its count. The
    choice is kept per window (`alertsFilterStore`).
  - A question counts until it is answered, even after it was opened, and
    cannot be dismissed while it is asked: hiding it would clear the app icon
    while the agent is still stopped. The requests in `userRequests` are
    questions too, setup approval included. A failure or an account counts
    until it is read or dismissed. Finished work counts only in its own filter.
    A dismissed row is listed and counted nowhere.
  - An environment that was deleted but whose files could not all be removed is
    a failure as well ([environment-deletion.md](environment-deletion.md#telling-the-user)).
    Its record is gone, so it is read from the machine's cleanup records, opens
    nothing (a click shows its full text) and is no environment for the app icon.
  - A project coordinator that is no longer woken although its standing
    instruction is active is a failure too, read per machine with
    `list_stopped_coordinators`
    ([coordinator.md](coordinator.md#waking-an-idle-coordinator)). A click opens
    the coordinator. It is no environment for the app icon either.
  - The title bar shows the Needs you count. The app icon shows how many
    environments, over every machine, have a question or a failure that
    counts, each once; accounts belong to a machine and are left out.
  - Every desktop window reports its environments' keys to Electron's main
    process (`window-attention-report.ts`, `attention-ipc.ts`,
    `attention-badge.ts`), which badges the size of their union, so windows
    never add up. A failure read or dismissed in one window is settled in the
    others, so none keeps the badge lit. A closed window is
    forgotten, and with no window open there is no badge. macOS and the Linux
    launchers that support a count show it; elsewhere nothing happens.
  - An empty filter says there is nothing of its kind only once every source
    answered: the observer records which environment and account reads are
    loading or failed (`AttentionReads`), and the pane shows a skeleton, or
    names what could not be read with a Retry. Retry reads whatever failed
    again: the project list, a project's environments, the machine roster, the
    settings or the accounts. A sign-in check that cannot tell counts as
    failed, except for Pi and OpenCode, whose keys may be where no check looks.
    A machine whose summary was cut short is named, as some of its alerts may
    be missing. A machine that is not connected
    keeps its last known rows, still counted and marked unavailable.
- **Desktop notifications** come from `environment-attention` events, each
  behind its own setting: questions and failures on, finished work off at
  first. Every agent failure raises an event, whatever the unread badge
  already shows, except that the turns one update or restart cut off raise a
  single, silent one, which that machine keeps until a window asks for it
  ([unread-attention.md](unread-attention.md#planned-stops)). A notification names only the project and environment, and
  opens the event's `tabId`. Without one it opens the tab listed with the
  event's own time, or else the environment alone. None is shown for an
  environment on screen in the focused window, a credential request's included;
  that request still plays its sound, since its tab may be hidden. Events that
  arrive before the settings are read wait for them. The desktop app's
  windows cannot see each other's notifications, so each asks the main process
  first and one of them shows it.
- A row that needs the user has a second line under its name
  (`EnvironmentAttentionLine`, decided by `environmentRowModel`'s `attention`),
  so a list of agents shows which one to open without opening each. A running,
  reachable agent waiting for input reads "Waiting for you · 8 min" ("Question
  for you" when its unread reason is a question), and then names the request
  once its machine reports it: "Needs approval: Run bun install · 5 min",
  "Question: Which API should this use? · 2 min", with "· 3 waiting" when
  several are pending. Unread work it is no longer blocked on reads "Agent
  failed", "Asked a question", "Setup needs your approval" and the like, from
  the record's `unreadReason` (relayed for another machine as the summary's
  `unreadReason`). The words are one table, `lib/attention-words.ts`, which the
  attention pane, the message on opening and the desktop notification read too.
  A failure reads "Agent failed" when a tab failed, "Build failed" when the
  record says a build did (`unreadEnvironmentFailureSource`, the summary's
  `environmentFailureSource`), and "Failed" when its machine names neither, as
  one on an older version does (`failureWords` in the protocol, shared with the
  coordinator's list). With a stored reason it reads "Agent failed: usage limit
  reached" or "Build failed in the Review step", and work an update or restart of
  Orkestrator cut off reads "Interrupted by an app update", in amber. The reasons,
  their sources and what older machines show are in
  [unread-attention.md](unread-attention.md#why-it-failed). The bell is announced
  with the same words. The message on opening the environment names the failed tab
  as the tab strip does (`agentTabTitle`), follows it when the conversation's
  title loads, and does not say to open a tab that is already on screen. A row whose machine is unreachable reads "Agent failed · last
  known", without the failure colour, and opens the environment alone.
  A plain unread finish (`agent_finished`,
  `terminal_finished`) has no line: the amber bell beside the name marks it,
  and activating the row or clicking its bell opens the newest matching unread
  tab still in the owning machine's restored layout, or the open Notes tab of
  a build that finished after that result (`newerBuildNotesTab`, by the finish
  time the build's node recorded). A build whose finish time is not
  yet loaded in the window is read first. The Notes open once per completion:
  they do not clear the older result's bell, so later clicks keep the tab the
  user chose until another result or build finishes. A session's bell clears
  after its result renders. If the finish only identifies the environment,
  as current terminal completions do, the row opens the environment on its
  restored tab. A waiting
  native tab gets a line even while a sibling keeps the environment working.
  Project-home activity buttons show the same request summary in activity
  view and in their compact tooltip. Clicking selects the environment,
  focuses the tab and reveals the named request once the card renders.
  When the request has settled, focus stays on the tab. A generic line opens
  the environment when no tab is known.
  The request comes from the owning machine's agent registry, read with
  `includePending` only while the row waits: the backend asks only tabs it
  observes `waiting`, through the bounded, cached pending-interactions read
  `attention.list` uses, with up to eight concurrent reads and one 2 s deadline
  per snapshot. The row retries missing detail with backoff and refreshes
  when the owning node reports session changes or reconnects. Each request becomes
  `AgentPendingInteractionSummary` (`summarizePendingInteractions`): a fixed
  label per kind and, as detail, a question's first prompt or an approval's
  title, on one line and at most 120 characters. Secret questions, MCP forms,
  links and plans show a fixed label. Codex command, network, file and
  permission approvals each have a fixed label. Bodies, options, URLs and
  answers stay in the interaction card. A machine that predates
  `includePending` keeps the generic wording.
- A click on a failed row, its line or its bell opens what failed
  (`WorkspaceWorkTarget` `failure`, resolved by `lib/failure-navigation.ts` on
  the environment's own node): the newest failed tab still open, scrolled to
  its error; the build that failed then, with the project's builds read afresh
  and cancelled ones left out, or for a failure nobody attributed the build or
  review that failed within two minutes of it; else the environment as it was.
  A failure in a review's own session, which has no tab key, comes from the
  environment's record: the row's click includes it (`seenAt`), and a
  notification finds it by its time. It is cleared once its fix or review tab
  is on show in a foreground window. A failed tab that was closed is decided
  from the saved layout: its failure is cleared, since no tab can show it, and
  the message says so unless a newer failure opened. The message on
  opening names the failed tab and is shown once per failure in a client
  (`shownFailureStore`). "Mark as read" in the row's menu
  (`lib/unread-clearing.ts`) clears what the row showed when it was chosen; a
  later failure moves the activity token, so it stays unread. So does work past
  the owner's bound of 32 unread sessions (`unreadSessionOverflow`): the only
  write that clears it carries no token and would erase a later failure too.
- A row of the bound machine selects in place. A row of another machine opens
  its machine's workspace; its actions menu adds Open workspace and Copy link to
  the actions every row has, and disables writes while the machine is not
  writable.
- `FederationEffects` handles `?resource=<encoded {b, e|p}>` links
  (`encodeResourceLink`). The link names a machine and a resource, never a
  route, port or token. A link for an unsaved machine offers to add a
  connection instead of resolving against this window. The same component
  shows attention toasts ("Waiting for input", "New completed work") for
  other machines, deduplicated by machine-qualified key.
- The project search (⌘K, and the sidebar's search field, which opens the
  same dialog) searches every machine in one merged list; see
  [Project search](#project-search).
- Settings pages show a scope banner: **All machines** for Machines,
  **Backend: name** for everything else, which always targets the window's
  bound machine.

### Sort menu choices

The command node keeps the sort menu's five choices (`environmentSortMode`,
`projectSortOrder`, `activitySortOrder`, `environmentOrdering`, `grouping`;
`@orkestrator/protocol/sidebar-view-settings`), so a phone that reconnects, or
any other client, shows the list as the user left it.

- **Storage.** `get_sidebar_view_settings` and `update_sidebar_view_settings`
  (`config` domain) read and patch one row. Only fields the user chose are
  stored; the rest take `SIDEBAR_VIEW_DEFAULTS`. Each change announces
  `sidebar-view-settings`.
- **Client.** `lib/sidebar-view-sync.ts`, mounted by `AppShell`, mirrors them
  into the two window stores. It reads at start, after a reconnect that lost
  events, on the hint and on the periodic safety check. The stores' localStorage copy is only
  what a start shows until the node answers. A choice applies at once and stays
  pending until it is saved: a failed save is retried after 1, 5, 15 and 60
  seconds, then at the next read. Unsaved choices are also kept in localStorage
  (`sidebar-view-pending`), so a reload while disconnected saves them later.
- **What counts as a choice.** The stores' setters report each choice
  (`lib/sidebar-view-choices.ts`) with every field the action asked for, one
  that already had that value included: **Full list** saves both the view and
  the project sort. `setState` is not a choice and is not saved.
- **Revealing a project** from the search shows the full list for as long as
  the project stays highlighted, without changing the choice
  (`revealedProject.view`). Code that needs what is on screen reads
  `lib/federation/shown-sidebar-view.ts`, not the stores' fields.
- **Earlier choices.** A browser offers what it had stored before once
  (`onlyUnset`, marker `sidebar-view-imported`), which never replaces a stored
  choice. A stored **Manual** project order is not offered: earlier builds
  wrote it as the default, so it is no sign of a choice.
- **Device limits.** The phone layout shows the full list whatever
  `grouping` says, so **Compact** chosen on a desktop does not change it.
- **Older command nodes** answer `unknown-command`. The choices then stay in
  the browser, as before.

### Compact sidebar

Compact (`grouping: "compact"`, kept with the [other choices](#sort-menu-choices)) makes the
sidebar one large icon wide (56px), listing only top-level repositories.

- **The list** is `compactRepositories`: the repository list's tree, one icon per
  group, so a repository on several machines is one icon. A project that reports
  no repository is its own icon. A window that names no machines lists its own
  projects, folders flattened away. Every connected machine counts: the machine
  filter's controls are not on screen, so it does not apply here (it is kept for
  the full list).
- **An icon** reuses `CommandNodeHomeIcon` (`repositoryIcon`, as a repository
  heading has; a repository with none shows the house tile) inside
  `CoordinatorActivityIcon`. Its outline is `repositoryTileColor`,
  also as on a heading: the command node's colour while it has a copy of the
  repository, else the colour of the machine whose coordinator a click opens. The
  name is the accessible name, and the rail draws no text of its own.
- **The popover.** Resting the pointer on an icon (or focusing it from the
  keyboard) slides out a popover beside the rail (`CompactRepositoryPopover`,
  on the shared `HoverPopoverPanel`): the repository's name and status words,
  then its environments exactly as the repository list draws them under its
  heading. Rows come from `RepositoryEnvironmentRows`, which orders them with
  `orderRepository` (by machine or manually, as the list is set) and draws them
  through the list's own row components, so markers, activity, unread dots and
  clicks match; only dragging is off. A window that names no machines lists
  its project's rows from its project group's environments. A repository with
  no environments says so. Only one popover is shown (`useHoverPopoverGroup`):
  the first waits a short hover-intent delay, moving to another icon swaps it
  at once while the pointer controls the popover, and it closes a moment after
  the pointer leaves both the icon and the popover. A strip joins them across
  the gap. Keyboard focus in the icon, rows or a nested menu holds the popover
  open while the pointer moves. Modifier clicks select rows within the open
  repository, and closing or switching the popover clears that selection.
  Choosing an environment opens it and closes the popover; clicking the icon
  still opens what it did. From the keyboard, Right moves into the popover, Up,
  Down, Home and End move among its rows, Enter opens one, and Escape, Left or
  Tab past either end close it and return focus to the icon. Under reduced
  motion it appears and disappears without the slide.
- **Opening** a repository goes where its heading goes (`openRepository`), and a
  project with no repository where its row goes. The icon of whatever project is
  shown is marked selected, and the sidebar stays compact. For another node's
  workspace compact counts as `repository` (`windowGroupingFor`,
  `lib/federation/window-grouping.ts`), since it links a repository's projects
  the same way.
- **Status** is `compactRepositoryStatus` over each member's facts, read from what
  its project row reads: this window's stores for its own, the node summary for
  another machine's. The ring spins while the coordinator the icon opens,
  any project home, or any ordinary repository environment (including an active
  build) works and halos while one waits. The spinner wins,
  as on a row, and the badge then carries the wait. The badge is a dot, never a
  count: amber for unread work, a failed agent message or that hidden wait, cyan
  for unread agent mail.
- **The header** is only the sort icon, whose menu has no sort section and offers
  every list, including **By activity**, so compact can be left with a mouse. The
  search bar is not mounted, so ⌘K does nothing and is not held for later. The
  footer actions stay, stacked. A multi-selection is cleared, having no rows.
- **Sorting by activity** does not replace compact, which lists environments only
  in its popover, in the repository list's order.
  Both are kept: leaving compact with the activity sort returns to the activity
  list.
- **The phone layout's** overlay has no compact form. It falls back to the
  repository list (or activity list when sorted by activity), and the choice is
  kept for desktop widths. The grouping another node's workspace follows
  (`useWindowGrouping`) is the displayed list's.

**Rotating views.** ⌘⇧D / Ctrl+Shift+D (`rotate-sidebar-grouping`) moves
between the full list and compact (`nextSidebarView`), keeping the sort, so
sorted by activity it moves between the activity list and compact. The phone
layout has no compact, so there it does nothing.

**Width.** `useSidebarPanelMotion` moves the panel between full, compact and
hidden, so showing and hiding animate too and the panel stays mounted. `index.css`
transitions the panels' `flex-grow` for 180ms, only while the group carries
`data-sidebar-width-animating`; a held resize handle turns that off, as does
`prefers-reduced-motion`. For the duration, the sidebar's and the main column's
content are held at the larger of their start and end widths and clipped by
their panels (`sidebarMotionPins`). A hidden sidebar has no resize handle, so
showing mounts it and hiding removes it on release; the main column's hold
includes the handle's width for those changes, or the column would be laid out
once more when the handle comes or goes. So a terminal or editor is laid out at most
twice instead of on every frame, and its PTY is resized at most twice. A frame after
the release one `resize` fires, because a native preview follows its host only on
a resize. A native preview therefore stays put during the transition and moves
when it ends. Waiting that frame makes a terminal's fit from this event and from
its own `ResizeObserver` a single fit.
`e2e/agent-testing/sidebar-width-consumers.spec.ts` measures a real terminal and
Monaco editor through these changes.
The handle is disabled in compact. The full width is kept in
`uiChromeStore.sidebarWidth` (the window's chrome, shared by every node) while compact or hidden, so it returns on leaving, across
reloads too.

### One presentation for both paths

A machine's projects and environments look the same whether the window is
bound to that machine or shows it through a command node. Each piece is one
component with two thin adapters:

| Piece | Shared component | This window's adapter | Another machine's adapter |
| --- | --- | --- | --- |
| Environment row | `EnvironmentRow`, drawn from `environmentRowModel(facts)` | `EnvironmentItem` (`localEnvironmentRowFacts`) | `RemoteEnvironmentItem` (`nodeEnvironmentRowFacts`) |
| Row frame (grip, selection, offline dimming) | `SortableEnvironmentRowFrame`, `activityRowClassName` | `SortableEnvironmentItem` | `RemoteSortableEnvironmentItem` |
| Delete confirmation | `EnvironmentDeleteDialog` | through `EnvironmentRow` | through `EnvironmentRow` |
| Attention line (what a waiting agent needs) | `EnvironmentAttentionLine`, `environmentRowModel` | `EnvironmentItem` (`LOCAL_AGENT_SUMMARY_SOURCE`) | `RemoteEnvironmentItem` (`nodeAgentSummarySource`) |
| Project header (single-machine list) | `ProjectGroupHeader` | `SortableProjectGroup` | none: the multi-machine list has repository headings only |
| Repository heading and its rows | `SortableProjectFolder`, `RepositoryEnvironmentList` | `BoundEnvironmentRendering` (`HierarchicalSidebar`) | `RemoteSortableEnvironmentItem` |
| Project home activity | `ProjectHomeActivityButton`, `projectHomeStatus` | `ProjectHomeActivity` | `RemoteProjectHomeActivity` |
| "Creating…" rows of this window's creates in flight | `PendingEnvironmentRows` (`stores/environmentCreateStore.ts`) | `SortableProjectGroup` | `RepositoryEnvironmentList`, visible below collapsed repository headings |
| Compact icon status | `compactRepositoryStatus`, `projectHomeStatus` | `useCompactStatuses` | `remoteMemberFacts` |
| Compact popover rows | `RepositoryEnvironmentRows`, `SortableEnvironmentRowFrame` | `BoundEnvironmentRendering` (`HierarchicalSidebar`) | `RemoteSortableEnvironmentItem` |
| Activity list | `ActivityEnvironmentList`, `compareActivity` | `HierarchicalSidebar` | `FederatedActivityList` |
| Empty project list | `SidebarEmptyState` | `HierarchicalSidebar` | `RepositoryEnvironmentList` |
| Drag card | `SidebarDragOverlay` | `HierarchicalSidebar` | `RepositoryEnvironmentList` |

The adapters only gather facts (from this window's stores, or from
`NodeEnvironmentSummary`/`NodeProjectSummary`, which for a warm or live node
are its scope's records in the summary's shape,
[Summaries and scopes together](#summaries-and-scopes-together)) and actions. When changing what a
row, header, badge, icon, menu, hover card, filter or sort shows:

- Change the shared component or the model, not an adapter. A new fact goes in
  `EnvironmentRowFacts`, which both adapters must then supply.
- If another machine's adapter needs data it does not have, add a bounded,
  optional, content-free field to the node summary (`node-summaries.ts`) and to
  the machine's summary read (`get_environment_snapshots` with
  `includePrMonitorHealth`), so older machines degrade to the previous display.
  If the field changes on an event other than an environment change, make
  `NodeReadModel` re-read on it (agent mail does). If only the summary read
  adds it (it is not in the node's ordinary environment record), list it in
  `SUMMARY_ONLY_ENVIRONMENT_FIELDS` (`scope-overlay.ts`), so a warm node's row
  keeps it from the summary.
- Add a case to `environment-row-model.parity.test.ts`, which feeds one
  environment through both adapters and requires the same row, or a rendering
  test to `remote-row-parity.test.tsx`.
- The only intended differences follow from the row being on another machine:
  clicking opens that machine's workspace, "Open workspace" and "Copy link"
  exist, writes are disabled while it is unavailable, and items that need this
  window's own host ("Copy
  address", "Copy initial prompt", "Merge PR", the clickable port, the
  design-canvas deletion notice) are absent. "Merge PR" opens this window's
  action-bar merge dialog for the environment (`mergePrRequestStore`), so it
  exists only where that dialog can act.
- A machine tile's tooltip gives the machine's version when it differs from
  the command node's, along with the domains it lacks. A green up arrow
  outlined in black marks an available update. Start updates from
  **Settings > Machines**. Every adapter supplies `MachineView.release` from
  the command node's summaries. See
  [Keeping the fleet current](host-updates.md#keeping-the-fleet-current).
- Container actions are gated by the machine's own Docker availability, which
  its summary read stamps on every row (`dockerAvailable`, from a 30-second
  cache of `check_docker` answers and a bounded probe). A machine that predates
  the field sends none, and its rows treat Docker as available, as before.
- Multi-select is the same for every row, whichever machine owns it
  (`lib/sidebar-selection.ts`). Cmd/Ctrl-click toggles a row and Shift-click
  selects a range, without opening anything. A range runs over the rows as
  drawn (read from `data-environment-selection-id`), so it follows every
  grouping, sort and filter and skips what is collapsed. A selection holds this
  window's rows by environment ID, which is what its stores use, and another
  machine's by node-qualified key, because the same ID can exist on two
  machines.
  A delete in flight cannot be selected. A failed merge cleanup can, on either
  path, so a bulk delete can retry it: `deletionRetryable` on the node summary
  (an optional boolean; a machine that predates it keeps such a row unselectable)
  and `isLocalDeletionRetryable` on this window's rows.
- Bulk Stop, Restart and Delete resolve each selected row to its owner
  (`lib/federation/selected-environments.ts`) and send it through the same path
  as that row's own action (`useSelectedEnvironmentActions`). An environment on
  an unavailable machine is skipped and reported, and the delete confirmation
  names each environment's machine. A row that no longer exists leaves the
  selection.

The summary's activity keeps up with the machine's own row. On 2026-11-13
`mise run test:agent:federation:two-profile` (two `dev:test` profiles on one
host, a command node and its leaf, the leaf running real Pi turns against a
loopback model) timed six working and idle transitions, each observed from
before the dispatch or release that caused it. The command node's row
followed the leaf's backend record by 418–894 ms (median 557 ms) and the
leaf's own row by 155–394 ms, through the leaf's `resource-changed`, the read
model's debounce and the clients' re-read, not the 60 s reconcile
([agent-testing.md](../development/agent-testing.md#federation-between-two-profiles-remote-activity-relayed-events)).
How the two paths were merged is in 2190 (retired 2026-11-13; read it with
`git show 17d28238c:docs/todo/cross-cutting/2190-direct-and-command-node-sidebar-parity.md`);
the checks on the user's real machines are in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).

## Project search

`ProjectSearchBar` and its ranking, `searchProjectsAndEnvironments`
(`apps/web/src/lib/project-search.ts`), are the only search over projects and
environments. The ⌘K shortcut and the sidebar's "Search projects,
environments..." field open the same dialog, so they behave identically.
The same dialog is the command palette, which adds actions, settings and
history (open tabs, loaded messages, past sessions) around these results ([command-palette.md](command-palette.md)).

- **Sources.** This machine's rows come from its full stores
  (`localSearchSource`); every other machine's from its summaries, or from
  its scope's stores while the window holds it warm or live
  (`machineSearchSource`, over `useMachineViews`;
  [Summaries and scopes together](#summaries-and-scopes-together)). Both are normalized into
  the same records with the same helpers (`repositoryHint`, `pathName`), so a
  remote row matches on exactly the fields a local row does: project name,
  repository owner/name and repository name (never the host or scheme),
  checkout directory name; and for environments also the environment name,
  branch, type and worktree directory name. The default branch is not a
  match field; it marks an environment on it as `primary`. Project homes have
  no row, as in the sidebar. Other machines are searched only in a
  multi-machine view (`federation.enabled`).
- **One merged list, one row per machine.** Projects and environments from
  every machine share the Projects and Environments sections; a project on
  five machines is five rows. In a multi-machine view every row carries a
  `MachineBadge` (dot and name) and an accessible name naming the machine and
  project (`"telegram-scraper, project on lab3"`, `"run-desktop-app,
  environment of orkestrator-v2 on lab3"`). Remote rows are keyed by machine
  (`<connectionId>:<id>`); this machine's rows keep their plain IDs. "No
  projects or environments match that search." appears only when nothing
  matches on any machine in scope.
- **Ranking.** Most recently used first, across machines, then match quality
  (exact, prefix, substring per token), then: projects by machine (this one
  first, then sidebar machine order) and sidebar order; environments by last
  activity (falling back to creation time). The empty query lists recents the
  same way (8 per section); a query shows up to 50 per section, after
  merging.
- **Recently used.** `machineViewStore.recentKeys` (persisted with the rest
  of the window's cross-machine view state, at most 64) holds node-qualified
  `projectKey` / `environmentKey` values, newest first. This window's own
  selections are recorded from the command node's `uiStore` (`FederationEffects`); another
  machine's project or environment is recorded when it is opened
  (`remoteWorkspaceStore.open`), when the shown node's own selection changes
  (`NodeWorkspaceHost`, `noteNodeSelectionRecents`), or chosen in the search.
  A node that is not shown does not change recency.
  The node's older `recentProjectIds` follow as a fallback. Nothing is written to the window's
  workspace stores, and no remote ID is resolved against them.
- **Filters.** Alt+Down and Alt+Up cycle All / Projects / Environments (then
  the palette's Actions / Settings / History) over every machine. The Filter menu adds a **Machine** group (shown when other
  machines exist): All machines (default), This machine, or one machine, each
  marked offline/stale/loading when it is. Both reset when the dialog closes.
- **Choosing a row.** Selecting a local environment opens it and expands its
  repository when the repository list is active. Search clears a machine
  filter that hides the selected row. A project on another machine opens in
  that machine's workspace. With no remembered tab, a leaf-only repository
  opens on Coordinator, and a leaf checkout paired with the command node
  opens on Home in the repository view. The sidebar expands the repository,
  highlights and scrolls to the heading, and records the project as recent
  (`useRevealMachineProject`). Sorted by activity, the sidebar shows the
  repository list until something else is selected
  ([Sort menu choices](#sort-menu-choices)). A disconnected machine's project has no heading to
  highlight. Environment results open on their machines
  (`openMachineWorkspace`).
- **Offline, stale and loading machines** keep their last-known rows, greyed
  (`opacity-60`) with an offline/stale/loading label, and can still be
  chosen: a project is revealed in the repository list where it can be; an
  environment opens as from the sidebar. While a machine
  in scope is unavailable, loading or truncated the dialog (including empty-query
  recents) says "Results may be incomplete".
- **Only while open.** `useProjectSearchResults`
  (`apps/web/src/components/sidebar/useProjectSearchResults.ts`) prepares the
  sources, the recent keys and the ranking only while the dialog is open.
  The closed hook returns no rows and reads none of its inputs. If the dialog
  stays mounted for exit motion, it keeps its last rendered content inert
  until it detaches. Reopening ranks the current inputs.
  `e2e/perf/project-search-open-perf.ts` measures closed updates, first opens
  after fresh fixture loads, warm reopens and open updates (from to-do 8311,
  retired 2026-11-20). In the original comparison on Linux host A (Intel Core
  Ultra 9 285H, headless Chromium 158, production React, 50 projects), the
  median closed update went from 0.8 to 0.2 ms at 500 environments and from 2.1
  to 0.2 ms at 2,000. The original warm-reopen figures, from button press to
  the first row, were 7.7 to 7.0 ms at 500 and 6.4 to 7.9 ms at 2,000.
  A later run on the same CPU and Chromium version measured ten fresh loads
  per size. Median first open to the first row was 9.00 ms at 500 environments
  and 10.80 ms at 2,000. Median first open to the next frame was 16.20 ms and
  17.10 ms respectively. This run measured the updated palette only.

## Storage namespacing

`desktopConnectionStorageKey(baseKey, node)`
(`apps/web/src/lib/desktop-storage-key.ts`) takes the node the data belongs
to, a `StorageNode` (`{ nodeId, role }`; a `NodeScope` is one, and
`COMMAND_STORAGE_NODE` names the window's command node). Stores call
`nodeStorageKey(baseKey, node)` (`apps/web/src/lib/persistence-keys.ts`), which
adds any one-time move from a legacy key (`PERSISTENCE_KEY_MIGRATIONS`).

- **A leaf** gets `<base>:machine:<hash("machine:" + nodeId)>` in every
  renderer: the key the browser and iOS workspace realms of earlier releases
  wrote in shared origin storage, so a leaf reads its existing state. On
  desktop that form is new (the desktop realms' partitions are abandoned,
  the design report's Decision 13.7).
  A leaf key never adopts the un-namespaced legacy value, which is the
  command node's.
- **The command node** keeps the key it had before nodes were named: in a
  browser the base key, and in Electron renderers (`isolatedViewState`) the identity key
  below, with its adoptions. It ignores the node id, so the key is the same
  before and after the command scope proves its id.

Web annotation local drafts moved to
`orkestrator.web-annotations.local-drafts.v2`, namespaced per node; the
un-namespaced v1 value moves once into the command node's key (plan item
3015).

On desktop the command node's namespace comes from
`window.orkestratorDesktopIdentity`, which the preload reads by synchronous
IPC at page load:

- Local uses `local`.
- A verified machine uses `backend:<installationId>`.
- An unverified HTTPS machine keeps its legacy origin-derived namespace.
- An unverified SSH-only machine uses `connection:<id>`.

A tunnel's ephemeral port never forms part of a key. The first time a machine
is verified, its new key adopts the old origin-derived value, once, if the new
key is empty. `getGatewayBaseUrl` asks the native layer on every call
(`resolveBaseUrl`), because a tunnel can move to another local port after a
reconnect.

## Security invariants

- Every route ends with gateway authentication. SSH login never replaces the
  token (SH-08). The loopback client listener answers `404` for control-only
  routes, and SSH refuses an `endpointRole: "control"` forward (SH-09).
- Host keys are checked with `StrictHostKeyChecking=yes`. A first-use key
  needs explicit approval of a probed fingerprint. A changed key is blocked.
  Identity mismatches are quarantined and nothing is merged.
- Federation IPC rejects senders that are not the trusted renderer URL. The
  renderer supplies only connection IDs, route IDs, a command name of at most
  128 characters, and validated SSH fields. It never supplies a URL, a
  credential or an argv. SSH runs from an argv array with `--` before the
  destination, `shell: false` and no remote command.
- The bearer is injected only for the exact current origin of the scope's
  bound machine, and only under `/__orkestrator/`
  (`getRendererRequestAuthorization`). A window's one hook covers its command
  scope and every node scope it holds, longest matching gateway prefix first
  (`window-request-authorization.ts`).
  Two tunnels on the same loopback host differ by port and never share a
  credential.
- Backend-sourced strings (names, summaries, diagnostics) are bounded and
  stripped of control characters, then rendered as text. Diagnostics redact
  home paths, bearer tokens, users, quoted values and paths. Raw OpenSSH
  stderr stays inside the adapter. Askpass answers are never logged or stored.
- Tokens stay in OS `safeStorage`. When that is unavailable (or Linux
  `basic_text`) they are kept for the session only. The renderer never
  receives a token in a summary.
- Forget is local only. It does not revoke the device, stop the backend or
  delete remote data.

## State vocabulary

Three dimensions are kept separate:

| Dimension | Values | Authority |
| --- | --- | --- |
| Transport (`ConnectionTransportState`) | `disabled`, `connecting`, `authenticating`, `connected`, `reconnecting`, `authentication-required`, `trust-blocked`, `incompatible`, `unreachable` | Client connection layer |
| Identity (`ConnectionIdentityState`) | `verified`, `provisional`, `conflict` | Client, from hellos |
| Freshness (`SummaryFreshness`) | `initializing`, `current`, `catching-up`, `stale`, `degraded` | The command node's read model |
| Activity | `idle`, `working`, `waiting` (backend `agentActivityState`), shown as last-observed while disconnected | Owning backend |

`machineStatusText` shows these as Connected, Catching up, Connecting,
Reconnecting, Sign-in needed, Blocked: verify this machine, Not supported by
this client, Not connected, or Unavailable · last seen ….

## Feature flags

The flags live in the catalogue's `features` and are edited under Settings →
Machines → This device (`setFeatures`). Each defaults to `true`. Turning one off
stops client machinery only, never remote work.

| Flag | Off means |
| --- | --- |
| `federation` | Saved and shown under This device ("Show all machines together"), but nothing reads it today: multi-machine views follow the command node's registry (`federation.enabled`), not this flag. |
| `sshRoutes` | SSH is removed from `supportedRouteKinds`. Live SSH connections hand over, or fail if the machine has no HTTPS route. `connectSsh` and host-key probes are refused. |
| `routeFallback` | Only the preferred or current route is tried. Repeated stream drops never switch routes. |

The hosted browser has no catalogue, so it has no flags and no toggles
(`ClientOptions` renders only where `window.orkestrator.connections` offers
`setFeatures`).

## Known limitations

Plan items that are not implemented, or only partly, as of this change.

- **One renderer per window.** Every node's workspace runs in the window's
  renderer, so there is no process or storage isolation between nodes:
  isolation comes from per-node store instances, the scope provider,
  node-tagged events and the source guards
  ([node-scopes.md](../development/node-scopes.md#rules-the-guards-hold)).
  One out-of-memory takes the whole window. The tier budgets are
  placeholders until per-scope cost is measured, and the iPad has not been
  measured with several warm nodes ([Measured costs](#measured-costs)).
- **Browser and iOS leaves.** A direct session needs the node to answer the
  page's probe (its gateway must accept the page's origin,
  `--allowed-origins`); otherwise the node is relayed through the command
  node. A leaf's loopback and preview URLs use its relay base even on a direct
  route. [Video across nodes](transcript-artifacts-runtime.md#video-across-nodes)
  uses a file-specific alias on the command gateway because a video element
  cannot attach a bearer header.
  Grants live only in the page's memory, so a reload opens new ones; a hosted
  page whose gateway needs a bearer (`apps/web-public`) cannot close its
  grants on `pagehide`, and they expire on their 15-minute TTL.
- **Mobile**: the iOS app shows other nodes in its one `WKWebView`, as a
  browser does. There is no mobile SSH.
- **SSH**: macOS and Linux desktop only; Windows is not qualified; no SSH in
  browsers. Nothing installs or starts a remote backend and there is no SSH
  pairing for the gateway token. No ControlMaster multiplexing. No UI
  removes or rotates a trusted host key: changed-key recovery is manual (see
  [ssh-routes.md](../development/ssh-routes.md)). A ProxyJump hop's key is
  verified by the user's own SSH configuration, outside Orkestrator's
  known_hosts. Askpass prompts go to the focused main window.
- **Grants**: the hello never sends `authorizationScopeId`. Grant equivalence
  is identical token strings, so routes with different tokens never fall back
  automatically; the user picks a route explicitly.
- **Identity conflicts**: two saved entries proving one installation are shown
  as a conflict (and keep provisional identities), and a new address that
  proves an already-saved installation is refused with guidance to add it as a
  connection method. There is no merge or re-pair UI; resolve a conflict by
  forgetting one entry.
- **Summaries** are capped at 500 projects and 500 environments per project
  with a truncation notice and no pagination. Detail beyond them comes from
  reads routed through the command node (`useNodeEnvironment`,
  `node-environment-reads.ts`) or from the node's scope once its workspace is
  open. Last-known summaries
  are kept by the command node's read model, survive its restart, and are
  shown as `stale` while the node is unavailable.
- **Repository grouping** has no UI for explicit user mappings, and backends
  publish no repository hint; the client derives a credential-free
  `host/owner/name` from `gitUrl`.
- **Revocation**: there is no per-device "revoke this device" action (the
  gateway has one shared token) and no revocation signal from the backend.
  The command node keeps a node's last-known summaries, labelled `stale`,
  whatever made the node unavailable, including a rejected credential.
- **Links**: machine-qualified links are a `?resource=` page parameter
  (Copy link on other machines' rows); desktop has no OS URL handler.
- **Route policy**: no "prefer fastest" mode (optional in the plan).
- **Performance**: only the synthetic in-process benchmark is recorded
  ([federation-benchmarks.md](../development/federation-benchmarks.md)); the
  real-backend matrix (p95 approval/completion visibility, bytes per minute,
  multi-client) is not measured.
- **Migration edges**: see
  [federation-migration.md](../development/federation-migration.md). An older
  client sees the version-1 list as it was at migration time.

## Acceptance-ID map

Test names carry the plan's scenario IDs (section 22). Paths are relative to
the repository root. Real-sshd suites run only with
`ORKESTRATOR_SSH_INTEGRATION=1`; see
[ssh-routes.md](../development/ssh-routes.md#real-sshd-integration-test).

Historical map: `federation-runtime.test.ts`, `scripts/benchmark-federation.ts` and
`scripts/qa-federation-browser.ts` were removed with the client-side runtime,
and the observation tests of `connection-manager-federation.test.ts` went
with it. The command-node equivalents are in the requirement matrix of
[command-nodes-plan.md](../development/command-nodes-plan.md#requirement-matrix).

| ID | Tests |
| --- | --- |
| ID-01 | `packages/protocol/src/federation.test.ts`, `apps/web/src/lib/federation/federation-runtime.test.ts`, `apps/web/src/lib/desktop-storage-key.test.ts` |
| ID-02 | `apps/desktop/tests/connection-manager-federation.test.ts`, `apps/desktop/tests/ssh/ssh-route-fallback-integration.test.ts` (real OpenSSH) |
| ID-03, ID-04 | `apps/desktop/tests/connection-manager-federation.test.ts` |
| ID-05 | `apps/web/src/lib/federation/federation-runtime.test.ts` |
| RT-01 | `apps/desktop/tests/connection-manager-federation.test.ts`, `scripts/benchmark-federation.ts` |
| RT-02 | `apps/web/src/lib/federation/federation-runtime.test.ts`, `apps/web/src/components/federation/federation-ui.test.tsx` |
| RT-03 | `apps/desktop/tests/connection-manager-federation.test.ts`, `apps/web/src/lib/federation/federation-runtime.test.ts` |
| RT-04, RT-05, RT-06 | `apps/web/src/lib/federation/federation-runtime.test.ts` |
| OP-01 | `apps/desktop/tests/ssh/ssh-route-fallback-integration.test.ts` (real OpenSSH; lost write not resent after failover) |
| OP-02 | `apps/web/src/lib/federation/federation-runtime.test.ts`, `apps/web/src/components/federation/federation-ui.test.tsx` |
| OP-03 | `apps/desktop/tests/backend-terminal-input.test.ts` (fence survives a route retarget) |
| OP-05 | `apps/web/src/lib/federation/federation-runtime.test.ts`, `apps/web/src/components/federation/federation-ui.test.tsx` |
| OP-06 | `apps/desktop/tests/connection-manager-federation.test.ts`, `apps/desktop/tests/federation-ipc.test.ts`, `apps/web/src/components/federation/federation-ui.test.tsx` |
| UI-01 | `apps/web/src/lib/federation/aggregate.test.ts`, `apps/web/src/components/federation/federation-ui.test.tsx` |
| UI-02 | `apps/web/src/lib/federation/aggregate.test.ts` |
| UI-04 | `apps/web/src/lib/federation/federation-runtime.test.ts`, `apps/web/src/components/federation/federation-ui.test.tsx` |
| CL-01 | `apps/desktop/tests/connection-manager-federation.test.ts` |
| CL-02 | `apps/desktop/tests/connection-manager-federation.test.ts`, `apps/web/src/lib/desktop-storage-key.test.ts`, `apps/web/src/lib/federation/federation-runtime.test.ts` |
| CL-03 | `apps/web/src/lib/federation/aggregate.test.ts` |
| CL-04 | `apps/backend/src/core/backend-profile-store.test.ts`, `apps/web/src/components/settings/machines/MachinesSettings.test.tsx` |
| CL-05 | `apps/web/src/components/federation/federation-ui.test.tsx` |
| CT-02 | `apps/desktop/tests/connection-manager-federation.test.ts` |
| SH-01, SH-05, SH-06, SH-07, SH-10, SH-11 | `apps/desktop/tests/ssh/tunnel-supervisor.test.ts`, `apps/desktop/tests/ssh/ssh-tunnel-integration.test.ts` (real sshd) |
| SH-02 | `apps/desktop/tests/ssh/host-trust.test.ts`, `apps/desktop/tests/ssh/ssh-tunnel-integration.test.ts`, `apps/web/src/components/settings/machines/SshRouteDialog.test.tsx` |
| SH-03 | `apps/desktop/tests/ssh/tunnel-supervisor.test.ts`, `apps/desktop/tests/ssh/ssh-tunnel-integration.test.ts`, `apps/desktop/tests/federation-ipc.test.ts`, `apps/web/src/components/federation/federation-ui.test.tsx` |
| SH-04 | `apps/desktop/tests/ssh/ssh-proxyjump-integration.test.ts` (real sshd jump host) |
| SH-08, SH-09 | `apps/backend/tests/gateway-hello.test.ts`, `apps/desktop/tests/connection-manager-federation.test.ts` |
| SH-12 | `packages/protocol/src/device-catalogue.test.ts`, `apps/desktop/tests/ssh/ssh-command.test.ts`, `apps/desktop/tests/connection-manager-federation.test.ts` |
| SH-13 | `apps/desktop/tests/ssh/ssh-command.test.ts`, `apps/desktop/tests/ssh/tunnel-supervisor.test.ts` |
| SH-14 | `apps/desktop/tests/ssh/ssh-command.test.ts` (argv: `ControlMaster=no`, `ControlPath=none`) |
| AU-01, AU-02 | `apps/desktop/tests/connection-manager-federation.test.ts` |
| AU-03 | `apps/web/src/lib/federation/federation-runtime.test.ts` |
| WB-02 | `apps/desktop/tests/connection-manager-federation.test.ts` (client without SSH) |
| MG-01 | `packages/protocol/src/device-catalogue.test.ts`, `apps/desktop/tests/connection-manager-federation.test.ts`, `apps/web/src/lib/desktop-storage-key.test.ts` |
| MG-02, MG-04 | `apps/desktop/tests/connection-manager-federation.test.ts` |
| MG-03 | `apps/desktop/tests/connection-manager-federation.test.ts` (a backend without hello fails to connect; no profile polling) |
| PF-01, PF-02, PF-03 | `apps/web/src/lib/federation/federation-runtime.test.ts`, `scripts/benchmark-federation.ts` |

Exercised live against two isolated standalone backends in a real browser
(Playwright), not as repository tests: WB-01 (direct sessions, panel frame
talks only to its machine), UI-05 (no navigation on filter or reconnect),
RT-01 offline/reconnect with colour kept, CL-01 colour edit converging via
the profile event, SH-08/SH-09 on a real loopback client gateway. Not
covered by tests: RT-07, OP-04 (approval arbitration is unchanged backend
behaviour), UI-03, UI-06, FS-01, FS-02, CT-01, CT-03 (covered at the time
by the realms' isolation by construction, now by per-node scope instances,
not by a dedicated test) and MB-01.
