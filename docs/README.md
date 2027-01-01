# Documentation catalog

`AGENTS.md` is the agent source of truth. The root file holds repository-wide
rules and an index of area-specific instruction files (`bridges/AGENTS.md`,
`bridges/<bridge>/AGENTS.md`, `docker/AGENTS.md`, `apps/web/AGENTS.md`), each paired with a
`CLAUDE.md` that imports it. This file is the living catalog of `docs/` only:
what each folder is for, and which document to open. Do not copy invariants
from any `AGENTS.md` here.

Refreshed 2026-10-15 against `main` at `2459b05c`.

## Layout

| Folder | What it holds |
| --- | --- |
| [`architecture/`](#architecture) | Living guides to how shipped features work. Keep them aligned with the tree. |
| [`development/`](#development) | Living contributor guides: testing, upgrades, releases, disk usage. |
| [`debugging/`](#debugging) | Runbooks for diagnosing failures on a running install: crashes, killed processes, blank windows. |
| [`tests/`](#tests) | The flaky-test registry, grouped into folders by area. [`tests/flaky-tests/0000-index.md`](tests/flaky-tests/0000-index.md) points to each folder's index, which tracks its cases. |
| [`number-claims/`](number-claims/README.md) | One file per to-do or flake number, so two branches that take the same number conflict in Git. |
| [`upstream-issues/`](#upstream-issues) | Ready-to-paste reports Orkestrator wants filed with another project (a bug or feature request to Bun, Moby, Claude Code, Pi, xAI and so on), one file per report. [`upstream-issues/0000-index.md`](upstream-issues/0000-index.md) lists them with their status. Only the user files them. |
| [`todo/`](#todo) | All outstanding work in numbered files, grouped into folders by area. [`todo/0000-index.md`](todo/0000-index.md) points to each folder's index, which ranks its files by criticality. Pick work from here. |
| [Tool call wins](reports/tool-call-wins.md) | 2026-12-30 audit against `e08e6a906`: where agents wait on tools in this project, ranked speed-ups, and which are really 10 times faster. Figures from seven machines; retain until the wins are done or have to-dos. |
| [Working well on a slow link](reports/2026-12-23-low-bandwidth-links.md) | 2026-12-23 investigation against `6b0d58cc3`: what a phone on a weak connection still pays after the network bytes work, measured per streamed update and in a real browser, with ranked changes and the decisions taken on them. |
| [Root AGENTS.md split](reports/2026-12-22-agents-md-split.md) | 2026-12-22 record of where each section removed from the root `AGENTS.md` went and which rules were corrected, against `27af89592`. Delete once the split has been reviewed and merged. |
| [Event hooks](reports/2026-12-22-event-hooks.md) | 2026-12-22 investigation against `9c4813aef`: which event reactions are hard-wired today, whether hooks should replace mail for pull request notices, 40 places hooks could help, and a proposed design. The user chose a general feature on 2026-12-22; retain until it has a plan. |
| [CI sweep through 7da8e2f](reports/2026-12-16-ci-sweep.md) | PR and main job evidence for the December 16 sweep. Retain through review of the CI fixes. |
| [Repository efficiency review](reports/2026-12-12-repository-efficiency.md) | 2026-12-12 review against `81d6da004`. Measured costs, ranked improvements and regression checks across runtime, storage, rendering and builds. |
| [Bridge build context benchmark](reports/2026-12-12-bridge-build-context.md) | 2026-12-12 comparison of Docker transfers, cache reuse and runtime parity for all five bridges. |
| [CLI receipt reads](reports/2026-12-12-cli-receipt-reads.md) | 2026-12-12 benchmark of serial and bounded reads across installations, with parity checks and a recommendation. |
| `reports/` | [2026-12-07-antigravity-review.md](reports/2026-12-07-antigravity-review.md), an engineering review of the Antigravity integration on the shared ACP bridge, against `main` at `1ab38cc`. It is the reference for to-do [8320](todo/agent-engines/8320-antigravity-live-qualification.md) tasks 2, 3 and 5 and for to-dos 8355, 8366, 8368 and 8372 in `todo/agent-engines/`. It stays while those to-dos use it as their reference, then is deleted by the rule below. [2026-12-11-network-bytes-review.md](reports/2026-12-11-network-bytes-review.md), a read-only review of where the app could send fewer bytes over a network, against `main` at `69d101351`. It is the report behind the tickets in `plans/network-bytes/` ([board](../plans/network-bytes/0000-index.md)). It stays while open tickets there use it as their reference, then is deleted by the same rule. [2026-12-11-claude-account-switch-failover.md](reports/2026-12-11-claude-account-switch-failover.md), research on keeping Claude account failover working once CLI 2.1.339+ refuses to continue another account's session, against `main` at `cd73776d4`. It backs decision D1 of the 2026-12-11 agent bump survey. It stays until the Claude bump that settles D1 has merged, then is deleted by the same rule. [2026-12-11-agent-bump-survey.md](reports/2026-12-11-agent-bump-survey.md), a research survey of the latest stable agent SDK and CLI releases against the current pins, against `main` at `cd73776d4`: changelogs, new capabilities with a cross-provider normalisation recommendation, and a proposed order for the bump pipelines. It stays until those bumps merge, then is deleted by the same rule. The unified federation design report, its measurements, the 2026-12-05 efficiency review and the 2026-12-07 UI responsiveness review were deleted on 2026-12-09 with the plan folders then under `plans/`, once all their work had merged; read them with `git show 57152c1e1:docs/reports/<name>.md` (`unified-federation.md`, `unified-federation-measurements.md`, `2026-12-05-efficiency.md`, `2026-12-07-ui-responsiveness.md`), and the plans with `git show 57152c1e1:plans/<folder>/<file>`. |

`number-claims/` holds no prose; it backs the numbering of `todo/` and
`tests/flaky-tests/`.

There are no other plan, review or dated-note folders (`reports/` is the one
temporary exception above), and nothing else belongs at the top of `docs/`.
Outside `docs/`, the repository root has one plan folder,
[`plans/network-bytes/`](../plans/network-bytes/0000-index.md): the ticket
board for the 2026-12-11 network bytes review. It is temporary in the same
way, and is deleted once its tickets are done or dropped. Durable content goes into `architecture/`,
`development/` or `debugging/`; anything still to do goes into `todo/`, except
a report for another project to act on, which goes into `upstream-issues/`. Completed plans are
deleted once their behaviour is in a living doc; git history keeps them. The
2026-10-15 consolidation removed everything under `docs/improvements/`,
`docs/imrovements/`, `docs/plans/`, `docs/2026-10-14/`, `docs/2026-10-15/` and
`docs/reviews/`. Read those files at commit `2459b05c` if you need the history.

## Architecture

| Document | Notes |
| --- | --- |
| [agent-engines.md](architecture/agent-engines.md) | Six-engine architecture. Coordinator tiers match `coordinator/providers.ts`. |
| [agent-messaging.md](architecture/agent-messaging.md) | Durable mailbox, routes (coordinator / peer / isolated), budgets, automatic retry, idle injection. |
| [environment-links.md](architecture/environment-links.md) | Links to environments and their tabs in agent replies: the address format, the tools that return it, how a target is checked, and what happens when it is gone or offline. |
| [agent-registry.md](architecture/agent-registry.md) | Every agent tab and what it is doing: `get_agent_registry`, Control MCP `list_agents`, sidebar hover counts. |
| [claude-steering.md](architecture/claude-steering.md) | How the Claude bridge delivers a message into a running turn: what the CLI was recorded doing with it, "Interrupt and send", and the rules for changing it |
| [native-agent-service.md](architecture/native-agent-service.md) | `NativeAgentService` as one class wiring collaborators: what each owns, host wiring, lifecycle order, invariants kept, and how tests reach collaborator state, and the transcript projection's read models with the decisions behind the split (from to-do 0057, retired 2026-11-17). |
| [backend-operations.md](architecture/backend-operations.md) | Durable admission, progress snapshots and restart recovery for backend-owned work, with project removal as the first consumer. |
| [backend-runtime.md](architecture/backend-runtime.md) | Per-backend process state in `BackendRuntime`: terminal, local-server, environment-operation, tmux and account clusters and the smaller owners, the rules for reaching them, test construction options, shutdown order, and the state that is process-wide on purpose. |
| [coordinator.md](architecture/coordinator.md) | Current Coordinator: ownership, one main plus side agents, tiers, async delegation, MCP actions. Live-suite evidence: [coordinator-live-conformance.md](development/coordinator-live-conformance.md). Worker surfaces on other nodes, including root changes into a leaf worker, are in its "Worker surfaces" section (from to-do 0395, retired 2026-11-15). |
| [coordinator-read-only-decisions.md](architecture/coordinator-read-only-decisions.md) | Why each coordinator platform holds the read-only boundary the way it does: decisions D1 to D12 with their options, the rules for adapter work, the Codex refused-cell rationale and the live evidence so far (from to-do 0026, retired 2026-11-11). Pin-bump checks: [upgrade-agents.md](development/upgrade-agents.md#re-check-coordinator-tier-decisions). |
| [coordinator-timers-and-accounts-decisions.md](architecture/coordinator-timers-and-accounts-decisions.md) | Coordinator self-timers, usage limits and provider-account switching: what was built, where each part is tested, and the decisions behind it (from to-do 1000, retired 2026-11-13). Behaviour: [agent-accounts.md](architecture/agent-accounts.md#coordinator-switching), [scheduled-jobs.md](architecture/scheduled-jobs.md). |
| [native-transcripts.md](architecture/native-transcripts.md) | Native transcript pipeline: v1/v2 bridge reads and capability discovery, summaries and detail locators, history pages and the two cursor namespaces, revised rows, row boundaries, deltas and patches, display-tail checkpoints, progress probes, pipeline transcript store, ceilings, retained fallbacks. |
| [transcript-scroll.md](architecture/transcript-scroll.md) | Transcript scrolling: one controller per viewport, follow intent, cancellation at every layer (Virtuoso patch), measured convergence, semantic anchors and history paging, activation policy, bounded tool-group viewports, streaming Markdown prefix reuse, diagnostics, limitations. |
| [rich-transcripts.md](architecture/rich-transcripts.md) | Rich transcript rendering: Markdown pipeline, code/diagram/table/callout/disclosure/media blocks, native charts, workflow snapshots, identities, bounded caches, find and copy, publication placement. |
| [transcript-artifacts-runtime.md](architecture/transcript-artifacts-runtime.md) | Transcript artifacts: ownership and grants, records and storage, receipts and publication, preview worker isolation, interactive preparation and CSP, content serving, desktop live host, configuration. |
| [rich-interactions.md](architecture/rich-interactions.md) | App-owned interactive cards in agent sessions: requests, drafts, idempotent submissions, delivery routes and receipts, the twenty interaction features, frame result candidates, demonstrations. |
| [transcript-artifacts-agent-guide.md](architecture/transcript-artifacts-agent-guide.md) | Agent-facing guide to choosing a visual and to the seven artifact tools, with chart, static report and interactive examples. |
| [rich-transcripts-user-guide.md](architecture/rich-transcripts-user-guide.md) | User guide: supported content, controls, copy/export, static reports, interactive artifacts, snapshots versus live state, platform limits. |
| [design-canvas.md](architecture/design-canvas.md) | HTML/CSS canvas, recoverable operations, private records, history, sync, safe export, design MCP and .orkdes files. |
| [control-mcp.md](architecture/control-mcp.md) | Control MCP operator guide: credentials and profiles, tool tiers, confirmation, authority. |
| [control-mcp-voice.md](architecture/control-mcp-voice.md) | Control MCP for voice clients: the voice profile's tools, agent voice chat (short two-way talk that can interrupt the coordinator), spoken confirmation, the attention relay, the local relay for hosted platforms, qualification (scripted harness, approval run, recording relay and scoring). |
| [agent-capabilities-management.md](architecture/agent-capabilities-management.md) | Agent Capabilities: packages, setups and toolkits across agents and machines; resolution, shared locations, provider support, reconciliation, proof of readiness, portable manifests. |
| [mcp-management.md](architecture/mcp-management.md) | Per-provider MCP server management: sources, precedence, safe writes, secrets, apply states, evidence. |
| [version-compatibility.md](architecture/version-compatibility.md) | Mixed-version support window (published releases from the floor: the newest Stable at least 60 days old, v2.21.0 today), supported pairings, data upgrade and downgrade rules, compatibility-path usage counters, the register of paths with owners and removal conditions, and [domain contracts](architecture/version-compatibility.md#domain-contracts) for backend commands (`defineCommand`, the invoke envelope, typed errors, adapters, the manifest and the untyped-command ratchet). |
| [remote-access.md](architecture/remote-access.md) | Agent shells over authenticated node links, approval, access settings and limitations. |
| [remote-gateway.md](architecture/remote-gateway.md) | Standalone backend, Tailscale Serve, flags, troubleshooting. |
| [future-windows-support.md](architecture/future-windows-support.md) | Reference only; there are no immediate plans to support Windows. What it would take: a client-only Windows desktop on a WSL2 backend (about 3–5 engineer-weeks plus signing) or a native Windows host (about 14–24 engineer-weeks), with the blockers by area. Assessed from code on 2026-11-07; nothing run on Windows. |
| [renderer-security.md](architecture/renderer-security.md) | The renderer's Content Security Policy and where it is delivered, the design frame document, CommonJS preloads under `sandbox: true`, default-deny permissions, and why Trusted Types and an invoke allowlist were not adopted. |
| [command-nodes.md](architecture/command-nodes.md) | **Multi-machine architecture:** command nodes (registry, portal, cross-node coordinators, mail, files) and leaf nodes; control plane via the command node, agent chat, terminals and previews direct from client to leaf where reachable; another node's workspace on its node scope in the window. |
| [file-transfers.md](architecture/file-transfers.md) | Files and folders of any size between machines: direct routes and the relay, transfer passes, blocks and the journal, recovery, limits, containers, the transfer list, the agent tools, older machines, and measurements. |
| [federation.md](architecture/federation.md) | The multi-machine client: identities, hello handshake, machine profile and colours, routes/fallback, summaries and relayed events, node scopes (one per node in the window's tree: opening, tiers, byte and memory budgets, snapshots, the summary floor), the retired workspace realms, sidebar and search, storage namespacing, known limitations, acceptance-ID map. |
| [portable-worker.md](architecture/portable-worker.md) | Docker-only leaf with a private engine: setup, saved Tailscale sign-in and pairing, full updates with rollback, the optional update helper, access reset, credentials and limits. |
| [host-updates.md](architecture/host-updates.md) | Maintaining the backend's computer from any client: Orkestrator updates (desktop app or standalone service; now or when idle; cancel; 60 s countdown; restart reconciliation; rollback; reopening the app during a macOS install), toolchain repair, gh channel, container image, UI and CLI. Qualification against real releases (Linux, in a disposable systemd container, from to-do 0033, retired 2026-11-13, including the lockfile install from to-do 5022, retired 2026-11-14) and how to rerun it; the macOS runs are in the manual-test checklist. |
| [backend-ownership.md](architecture/backend-ownership.md) | Placement of shared work, client state, recovery and the multi-client review checklist. |
| [public-cli.md](architecture/public-cli.md) | `orkestrator` client commands: backend selection, JSON/exit contract, request keys and retention, lifecycle waits, settings, sessions, request-specific completion, exec, scenarios, and what is deliberately not built (push following with its measured polling budget, worker-scoped credentials, `apply`; from to-do 0017, retired 2026-11-11). |
| [event-snapshot-recovery.md](architecture/event-snapshot-recovery.md) | Which sequence each consumer may compare, revisioned view snapshots/outcomes, bounded client hydration, the native composer file index (to-do 8310, retired), best-effort PR notifications, terminal input recovery. |
| [web-page-annotations.md](architecture/web-page-annotations.md) | Preview notes, capture spool, backend threads and their copy-on-write commits, native dispatch, review, advisory result diffs, migration. Rollout, sign-off and real-stack evidence under Qualification. The optional extensions (source hints, open shadow roots, same-origin iframes, the turn-end capture prompt, advisory result diffs) came from to-do 0047, retired 2026-11-18 (`git show b2c91abb9:docs/todo/previews-and-annotations/0047-web-annotation-extensions.md` for its decision record); non-desktop capture moved to [8306](todo/previews-and-annotations/8306-non-desktop-annotation-capture.md). |
| [tab-launches.md](architecture/tab-launches.md) | When a tab takes focus: a user's launch at once with shimmer outlines, nothing else, and the setup terminal's handoff to the job tab. |
| [command-palette.md](architecture/command-palette.md) | The ⌘K palette: frozen node-qualified targets, the command catalogue and the actions each delegates to, availability and next steps, confirmations, asynchronous providers and selection by row identity, the History sources (open tabs, messages loaded in open agent tabs, past sessions resumed in a new tab), recents and content-free measurement. |
| [keyboard-shortcuts.md](architecture/keyboard-shortcuts.md) | App-level shortcuts (⌘K search, ⌘⇧/ / Ctrl+Shift+/ dialog, ⌘, settings, ⌘T new agent tab, ⌘⇧D sidebar group-by rotation) that work wherever focus is: the one routing path (renderer key router, workspace-owned shortcuts for the shown node, design frames, Electron main), what terminals and text fields keep, decisions, the View › Keyboard Shortcuts… and Settings… items and their IPC, the Windows/Linux menu layout and key caps, browser-client limits. |
| [narrow-layout.md](architecture/narrow-layout.md) | The phone layout below 768 px: stable hosts moved with `moveBefore` (and the `appendChild` fallback) across the breakpoint, panes the switcher hides kept laid out, settings from the projects drawer through `AppDialogHost` and the focus trap, the title tooltip's touch dismissal, and the tests. |
| [browser-previews.md](architecture/browser-previews.md) | Service previews: registry, local-environment discovery and listener ownership, desktop tunnel, private HTTPS origins, relay, kill switch, rollback. Rollout: [0042-service-preview-rollout.md](todo/previews-and-annotations/0042-service-preview-rollout.md). |
| [build-pipeline-view.md](architecture/build-pipeline-view.md) | The terms build pipeline, pipeline environment and prompt environment; the build pipeline tab's flow graph and inspector, and the flow-graph components it shares with Multi Review: the projection of the record (passes unrolled to the right, faded definite steps, the reviewer fan-out, Ticket and PR nodes), node actions including retrying one reviewer, restarts that rewind to a step's round with the superseded run kept as a previous attempt (Address rerunning on its round's kept report, a package-only restart), the confirmed "Rewind code to here" reset, the header toolbar and key information panel with its agent tools, the Build stage's decision to stop before review, and the read and view-state constraints. |
| [work-history.md](architecture/work-history.md) | The record a finished build or Multi Review leaves for 90 days: step times, waiting, test results, outcome; what it may hold, when it is written, `list_recent_work`. |
| [unread-attention.md](architecture/unread-attention.md) | What an environment's unread mark holds, the fixed list of reasons a failure can give and where each comes from, how a planned stop makes cut-off work interrupted rather than failed, when a later success of the same tab or source replaces a failure and when it never does, and the one-time correction of marks stored before that rule. |
| [goals.md](architecture/goals.md) | The `/goal` loop as built: statuses, delivery, limits, `report_goal`, attention, and how to write a goal. |
| [graphs.md](architecture/graphs.md) | Composable graphs as built (Phases 0–2, Phase 4 items 401–405): the template model, types and schema subset, predicates, prompt templates and the locked system contract, capability profiles and enforcement tiers, the compiler and plan digest, storage, trust and sharing, the runtime (supervisor, scheduling, executors, result slots, human and system nodes, guards, isolated worktrees, restart and rewind, mock runs), launch surfaces, the designer and the run view, a table of every bound, the invariants and known gaps. Plan and work items: retired on 2026-11-07 (`git show 2b876486b:plans/composable-graphs.md`, `git show 2b876486b:plans/graphs/000-index.md`). |
| [graphs-user-guide.md](architecture/graphs-user-guide.md) | User guide to Graphs: designing in the library and canvas (duplicating a built-in, prompts, types, capabilities, sub-graphs), testing with mock runs and pins, launching (dialog, Kanban, CLI, coordinator, schedules), watching runs and answering human nodes, restarting and rewinding, sharing and trusting project templates. |
| [tickets.md](architecture/tickets.md) | Kanban tickets: kinds (feature ticket, work brief), typed optional sections stored as JSON, the markdown form and its round-trip rules, criteria ids and Verify results, text mirrors and on-read migration, the tool inputs, the Verify contract, how a merged pull request moves its ticket to done, and the tiled views. Linear: a connection per machine, one board per project keyed by repository, sync between machines, the coordinator's Linear tools and how an issue's files reach agents, with the decisions behind them (from to-do 7767, retired 2026-11-16). |
| [pipeline-long-checks.md](architecture/pipeline-long-checks.md) | Slow checks a Build Pipeline stage hands to the pipeline (`start_long_check`): run on the environment's validation worker outside every turn, polled by the supervisor, written on the ticket, and held against the stage until the result reaches it as a follow-up turn. Bounds and decisions. |
| [test-step.md](architecture/test-step.md) | The default order of build pipelines (Build, Review, Fix, Test, Verify, PR) and Multi Review (Review, Fix, Test, PR): the project setting, the test list Build and Fix hand over, how Orkestrator checks and extends it, the project rules file `.orkestrator-change-tests.json`, running and rerunning, controls, decisions. |
| [merge-decisions.md](architecture/merge-decisions.md) | What makes a pull request good to merge automatically: the Require checks to pass setting on and off, the pipeline results that decide, the tests that run again before a merge, the merge report, one merge after another, older machines. |
| [review-preparation.md](architecture/review-preparation.md) | Multi-review pipeline; queue wait is 30 minutes. Address Findings repairing branch-related failed validation as well as findings, in the pipeline and in Multi Review. Auto-fix and auto-PR ordering and recovery. Fan-out budgets and the efficiency benchmark. |
| [user-commands.md](architecture/user-commands.md) | Composer `!` commands run as the user (worktree, container, coordinator checkout) with live output, input and cancel, given to the agent on its next turn; detection of shell prompts that need the user (sign-in links, device codes, ENTER, passwords, host keys) and where they surface, including the coordinator. |
| [suborks.md](architecture/suborks.md) | `/subork` and `ask_agents`: asking other agents from a native tab, the results delivery choice, read-only tiers, limits and lifecycle. |
| [native-agent-commands.md](architecture/native-agent-commands.md) | Slash-command descriptors, bridge wire contract, intent resolution, collisions, catalogue lifecycle, per-provider support tables and the catalogue decisions (from to-do 0016, retired 2026-11-11). |
| [bridge-diagnostics.md](architecture/bridge-diagnostics.md) | Shared bridge debug logging. |
| [logging.md](architecture/logging.md) | The shared application logger: areas, events, restricted fields, error formatting, output formats, the Electron relay and the raw `console` lint rule. |
| [keep-awake.md](architecture/keep-awake.md) | The desktop title bar's keep-awake flame: what it promises, main-process ownership, the saved choice, refusals, and which Linux session services it needs. |
| [change-tracking.md](architecture/change-tracking.md) | Backend-owned file and LOC tracking: scopes and CountPolicyV1, provider evidence adapters, ledger and snapshot store, turn/thread boundaries, projections and `changes_*` commands, policies, restore, retention, operator runbook. |
| [storage.md](architecture/storage.md) | Backend SQLite database: the `StorageService` facade, its area fields (`storage.kanban`, …) and per-store repositories (agent mail split into store, directory, injects and budgets), stores and layouts, `updateStore`/leases/`atomically` and the writer guard, durability and deletion, migrations and the one-time JSON import. |
| [container-lifecycle.md](architecture/container-lifecycle.md) | Container authority: durable operations, ownership, writer lease, schema floor, recovery; images and readiness; persistent storage, preserving rebuilds, recovery copies and reviewed cleanup; staged inputs, networks, budgets and bounded logs; the container state signals (Claude terminal state, worktree changes) and why their bounds are what they are (from to-do 0020, retired 2026-11-17). |
| [environment-isolation.md](architecture/environment-isolation.md) | What a local environment has to itself on the shared host: its own Docker Compose project name and reserved host port block, the variables that carry them into setup, terminals, agents and review validation, and what a project does with them. |
| [environment-deletion.md](architecture/environment-deletion.md) | What deleting an environment removes and in what order, the cleanup ledger and its retries, the branch rules, and the sweeps that remove leftovers. |
| [local-start-git-remote-failures.md](architecture/local-start-git-remote-failures.md) | Why a local environment's start could not reach the git remote, as the user sees it: the SSH connect, SSH authentication and timeout messages, and the checked "Use HTTPS for this project" remedy (`lifecycleRemedy`, `use_https_git_remote`). |
| [worktree-launch-base.md](architecture/worktree-launch-base.md) | The exact commit a new local environment starts from: refreshed and resolved while the create dialog is open, sent with the create request (`delegationBaseCommit`), so the start creates the worktree without fetching; the "Base" row, last-fetched labelling and the `worktree.created` timing log. |
| [git-scan-caches.md](architecture/git-scan-caches.md) | Git scan caches for environment worktrees: the untracked cache, what one diff scan costs (one combined diff, per-worktree untracked line counts), why fsmonitor is off (latency, hangs, leaked daemons), removing the legacy setting, stopping daemons before removal, timed-out reads retried without the daemon, and why a new watcher's first hint still rescans a just-tracked worktree (from to-do 8112, retired 2026-11-16). The Windows checks still open are in the [manual-test checklist](todo/manual-test/7568-manual-test-checklist.md) (0735 tasks 4 and 6). |
| [agent-accounts.md](architecture/agent-accounts.md) | Multiple Claude/Codex logins: account directories and shared links, global switching, backend-driven login and signing in again, plan usage, containers, coordinators, terminals, and Claude Keychain naming. |
| [bug-report.md](architecture/bug-report.md) | The sidebar Bug button's Report a bug sheet: the `bug-report:<id>` synthetic runtime, its sandboxed ask-first policy, the shared `--fix` instructions, draft and filing (gh, else prefilled URL), machine routing through node scopes, and the context it collects. |
| [debug-build.md](architecture/debug-build.md) | Settings → Debug → Debug button: the bottom-bar button that captures the window, the Problem / objective and Expected result dialog, and `create_debug_build`, which writes the ticket (user text, source environment details, transcripts, screenshot) and launches exactly one pipeline environment. |
| [github-cli.md](architecture/github-cli.md) | Which `gh` the backend runs (managed copy, then PATH), the status command, device-flow sign-in through the account login driver, the startup reminder and its opt-out, and the container GitHub credential source. |
| [github-pull-requests.md](architecture/github-pull-requests.md) | In-app pull request viewer backend: commands, REST vs GraphQL split, Settings credential, mapping rules, ETag conditional-request cache, PR monitor refresh after merges. |
| [declared-system-packages.md](architecture/declared-system-packages.md) | `orkestrator-ai.json`'s `aptPackages`: the field, the root-owned installer and its denylist, installs under Restricted only behind an egress gateway, `deb.debian.org` on the runtime's allowlist, setup failure reasons, the launcher note ([#2220](https://github.com/orkestrator-ai/orkestrator-v2/pull/2220)). |
| [settings-search.md](architecture/settings-search.md) | Settings search, the setting catalog and its coverage test, field navigation, effective values and where they come from (`get_global_setting_sources`), the Modified view, and guarded resets (`reset_global_settings`). |
| [setup-approval.md](architecture/setup-approval.md) | The trust gate for a local environment's `setupLocal` commands: default-branch and approved-hash trust, the held state, the approval panel, approving on every machine, who can approve. |
| [agent-approvals.md](architecture/agent-approvals.md) | What an `ask` approval promises and where: the backend's signature on every bridge request that changes an agent's authority, the root-owned bridge launcher (`bridge-launch=1`) and OpenCode’s start through it (`opencode-launch=1`, and for 2.x, the package caches and filtered project configuration `opencode2-launch=1`), approvals on an unsandboxed host as a prompt rather than a boundary, provider rule files the agent's uid can write, the listener check that refuses a bridge the agent started in place of the backend's, and what the shared uid still allows. |
| [agent-credentials.md](architecture/agent-credentials.md) | Agent credentials: how an agent asks to use a secret, the in-task card, saved connections and the vault (keychain, owner-only file, memory), execution-bound grants and the checks at every use, the command runner and trusted HTTP operation, output filtering, lifecycle, commands and access, what it does not promise, and the decisions behind it. |
| [permission-rules.md](architecture/permission-rules.md) | Orkestrator-owned "always allow" rules: model and canonical patterns, the fail-closed matcher, where the backend applies them (activity sweep, projection reads) and when it never does, bridge eligibility, creation from the card only, Settings, transcript note, CLI. Remaining work: the billed card runs in the [manual-test checklist](todo/manual-test/7568-manual-test-checklist.md); managed Codex hosts were to-do 8085 (retired; `git show c1fcc573b:docs/todo/agent-engines/8085-codex-managed-host-sandbox-default.md`); to-do 0723 (retired; `git show dc90609bf:docs/todo/agent-engines/0723-orkestrator-permission-rules.md`). |
| [self-improvement.md](architecture/self-improvement.md) | Experimental, off by default (Settings → Experimental). Settings → Self-improvement: the backend ranks this machine's diagnostics (on a command node, its connected leaf nodes' too) and, optionally, has Claude Code (Sonnet 5.5 notes, Opus 5.5 themes, on the active account) review Claude Code and Codex conversations from the same machines; it files tickets labelled `improvement` or `insight`, follows them on the board, and confirms each fix or reopens its ticket from the app versions that carry it. What is sent, cost, signals, verdicts, commands and public actions, state, rules and limits. |
| [automations.md](architecture/automations.md) | Events and hooks: the event catalogue, saved events, event triggers, once-only firing, limits and loops, safety rules, and how to add an event or a template. |
| [scheduled-jobs.md](architecture/scheduled-jobs.md) | Backend-timed scheduled jobs: one-shot, cron and interval triggers with DST rules, missed-fire catch-up, exactly-once claims, owner authority (operator, MCP credential, agent, coordinator), surfaces and decisions. |
| [push-events.md](architecture/push-events.md) | The push event layer: a subscription set per event stream (`push_set_subscriptions`), per-connection `push.changed` frames with a contiguous `seq`, the coalescing per-key throttle and bounds, the `native-session` observer shared by every viewer, the client's health states and 30 s recovery poll, metrics and compatibility. |
| [recurring-work.md](architecture/recurring-work.md) | Recurring background work: job catalogue and diagnostics, scheduler/admission/read-coordinator primitives, rollback switches, B/C/L inventory with current cadences, latency budgets. |
| [cursor-usage.md](architecture/cursor-usage.md) | Cursor usage mapping. |
| [cursor-diagnostics.md](architecture/cursor-diagnostics.md) | Historical: September 9 and 14 stall investigations. Current logging is in `bridge-diagnostics.md`. |
| [platform-inconsistencies.md](architecture/platform-inconsistencies.md) | Historical: 2026-08-16 inventory plus later current-state notes. Not a backlog. |

## Development

| Document | Notes |
| --- | --- |
| [command-nodes-handoff.md](development/command-nodes-handoff.md) | What was built for command nodes, where it lives, migration, deviations and what was not verified. |
| [command-nodes-plan.md](development/command-nodes-plan.md) | Build plan for command nodes: contracts, milestones, requirement matrix with evidence and status, and the final verification procedure. |
| [ticket-views.md](development/ticket-views.md) | Shared headers, pickers, ticket status and lists, with interactive Features and Kanban examples. |
| [testing-guide.md](development/testing-guide.md) | How to choose and run tests. Commands live here. |
| [worktree-watcher-validation.md](development/worktree-watcher-validation.md) | Watcher review snapshot attribution, complete available failure inventory, isolated owner results and the canonical qualification receipt. |
| [agent-testing.md](development/agent-testing.md) | Isolated profiles and real-stack QA. |
| [coordinator-live-conformance.md](development/coordinator-live-conformance.md) | The live coordinator suite's evidence log per platform and scenario, with the harness rationale and decisions (from to-do 0024, retired 2026-11-13), including the `routing` scenario's runs and decisions, among them the `review` case accepting the coordinator's own review (from to-do 7545, retired 2026-11-17). How to run it: [agent-testing.md](development/agent-testing.md#live-coordinator-suite). |
| [source-hint-emitter.md](development/source-hint-emitter.md) | The Babel plugin a project copies to emit web annotation source hints in development builds, and how to add it to Vite. The plugin text is run by a test. |
| [cli-testing.md](development/cli-testing.md) | Driving a `dev:test` profile with the `orkestrator` CLI: setup from a worktree, scripting output, recipes, UI rehydration checks. Contract stays in `public-cli.md`. |
| [effect-usage.md](development/effect-usage.md) | Where Effect (`effect` 4.1.2) is used, where it is deliberately not, and why. |
| [upgrade-agents.md](development/upgrade-agents.md) | SDK/CLI bump runbook, and updating Bun and lockfiles. Pins are test-enforced. "Other dependencies" covers non-agent packages, runtimes and image tools. |
| [credentials-and-models.md](development/credentials-and-models.md) | Credential and catalogue inventory. |
| [test-logs.md](development/test-logs.md) | Diagnostic-bounds rationale. Operator commands stay in `testing-guide.md`. |
| [test-wait-review.md](development/test-wait-review.md) | Measured review of where slow tests wait (wall versus CPU per file), the changes made to remove or overlap those waits, and what was deliberately left alone. |
| [disk-usage.md](development/disk-usage.md) | Where Orkestrator work leaves disk state, who prunes each location, `disk:report`, `dev:prune`, Docker build-cache limit. |
| [node-scopes.md](development/node-scopes.md) | Per-node stores, services and workspaces: `defineScopedStore` and the strict `scopedStoreHook` (no statics, no provider-less fallback), imperative sites, scoped services and change handlers, a node's workspace in the window's tree, tests with `renderInNodeScope` and `renderInAppCommandScope`, the window-store registry and the guards (`lib-backend-command-default`, `workspace-command-bound-call`). |
| [linting.md](development/linting.md) | `bun fmt`/oxlint/`bun check` configuration, exclusions, severity policy and disable-directive rules. |
| [machine-names.md](development/machine-names.md) | Which machine names, accounts and private addresses must not be committed, what to write instead (the record labels, example values), the guard that checks it, and where the private list of names goes. |
| [backend-domain-folders.md](development/backend-domain-folders.md) | The backend's `core/` domain folders: layout, moving files into one with `scripts/move-backend-modules.ts` and the hand fixes it needs, how an `index.ts` surface and its lint exceptions are chosen, the type-level import cycle method and measurements, the decisions of 0012's last move (from to-do 0012, retired 2026-11-26), and which root groups became folders (`graph/`, `linear/`, `host-model-catalog/`) and which stay at the root (from to-do 8324, retired 2026-12-06). |
| [git-workflow.md](development/git-workflow.md) | Merging `main` into a branch, the merge drivers to register first, and checking for conflicts before a pull request. |
| [visual-previews.md](development/visual-previews.md) | How an agent renders, saves and embeds the image of a visual change in its reply. |
| [releasing.md](development/releasing.md) | Rules for an agent cutting a release, version bumps, cutting a desktop release, CI secrets, artifact names, how the in-app updater decides to run, Linux/Omarchy notes. |
| [container-qualification.md](development/container-qualification.md) | Real-Docker qualification: C01–C30 scenario matrix, live suites and how to run them, platform dimensions, benchmark harness and regression targets; the signal-confirmed container state signal run on a firewalled Linux Engine host (from to-dos 0020 and 7080, retired 2026-11-17). |
| [preview-two-machine-runbook.md](development/preview-two-machine-runbook.md) | Two-machine tailnet run for service previews: `scripts/preview-latency-baseline.ts` (route baselines, client decoy, userspace throttle, diagnostics watch, slow reader), whole-link throttling, loss and reconnect, publication, cleanup, what to record. Thresholds are not set yet. Gate: [0042-service-preview-rollout.md](todo/previews-and-annotations/0042-service-preview-rollout.md). |
| [efficiency-harness.md](development/efficiency-harness.md) | Running `efficiency:baseline`: options, workloads a–j, counting method and limitations. |
| [interaction-timing.md](development/interaction-timing.md) | Running `timing:interactions`: the on-demand harness that times UI interactions from input to painted result on a disposable profile, its slow-link mode, how it measures and the first baseline. |
| [terminal-latency.md](development/terminal-latency.md) | Terminal key-to-echo latency under simultaneous build, tool, agent and client load: the `apps/backend/scripts/terminal-latency.ts` benchmark, the attribution and profile, the scanner, parse-metering and checkpoint changes, before-and-after figures and limitations. |
| [ssh-routes.md](development/ssh-routes.md) | Managed SSH routes: `--loopback-client-port`, SSH alias rules, host-key trust and recovery, prompts and BatchMode, platform support, failure codes, real-sshd integration test. |
| [federation-migration.md](development/federation-migration.md) | Catalogue v1→v2 migration, what older clients see, storage-key migration, feature flags and rollback, client/backend compatibility table. |
| [capture-bitmap-benchmark.md](development/capture-bitmap-benchmark.md) | Reproduce the Electron capture comparison and check memory, main-thread time, buffer ownership and redaction. |
| [federation-benchmarks.md](development/federation-benchmarks.md) | Synthetic 1/3/10/25-machine runtime benchmark results and what is not measured. |
| [remote-bandwidth.md](development/remote-bandwidth.md) | Remote client bandwidth: compression, terminal transport and data-saving measurements, their harnesses, the Tailscale Serve probe and the decisions they settled. |
| [federation-handoff.md](development/federation-handoff.md) | Federated client handoff: architecture summary, schema versions, validation evidence, deviations and untested cases. |
| [flaky-tests.md](development/flaky-tests.md) | Pointer to the flake registry in `tests/`. |

## Debugging

| Document | Notes |
| --- | --- |
| [process-crashes-and-kills.md](debugging/process-crashes-and-kills.md) | Why part of the desktop app stopped (Linux): reading the app log, core dumps and journal; correlating agent activity; catching the sender of a SIGKILL/SIGTERM with an audit trail; AppImage mount failures; the 2026-10-26 incidents and their fixes. |

## Tests

| Document | Notes |
| --- | --- |
| [0000-index.md](tests/flaky-tests/0000-index.md) | The flake registry's top-level index. It lists the ten group folders and what each covers; each group's own `0000-index.md` table tracks its cases. Search the group indexes; open a case file only when the row matches. |

## Upstream issues

[`upstream-issues/`](upstream-issues/0000-index.md) holds the reports
Orkestrator wants filed with other projects, decided by the user on
2026-11-14. They are not to-dos: a to-do holds work this repository can do,
and an upstream report is a request for someone else's. The to-do that found
the problem keeps the work on our side (a workaround, a canary, adopting the
fix) and links to the report from the task.

- **One file per report**, named `<project>-<kebab-case-summary>.md` (for
  example `bun-fsevents-rebuild-loses-events.md`). No number and no number
  claim. The folder's [`0000-index.md`](upstream-issues/0000-index.md) lists
  every file with its tracker, status and source to-do.
- **Each file holds** the ready-to-paste issue text (title, body,
  reproduction, versions), where to file it, notes on searching for an
  existing report, a **Status**, and a short "Before filing" checklist of what
  is still to verify (a re-run on the current pin, a canary build).
- **Status** is `draft` (a Before-filing check other than the duplicate
  search is still open), `ready to file`, or `filed` with the issue URL and
  date.
- **Filing is a user action.** Agents draft and update the files, and may run
  the Before-filing checks; they never post them. The manual-test checklist
  has one item for them, "file the upstream reports marked ready". Once a
  report is filed, record its URL and date in the file and link it from the
  source to-do task. When the upstream fix ships, the source to-do acts on it,
  and the report file may then be deleted (cite it with `git show`, as for a
  retired to-do).

## Todo

Each file covers one piece of work: its purpose, the current state with code
references, outstanding code and qualification work, constraints and
rationale, open questions, items that need verification, and the old docs it
replaced. The individual items live only in these files.

Files are grouped into area folders, plus one `manual-test/` folder.
[`todo/0000-index.md`](todo/0000-index.md) links each folder and says what
it covers, and each folder's `0000-index.md` lists its
files in a table ranked by criticality, most critical first. Its columns are
**Rank**, **File**, **Criticality**, **Status**, **Needs you**, **Covers** and
**Why this rating**. Criticality rates a file as a whole, never its individual
items; Status says who can act on it (see
[Choosing a status](#choosing-a-status)). An area to-do holds only work an
agent can build, or work that is blocked: an agent picks work from the top of
a folder index among the `backlog` rows, and `blocked` rows wait on another
to-do, a release, a CI run or a recurrence.

Everything that needs the user lives in one place instead: the
[manual-test checklist](todo/manual-test/7568-manual-test-checklist.md). Each
of its `- [ ]` items says what to do and what result to record, and names its
source to-do and task; manual tests and live checks come first, decisions,
approvals and outward actions last (see
[Human-only work](#human-only-work)).

Every file is named `NNNN-kebab-case-name.md`. The four-digit number is the
file's permanent ID, unique across all folders: it is an identifier, not a
rank, and the folder index carries the ranking. A new file takes the next
number after the highest one in use under `todo/` or
[`number-claims/todo/`](number-claims/README.md), and adds its claim there.
Numbers are never reused, and a file keeps its number if it moves to another
folder.

### Rating a file

Rate the **impact of leaving the file's remaining work undone**, not the effort
to do it. Take the most serious open work in the file, walk down the
questions, and use the first rating that answers yes.

1. **Very high.** Could leaving it lose or corrupt user data, leak a
   credential or cross an isolation boundary, break shipped behaviour for most
   users or every run today, or let a broken release ship unguarded?
2. **High.** Does a user hit it in normal use (even with a workaround)? Does it
   waste significant time, compute or money on every run? Is it a feature that
   is on by default but has never been proved on the real stack, or a gate that
   must pass before a shipped capability can be enabled? Is it security
   hardening against a real, reachable exposure?
3. **Medium.** Is it a functional gap or a provider-parity difference, a
   qualification run for a secondary provider or platform, a refactor that
   removes a real risk, a compatibility path to retire, or a missing
   measurement?
4. **Low.** Everything else: optional or deferred features, extensions,
   optimisations that should wait for a measurement, cosmetic fixes, comment
   and doc hygiene, and work blocked upstream.

Rules of thumb:

- A file whose remaining work is all `blocked` or `deferred` usually rates
  low; re-rate it when it is unblocked or the stated measurement arrives.
- Qualifying something that is on by default rates higher than qualifying
  something behind a flag or off by default.
- A prerequisite keeps its own rating; say in the owning file what it
  unblocks rather than raising it.
- If torn between two ratings, pick the higher one when data, credentials or
  release safety are involved, otherwise the lower one.
- Within a rating, rank files by how many users or runs their remaining work
  reaches, then by how much of it there is.

### Human-only work

A task, or part of a task, is human-only when an agent cannot start and finish
it on its own in an isolated worktree on a headless Linux node (rootless
Docker available) or a macOS node, with loopback fake models, throwaway
profiles, the iOS simulator or two dev profiles on one host. Typical reasons:

- manual testing or checking by the user (a person looking, speaking or
  judging);
- a real or billed provider login, or paid model turns;
- the user's real install, data directory, store or logs;
- hardware or accounts the fleet lacks (a physical iOS device, a signed build,
  Windows, arm64, a rootful Docker node, real DNS or certificates), two real
  machines or a tailnet;
- privileged setup on a node (root or `sudo`, system packages, kernel or
  AppArmor settings), the OS credential store (a macOS Keychain item, the
  Linux secret service), setting up a display or desktop session, or physical
  access to a machine (sleep, reboot, cables, devices);
- a decision the file reserves to the user or maintainer ("user's decision",
  "product call", "scope call", "needs approval", "maintainer action");
- an outward action (GitHub settings or rulesets, publishing, deploying the
  site or cutting a release, filing an upstream report, firewall or network
  changes or destructive cleanup on nodes).

A remaining action that requires one of these is human-only, whatever its
status line says. For example, arranging a Windows host or a manual run on a
rootful Docker node can require the user. A task that only waits for a
release or a configured automated run is `blocked` regardless of the runner's
host requirements. The [human-only checklist](#human-only-checklist) turns
these reasons into lines every sorting pass applies to each open task, with a
sweep for missed items. The
[scope rule](#stay-inside-the-tickets-scope) covers standing
changes required by the ticket or authorized task edits, and rank renumbering
after an authorized change to the index rows.

An upstream report is the one outward action with its own home: its text is
a file in [`upstream-issues/`](#upstream-issues), and the checklist carries a
single item for filing every report marked ready, not one item per report.

Human-only work never goes into an area to-do. It is a `- [ ]` item in the
[manual-test checklist](todo/manual-test/7568-manual-test-checklist.md),
under its area, in the "Manual tests and live checks" section or, for
decisions, approvals and outward actions, the last section. Each item starts
with its source in bold (`**[NNNN](../<area>/NNNN-name.md) task N: ...**`, or
`**NNNN (retired) task N: ...**` once the source is gone), says exactly what
to do, and ends with `Record:` and the result to write down. A mixed task is
split: the agent part stays in its to-do, the user part becomes a checklist
item, and the to-do's **Related** section points to the checklist.

When the user records a result, the agent that picks it up acts on it in the
source to-do (unblocking its waiting task, or recording the evidence or
decision) and removes the item from the checklist in the same change. Agent
work that cannot start until an item is done is `blocked` with
`Waits on: 7568 (<source> task N)`.

### Choosing a status

An area to-do's **Status** is `backlog` or `blocked`, judged on the file's
still-open tasks (finished tasks do not count):

1. **`backlog`**: at least one open task an agent can start and complete on
   its own now (see [Human-only work](#human-only-work) for what that rules
   out). A task whose decision has a (recommended) option counts, because the
   recommendation exists so that a later worker can act without asking,
   unless the file reserves that decision to the user; a reserved decision is
   a checklist item.
2. **`blocked`**: no open task can start now, and each waits on another to-do
   (name its number; a checklist item is `7568`), an upstream release, a
   release or CI run, a flake or failure recurring, or a time window. Once
   that clears, an agent could do it.

The manual-test checklist's own row is the only one rated
**`requires user input`**. There is no `done` row: a file whose last task is
finished, or whose remaining tasks all moved to the checklist, is retired in
the same change (see [Maintaining the folders](#maintaining-the-folders)).

**Needs you** is one short line:

- for a `blocked` row, `Waits on: <to-do number, release, CI run, recurrence
  or date>`;
- for a `backlog` row, `—`;
- for the checklist's row, what the user must work through.

Update a file's Status and Needs you in the same change that alters its tasks
(finishes, adds, narrows or unblocks one, or records evidence that changes who
can act), just as its rating is.

### Status counts

Index files carry no counts or totals: no count columns, no total rows and no
sentences such as "N files are blocked". Every change that adds or retires a
file, or changes its status, would edit the same count cells, so open pull
requests would conflict on them even when they touch different to-dos. When
a count is needed, compute it from the rows instead, for example
`rg -c '\| blocked \|' docs/todo/*/0000-index.md`. This holds for every
`0000-index.md`, the flake registry's included; do not add a count back.

### Maintaining the folders

- Once a file exists, never add new todos to it. New work always goes into a
  new numbered file, even when an existing file covers the same area; link
  the two from each other's related sections if that helps. Editing an
  existing item is still fine: tick or remove it, correct it, record evidence
  or a decision against it, or narrow it. The one exception is the
  manual-test checklist: every new human-only item is added there, never to
  an area to-do or a new file.
- Update or remove an item in its file in the same change that finishes it.
  If the file's most serious remaining work changed, re-rate it and move its
  row in the folder index.
- Keep the row's **Status** and **Needs you** current in every change that
  alters the file's tasks ([choosing a status](#choosing-a-status)).
- When the last open task in a file is done, or every remaining one moved to
  the manual-test checklist, retire the file in the same change: move any
  durable behaviour into `architecture/` or `development/`, delete the file,
  remove its row from the folder index, point links and paths that named it
  at the durable doc in every file, `AGENTS.md` included (the root
  `AGENTS.md`, "Keep references current": a ticket that bars edits to a file
  never covers this) and renumber the remaining ranks to `1..n` in row order.
  Checklist items whose source is retired cite it as
  `NNNN (retired)`. Its todo number is not reused.
- To add work, create a new file with the number `mise run number:next -- todo`
  prints ([number claims](number-claims/README.md)) and the same headings
  in the folder that fits, and add a rated row with its Status and Needs you to
  that folder's index. A new folder also needs its own
  `0000-index.md` and a row in [`todo/0000-index.md`](todo/0000-index.md).
  The layout example the repository instructions name is a live one-task
  to-do in that format:
  [`6140-shared-metric-primitives.md`](todo/cross-cutting/6140-shared-metric-primitives.md).
  The examples they named before it were retired: to-do 2960 on 2026-11-16
  (read it with
  `git show c1fcc573b:docs/todo/cross-cutting/2960-host-prefixed-gateway-cookie.md`),
  to-do 6160 on 2026-11-13
  (read it with
  `git show 17d28238c:docs/todo/cross-cutting/6160-static-if-modified-since-compression.md`),
  to-do 7500 on 2026-11-11
  (read it with
  `git show 498b68766:docs/todo/containers-and-environments/7500-agent-tools-port-auto-choice.md`)
  and to-do 0241 on 2026-11-10 (read it with
  `git show 53340356c:docs/todo/containers-and-environments/0241-leaked-reach-probe-networks.md`).
- After any row removal, insertion, or move, renumber that folder's ranks to
  `1..n` in row order. Ranks express priority; todo numbers remain permanent IDs.
- An upstream report never becomes a to-do or a task of one. Draft it as a
  file in [`upstream-issues/`](#upstream-issues), add its row to that folder's
  index, and link it from the source to-do's task.
- Name only `mise` tasks that exist: `tests/unit/mise-tasks.test.ts` scans
  every Markdown file.
- `tests/unit/todo-index.test.ts` fails when two files share a number or a
  folder index is missing a rated row for a file, has a Criticality value
  outside the allowed set, a Status other than `backlog` or `blocked` in an
  area folder (or other than `requires user input` in `manual-test/`), an
  empty Needs you cell, a `backlog` row whose Needs you is not `—`, a
  `requires user input` row whose Needs you is `—`, a `blocked` row whose
  Needs you does not start with `Waits on:`, a `Waits on:` note on a row that
  is not `blocked`, or ranks other than `1..n` in row order. It requires
  `manual-test/` to hold exactly one checklist, every checkbox in it to open
  with a closed bold label naming its source to-do, the task (or named check)
  and a title (`**[NNNN](...) task N: title.**`, or `**NNNN (retired) task N:
  title.**`) followed by what to do, and every relative link in it to
  resolve: the
  file must exist, and an `#anchor` must name a heading in it whose text the
  file does not repeat (a repeated heading's bare anchor lands on the first
  one). It also requires every folder to be linked from the top-level index,
  which holds no to-do files and no counts ([status counts](#status-counts)).
  Two numbers were already shared when it was added: 0054 (two
  files; the third was retired on 2026-11-10) stays allowlisted and may not
  gain another file, and 0723 left the allowlist when its agent-engines file
  was retired on 2026-11-14, leaving one file.
- Two open pull requests can each pick the same next number and each pass CI
  (`mise run number:next -- todo` makes that rare). Their index rows do not
  conflict once the merge drivers are registered (`mise run git:merge-drivers`;
  [git-workflow.md](development/git-workflow.md#merging-main-into-a-branch)), but the claim file each
  adds under `number-claims/todo/` does, so the
  second cannot merge until it renumbers (`tests/unit/number-claims.test.ts`
  requires a claim for every number from 7500). If a clash still reaches
  `main`, fix forward: the file that merged first keeps the number, the newer
  one moves to the next free number with its claim, every link to it is
  updated, and its "Replaces" section records the old number.

Live-provider and platform runs that need a login, real hardware or two
machines are the most common open gate. They are batched, with every other
human-only item, in the
[manual-test checklist](todo/manual-test/7568-manual-test-checklist.md).

### Sorting to-dos

These rules apply to every pass that sorts, classifies or audits to-dos under
`docs/todo/` (moving human-only work to the manual-test checklist, setting
Status and Needs you) and to every worker acting on a to-do. The folder, status
and checklist rules are in the sections above; this one adds the checklist each
pass applies and limits what a pass may change.

#### Human-only checklist

Read each open task's full Problem, Context, Investigation and Decisions and
the file's Current state. Include each **Needs verification** item or open
question that names a run. Classify the action that remains. If it only waits
for a release, a configured CI or other automated run, a recurrence or a date,
it is `blocked` regardless of the runner's host requirements. Apply every line
below to any remaining work, including arranging or performing a manual run.
One yes makes that work human-only regardless of its status line.

1. **An OS or architecture the fleet lacks.** Windows (including Git for
   Windows and WSL), arm64 Linux or an arm64-only image run, an Intel Mac or
   another macOS version than the nodes run, a physical iOS device, a signed
   or notarised build.
2. **More than one machine.** Two real machines, a command node and a leaf,
   SSH between hosts, a tailnet, or federation across hosts. Two `dev:test`
   profiles on one host are agent work.
3. **Privileged host or daemon setup.** Rootful Docker, or a host where the
   rootful daemon may be used; Docker Desktop; root or `sudo` on a node;
   installing system packages there (`passt`, `vpnkit`, Xvfb); kernel,
   `sysctl` or AppArmor settings; firewall or network changes on a node; real
   DNS or certificates.
4. **The OS credential store.** Creating, reading, unlocking or deleting a
   macOS Keychain item (`security`, the login keychain), the Linux secret
   service, or answering a keychain or macOS privacy prompt.
5. **A real display or desktop session.** Setting up a display, window
   manager or desktop session on a node; a physical monitor, several displays
   or HiDPI scaling; a native window, menu, Dock, tray, notification or
   clipboard check a person has to look at. Running headless Chromium,
   headless Electron or a display already installed for agents (see
   [Electron specs and their display](development/agent-testing.md#electron-specs-and-their-display))
   is agent work.
6. **Physical access.** Sleep and wake, closing a lid, power loss or reboot of
   a node, unplugging a cable or switching networks, a USB device, or a person
   speaking, listening or watching.
7. **Real accounts or money.** A real or billed provider login, paid model
   turns, or the user's GitHub, npm, Apple or other accounts.
8. **The user's real install or data.** The production app, its data
   directory, stores, logs or Keychain items, or the state of the user's own
   machines.
9. **A decision or outward action reserved to the user.** Wording such as
   "user's decision", "product call", "scope call", "needs approval" or
   "maintainer action"; publishing, cutting a release, deploying the site,
   GitHub settings or rulesets, filing an upstream report, or destructive
   cleanup on nodes.

Work an agent can start and finish in an isolated worktree on one headless
Linux node (rootless Docker) or a macOS node, with loopback fake models,
throwaway profiles, headless browsers or the iOS simulator, is agent work.

Before finishing a pass:

- **Never leave a task unclassified.** Each open task in scope ends up agent
  work, `blocked`, or human-only. A task that meets a line only in part is
  split as [Human-only work](#human-only-work) describes. When
  you cannot tell, treat it as human-only and say in the checklist item which
  line it met.
- **Sweep for missed items.** Search the files in scope for terms that point
  to a human requirement, for example
  `rg -n -i '\b(windows|wsl|arm64|aarch64|intel mac|physical ios device|signed build|two (real )?machines|tailnet|rootful|docker desktop|sudo|apparmor|sysctl|keychain|secret service|display setup|(set up|setting up|configure) (a |the )?display|window manager|physical monitor|desktop session|physical access|paid model turns|billed provider login|user.s (decision|real install|real data)|maintainer action|needs approval|cut a release|file an upstream report)\b' docs/todo/<area>/`.
  Review the matches in context and group them by open task. Report each
  candidate task once, with the checklist item it moved to or a one-line
  reason it stayed. Skip matches that refer only to closed work or background
  context. The full checklist still applies to every open task in scope.

#### Stay inside the ticket's scope

- **Change a to-do's standing only when the ticket or your own edit requires
  it.** Change Status, Needs you, Criticality or rank, or retire, merge,
  renumber or move a file, only when the ticket names that file and that
  change or when an authorized edit to the file's tasks requires it under
  [Maintaining the folders](#maintaining-the-folders). Finishing or
  moving the last open task can require retirement. Narrowing or unblocking a
  task, including by recording verification evidence, can change Status and
  Needs you. A change to the most serious remaining work can require a new
  rating.
- **Renumber ranks after an authorized index change.** An in-scope row
  insertion, removal or move authorizes renumbering the affected folder index
  to `1..n` in the resulting row order. Any further change to relative order
  or Criticality needs its own authorization under the scope rule.
- **Never act on your own judgement of a file's state.** Do not retire a
  file, mark a task done or obsolete, or re-rate a file because it looks
  finished, stale or less important. Report the evidence (a merged pull
  request, a commit, a check you ran) as a finding and leave the file as it
  is, unless the ticket asks you to act on it.
- **Report every change to a file's standing.** Report mechanical rank shifts
  once per affected index and name the authorized row change that caused them.
  For all other changes to Status, Needs you, Criticality, rank or existence,
  list each affected file and the ticket line or authorized task edit that
  directly required it. Cite a recorded result when it changes who can act.
  A verifier treats an unreported change or a change without an authorized
  cause as out of scope.

