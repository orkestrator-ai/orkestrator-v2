# Network bytes: tickets

This board turns [`docs/reports/2026-12-11-network-bytes-review.md`](../../docs/reports/2026-12-11-network-bytes-review.md) into tickets. The report holds the analysis, the sizes and the evidence for each finding. Each file here is one change: its goal, the finding it covers, a checklist, tests, the invariants it must keep, its decisions and a record of the work.

- **Status:** not started. Written 2026-12-11.
- **Written against:** `main` at `69d101351`. File and line citations are the report's. Findings marked *reported* were read by one sub-review only, so every ticket's first box is to re-open its sites.
- **Ticket count:** 63 tickets in 3 phases. Each of the report's 63 findings has a ticket: see [Finding to ticket](#finding-to-ticket). Two pairs of findings share a ticket because they are one change (T-4 with W-5 in [2006](2006-lean-live-update-envelope.md), W-4 with T-9 in [2017](2017-compressed-or-binary-request-bodies.md)), and two findings are split because half is plain and half is not (F-2 into [1002](1002-node-summary-rows-without-opening-prompts.md) and [2003](2003-conditional-node-summaries.md), M-2 into [1007](1007-lean-tool-schemas.md) and [3008](3008-deferred-tool-groups-for-up-front-providers.md)). The hosted landing page note is A-9 ([2025](2025-hosted-landing-page-assets.md)).
- **No saving is promised.** Sizes are the report's and carry its labels (*measured*, *computed*, *estimate*). Nothing was measured between two real machines.

## How to use this board

- **IDs.** Each ticket has a four-digit ID whose first digit is its phase. File names are `NNNN-kebab-case.md`. Finding IDs (`T-1`, `W-1`, …) are the report's.
- **Status.** A ticket's status lives in its front matter and this index mirrors it:
  - `not-started`;
  - `in-progress` (set `owner` and `branch`);
  - `blocked` (set `blocked_by`);
  - `done` (set `pr`, and no open boxes remain);
  - `dropped` (a dated reason in Notes).
- **One batch, one pipeline, one pull request.** Tickets are one change each so each can be read, dropped or reordered alone. They are grouped into [batches](#batches) that touch the same files, because every pipeline runs the full validation. Run a batch as one pipeline unless a ticket in it turns out to need its own review.
- **Ready.** A ticket is ready when every ticket in its *Depends on* column is `done` on `main` and nothing in [Do not run these in parallel](#do-not-run-these-in-parallel) is in progress.
- **Branches and PRs.** Put the IDs in the branch name and the PR title, for example branch `network-bytes-1005-1006-github-and-git` and title `perf(github): 1005, 1006 fewer bytes to GitHub`.
- **Updating status.** A status change reaches `main` with the PR that does the work. That PR sets `status: done` in the ticket and in its row here, and updates the report line or doc the ticket names.
- **Dropping a finding.** If a re-check shows a finding is wrong or already fixed, set the ticket to `dropped` with a dated reason in Notes. Do not delete the file.
- **Never tick partial work.** Work outside a ticket's scope gets a new ticket with the next free ID in its phase.
- **Measure where the ticket says so.** The repository's rule is in [efficiency-harness.md](../../docs/development/efficiency-harness.md#rules-for-efficiency-changes): a small fix whose mechanism is plain ships without a measurement; a new wire form or transport gets a baseline first. Phase 1 needs none. Phase 2 and 3 tickets name theirs in the first work boxes.
- **Validation.** Follow `AGENTS.md` ("Choosing validation for a change"). Each ticket lists the scenario suites its area adds.
- **Paid provider calls.** No ticket's tests may make them. Where behaviour can only be judged on a real model, the ticket says so under *Needs live evidence or user approval*: ask the user first.

## Phases

| Phase | What it holds | Tickets |
| --- | --- | --- |
| 1, small and plain | A change confined to a few files, with no new wire form. No baseline needed. | 1001–1014 (14) |
| 2, medium | A new conditional answer, a new small mechanism or a build change. Most start with a count or a size as their baseline. | 2001–2037 (37) |
| 3, structural | A transport or protocol change, or one that reopens a decision on record. Each needs a baseline, and several need the user's decision. | 3001–3012 (12) |

## Batches

A batch is a set of tickets to run as one pipeline. Order inside a batch follows the IDs unless the note says otherwise.

| Batch | Tickets | Why together |
| --- | --- | --- |
| composer drafts | [1001](1001-draft-saves-without-image-previews.md) | On its own: the draft save path. |
| transcript read triggers | [2004](2004-unread-acknowledged-without-forced-snapshot.md), [2005](2005-history-reconciliation-names-rows.md), [2007](2007-opening-history-page-once.md), [3004](3004-push-read-floor-under-data-saving.md) | All four change when `useNativeAgentSession.ts` issues a transcript read. |
| transcript delta version | [2006](2006-lean-live-update-envelope.md), [2008](2008-derive-message-content-from-text-parts.md), [2009](2009-live-message-ids-as-a-splice.md), [2010](2010-session-state-delta.md) | One negotiated delta version. 2006 defines it and the other three add to it. |
| workflow records | [2001](2001-workflow-record-reads-follow-what-changed.md), [2002](2002-kanban-board-conditional-and-lighter.md), [2012](2012-manifest-check-without-wasted-snapshots.md) | The same resource-sync handlers and the same pattern: a conditional answer for a record the client holds. |
| small reads | [1012](1012-narrower-small-reads.md), [2013](2013-pane-layout-selection-intent.md), [2014](2014-files-panel-one-request-per-tick.md), [2037](2037-batch-invoke-for-bursts.md) | Renderer read paths. 2037 goes last so it measures what the others leave. |
| federation summaries and polls | [1002](1002-node-summary-rows-without-opening-prompts.md), [2003](2003-conditional-node-summaries.md), [2015](2015-fewer-idle-requests-per-leaf.md), [2016](2016-batched-node-timers-per-window.md) | The command node's read model and its timers per leaf. 1002 first: it only sets an existing option. |
| discovery | [2011](2011-discovery-per-section-tokens.md), [2035](2035-discovery-reads-follow-command-revision.md) | Discovery tokens at the client hop and the revision at the bridge hop. |
| request bodies | [2017](2017-compressed-or-binary-request-bodies.md) | On its own: the gateway's request body reader. |
| compression between nodes | [2019](2019-compress-responses-without-a-length.md), [3001](3001-terminal-websocket-compression.md), [3002](3002-tailnet-leaf-hop-compression.md), [3003](3003-streaming-compressor-pool.md) | They share the gateway's compression code and its memory budget. 3003's heap figure comes first. |
| per-turn model text | [2032](2032-goal-carrier-sends-changes.md), [3007](3007-coordinator-rules-sent-once.md), [3009](3009-cursor-instructions-once-per-agent.md) | Each removes repeated text from model requests and each needs a signal that context was dropped. |
| renderer build | [1004](1004-compress-ttf-static-files.md), [2020](2020-split-terminal-font-text-and-icons.md), [2021](2021-settings-page-split-by-section.md), [2022](2022-merge-micro-chunks.md), [2023](2023-highlight-worker-es-format.md), [3006](3006-stable-chunk-names-across-releases.md), [3012](3012-monaco-typescript-worker-on-demand.md) | All change `vite.config.ts` or the build output, so one build baseline and one set of size pins serve them. |
| desktop package | [1003](1003-desktop-package-without-maps-and-declarations.md), [1011](1011-electron-languages.md), [2028](2028-generate-precompressed-siblings-on-host.md) | The desktop package's contents. |
| GitHub and git | [1005](1005-pr-batch-contexts-only-when-due.md), [1006](1006-background-fetch-without-tags.md), [1009](1009-conditional-small-outbound-reads.md), [1014](1014-watched-pr-sweep-only-when-notifying.md), [2029](2029-terminal-pr-discovery-batched.md) | Outbound GitHub, git and npm traffic from the backend. |
| tool lists | [1007](1007-lean-tool-schemas.md), [2030](2030-artifact-guidance-in-one-place.md), [2031](2031-shared-sub-schemas-published-once.md), [2036](2036-tools-list-cached-per-scope.md), [3008](3008-deferred-tool-groups-for-up-front-providers.md) | All change what `agent-tools.ts` publishes and move the same size pins. |
| environment naming | [1008](1008-lean-environment-naming-run.md) | On its own: one argument list. |
| previews | [1010](1010-seed-annotation-asset-cache.md), [2018](2018-compress-private-origin-preview-responses.md), [3010](3010-preview-tunnel-frame-compression.md), [3011](3011-macos-preview-port-reuse.md) | Service previews: the proxy, the tunnel and the external forward. |
| bridge sweep | [1013](1013-identity-for-host-bridges.md), [2033](2033-change-evidence-pulled-when-it-moves.md), [2034](2034-idle-backoff-for-every-observed-bridge.md) | The backend's sweep of its bridges. Loopback only: request counts, not network bytes. |
| image and toolchain downloads | [2026](2026-container-image-layer-order.md), [2027](2027-compressed-grok-download.md) | What a host downloads to run agents: the container image and a toolchain. |
| CLI follow | [2024](2024-cli-transcript-follow-after-cursor.md) | On its own: the published CLI. |
| hosted site | [2025](2025-hosted-landing-page-assets.md) | On its own: `apps/web-public`. |
| iOS asset cache | [3005](3005-ios-persistent-asset-cache.md) | On its own: the iOS shell. Needs the user's approval. |

### Do not run these in parallel

- **transcript read triggers** and **transcript delta version**, and [2011](2011-discovery-per-section-tokens.md) of **discovery**: all edit `useNativeAgentSession.ts` and the backend's progressive answers.
- Two pipelines inside **renderer build**: each moves the chunk graph.
- Two pipelines inside **tool lists**: each moves the schema size pins.
- **compression between nodes** and [2017](2017-compressed-or-binary-request-bodies.md) or [2018](2018-compress-private-origin-preview-responses.md): all edit the gateway's compression and body code.

## Suggested order

1. **Phase 1, by batch.** [1001](1001-draft-saves-without-image-previews.md), [1002](1002-node-summary-rows-without-opening-prompts.md), [1003](1003-desktop-package-without-maps-and-declarations.md), [1004](1004-compress-ttf-static-files.md), [1005](1005-pr-batch-contexts-only-when-due.md), [1006](1006-background-fetch-without-tags.md), [1007](1007-lean-tool-schemas.md) first: they are the report's "small and plain" list and need no decision beyond the ticket's own.
2. **The two compression decisions.** [3001](3001-terminal-websocket-compression.md) and [3002](3002-tailnet-leaf-hop-compression.md), after [3003](3003-streaming-compressor-pool.md)'s heap figure. Both reopen a choice made before a real link between two machines was weighed.
3. **Conditional and narrower reads.** [2001](2001-workflow-record-reads-follow-what-changed.md), [2002](2002-kanban-board-conditional-and-lighter.md), [2003](2003-conditional-node-summaries.md), [2004](2004-unread-acknowledged-without-forced-snapshot.md), [2011](2011-discovery-per-section-tokens.md), [2012](2012-manifest-check-without-wasted-snapshots.md), then the rest of their batches.
4. **Downloads.** [2020](2020-split-terminal-font-text-and-icons.md), [3006](3006-stable-chunk-names-across-releases.md), [3005](3005-ios-persistent-asset-cache.md), [2026](2026-container-image-layer-order.md).
5. **Model requests.** [3007](3007-coordinator-rules-sent-once.md), then [3008](3008-deferred-tool-groups-for-up-front-providers.md), each with a live check the user approves.

The gateway already records per-command request and response bytes in `/__orkestrator/metrics`. Reading that on a working profile for a few days would rank the recurring-read tickets by real use; no ticket here has a real-usage frequency.

## Phase 1: small and plain

| ID | Ticket | Status | Depends on | Findings | Size | Batch |
| --- | --- | --- | --- | --- | --- | --- |
| 1001 | [Composer: stop uploading image previews with every draft save](1001-draft-saves-without-image-previews.md) | not-started | — | T-1 | S | composer drafts |
| 1002 | [Federation: node summary reads omit settled opening prompts](1002-node-summary-rows-without-opening-prompts.md) | not-started | — | F-2 (opening prompts) | S | federation summaries and polls |
| 1003 | [Release: leave source maps and type declarations out of the desktop package](1003-desktop-package-without-maps-and-declarations.md) | not-started | — | R-1 | S | desktop package |
| 1004 | [Static files: compress TrueType fonts](1004-compress-ttf-static-files.md) | not-started | — | A-5 | S | renderer build |
| 1005 | [GitHub: the pull request batch asks for check contexts only when a rollup is due](1005-pr-batch-contexts-only-when-due.md) | not-started | — | X-1 | S | GitHub and git |
| 1006 | [Git: background fetches skip tags](1006-background-fetch-without-tags.md) | not-started | — | X-2 | S | GitHub and git |
| 1007 | [Agent tools: publish lean schemas in the tool lists](1007-lean-tool-schemas.md) | not-started | — | M-2 (schema bounds) | S | tool lists |
| 1008 | [Environment naming uses the lean one-shot run](1008-lean-environment-naming-run.md) | not-started | — | X-5 | S | environment naming |
| 1009 | [Outbound: conditional update, range and dependency reads](1009-conditional-small-outbound-reads.md) | not-started | — | X-6 | S | GitHub and git |
| 1010 | [Annotations: the window that uploads a capture does not download it again](1010-seed-annotation-asset-cache.md) | not-started | — | V-5 | S | previews |
| 1011 | [Release: ship only the Electron locales the app uses](1011-electron-languages.md) | not-started | — | R-6 | S | desktop package |
| 1012 | [Renderer: three reads ask for less](1012-narrower-small-reads.md) | not-started | — | P-8 | S | small reads |
| 1013 | [Bridges: do not ask host bridges for gzip on loopback](1013-identity-for-host-bridges.md) | not-started | — | B-4 | S | bridge sweep |
| 1014 | [GitHub: the watched pull request sweep reads only when someone is notified](1014-watched-pr-sweep-only-when-notifying.md) | not-started | — | X-3 | S | GitHub and git |

## Phase 2: medium

| ID | Ticket | Status | Depends on | Findings | Size | Batch |
| --- | --- | --- | --- | --- | --- | --- |
| 2001 | [Workflows: a transcript checkpoint does not make every client re-read the control record](2001-workflow-record-reads-follow-what-changed.md) | not-started | — | P-1 | M | workflow records |
| 2002 | [Kanban: a conditional board read with body-free rows](2002-kanban-board-conditional-and-lighter.md) | not-started | — | P-2 | M | workflow records |
| 2003 | [Federation: node summaries answer unchanged, send icons by hash and re-read one project](2003-conditional-node-summaries.md) | not-started | [1002](1002-node-summary-rows-without-opening-prompts.md) | F-2 (conditional reads, icons, per-project) | M | federation summaries and polls |
| 2004 | [Transcripts: acknowledge unread results without a forced snapshot](2004-unread-acknowledged-without-forced-snapshot.md) | not-started | — | T-2 | M | transcript read triggers |
| 2005 | [Transcripts: a history reconciliation re-reads the rows that changed](2005-history-reconciliation-names-rows.md) | not-started | — | T-3 | M | transcript read triggers |
| 2006 | [Transcripts: live-update answers omit what the base already says](2006-lean-live-update-envelope.md) | not-started | — | T-4, W-5 | M | transcript delta version |
| 2007 | [Transcripts: the automatic opening history page loads once per session](2007-opening-history-page-once.md) | not-started | — | T-5 | S | transcript read triggers |
| 2008 | [Transcripts: assistant prose is sent once](2008-derive-message-content-from-text-parts.md) | not-started | [2006](2006-lean-live-update-envelope.md) | T-6 | M | transcript delta version |
| 2009 | [Transcripts: the live id list changes by a splice](2009-live-message-ids-as-a-splice.md) | not-started | [2006](2006-lean-live-update-envelope.md) | T-7 | S | transcript delta version |
| 2010 | [Transcripts: session state changes by field](2010-session-state-delta.md) | not-started | [2006](2006-lean-live-update-envelope.md) | T-8 | M | transcript delta version |
| 2011 | [Discovery: a token per section, and one read at a time](2011-discovery-per-section-tokens.md) | not-started | — | P-4 | M | discovery |
| 2012 | [Resource sync: the five-minute check stops replaying applied changes](2012-manifest-check-without-wasted-snapshots.md) | not-started | — | P-5 | M | workflow records |
| 2013 | [Pane layout: a tab click sends a selection, not four layouts](2013-pane-layout-selection-intent.md) | not-started | — | P-6 | S | small reads |
| 2014 | [Files panel: one conditional request per poll](2014-files-panel-one-request-per-tick.md) | not-started | — | P-7 | M | small reads |
| 2015 | [Federation: fewer idle requests from a command node to each leaf](2015-fewer-idle-requests-per-leaf.md) | not-started | — | F-3 | M | federation summaries and polls |
| 2016 | [Federation: one lease renewal and one usage read per window](2016-batched-node-timers-per-window.md) | not-started | — | F-4 | S | federation summaries and polls |
| 2017 | [Gateway: large uploads stop travelling as uncompressed base64](2017-compressed-or-binary-request-bodies.md) | not-started | — | W-4, T-9 | M | request bodies |
| 2018 | [Previews: the private-origin proxy compresses identity text responses](2018-compress-private-origin-preview-responses.md) | not-started | — | V-2 | M | previews |
| 2019 | [Proxy and relay: compress compressible responses that declare no length](2019-compress-responses-without-a-length.md) | not-started | — | V-3 | M | compression between nodes |
| 2020 | [Renderer: split the terminal font into text and icon files](2020-split-terminal-font-text-and-icons.md) | not-started | — | A-2 | M | renderer build |
| 2021 | [Renderer: split the Settings chunk by section](2021-settings-page-split-by-section.md) | not-started | — | A-3 | M | renderer build |
| 2022 | [Renderer: merge chunks too small to be worth a request](2022-merge-micro-chunks.md) | not-started | — | A-6 | M | renderer build |
| 2023 | [Renderer: the highlight worker loads grammars on demand](2023-highlight-worker-es-format.md) | not-started | — | A-7 | S | renderer build |
| 2024 | [CLI: `session transcript --follow` reads only what is new](2024-cli-transcript-follow-after-cursor.md) | not-started | — | A-8 | M | CLI follow |
| 2025 | [Hosted site: a right-sized logo and its own stylesheet](2025-hosted-landing-page-assets.md) | not-started | — | A-9 | S | hosted site |
| 2026 | [Container image: order layers so a CLI bump does not re-pull Chromium](2026-container-image-layer-order.md) | not-started | — | R-3 | M | image and toolchain downloads |
| 2027 | [Toolchain: download Grok compressed if the vendor publishes it so](2027-compressed-grok-download.md) | not-started | — | R-4 | S | image and toolchain downloads |
| 2028 | [Desktop package: generate the web client's compressed siblings on the host](2028-generate-precompressed-siblings-on-host.md) | not-started | — | R-5 | M | desktop package |
| 2029 | [Pull requests: finished environments stop costing one `gh` call each](2029-terminal-pr-discovery-batched.md) | not-started | — | X-4 | M | GitHub and git |
| 2030 | [Model requests: artifact guidance is sent once](2030-artifact-guidance-in-one-place.md) | not-started | — | M-4 | S | tool lists |
| 2031 | [Model requests: update tools take a patch, not a second copy of the schema](2031-shared-sub-schemas-published-once.md) | not-started | — | M-5 | S | tool lists |
| 2032 | [Goals: later iterations send what changed](2032-goal-carrier-sends-changes.md) | not-started | — | M-6 | S | per-turn model text |
| 2033 | [Bridges: pull change evidence only when its cursor moved](2033-change-evidence-pulled-when-it-moves.md) | not-started | — | B-1 | S | bridge sweep |
| 2034 | [Bridges: Cursor, Pi, Grok and Antigravity back off when idle](2034-idle-backoff-for-every-observed-bridge.md) | not-started | — | B-2 | S | bridge sweep |
| 2035 | [Discovery: skip the bridge's command read while its revision holds](2035-discovery-reads-follow-command-revision.md) | not-started | — | B-3 | S | discovery |
| 2036 | [Agent MCP: `tools/list` is built once per scope](2036-tools-list-cached-per-scope.md) | not-started | — | B-5 | S | tool lists |
| 2037 | [Gateway: one request for commands the client issues together](2037-batch-invoke-for-bursts.md) | not-started | [1012](1012-narrower-small-reads.md), [2013](2013-pane-layout-selection-intent.md), [2014](2014-files-panel-one-request-per-tick.md) | W-3 | M | small reads |

## Phase 3: structural

| ID | Ticket | Status | Depends on | Findings | Size | Batch |
| --- | --- | --- | --- | --- | --- | --- |
| 3001 | [Terminal WebSocket: compress messages for leaf terminals](3001-terminal-websocket-compression.md) | not-started | — | W-1 | L | compression between nodes |
| 3002 | [Federation: stop treating a tailnet leaf as a LAN for compression](3002-tailnet-leaf-hop-compression.md) | not-started | — | F-1 | L | compression between nodes |
| 3003 | [Gateway: the busiest streams get the compressors](3003-streaming-compressor-pool.md) | not-started | — | W-2 | M | compression between nodes |
| 3004 | [Data saving: floor transcript-only reads at one a second](3004-push-read-floor-under-data-saving.md) | not-started | — | P-3 | S | transcript read triggers |
| 3005 | [iOS: keep static assets between launches](3005-ios-persistent-asset-cache.md) | not-started | — | A-1 | M | iOS asset cache |
| 3006 | [Renderer: a release does not rename chunks whose bytes did not change](3006-stable-chunk-names-across-releases.md) | not-started | — | R-2 | M | renderer build |
| 3007 | [Coordinator: fixed rules go out once, not in every turn's message](3007-coordinator-rules-sent-once.md) | not-started | — | M-1 | L | per-turn model text |
| 3008 | [Tool lists: rarely used groups behind find, describe and run](3008-deferred-tool-groups-for-up-front-providers.md) | not-started | [1007](1007-lean-tool-schemas.md) | M-2 (provider half) | M | tool lists |
| 3009 | [Cursor: general instructions once per agent, not on every prompt](3009-cursor-instructions-once-per-agent.md) | not-started | — | M-3 | M | per-turn model text |
| 3010 | [Previews: compress tunnel frames for a remote desktop](3010-preview-tunnel-frame-compression.md) | not-started | — | V-1 | L | previews |
| 3011 | [Previews: macOS tries the last port first](3011-macos-preview-port-reuse.md) | not-started | — | V-4 | S | previews |
| 3012 | [Editor: decide whether TypeScript files need Monaco's TypeScript worker](3012-monaco-typescript-worker-on-demand.md) | not-started | — | A-4 | S | renderer build |

Size is the work, not the saving: S is a few files, M is a new small mechanism with its tests, L crosses a transport or several packages.

## Finding to ticket

| Report section | Finding | Ticket |
| --- | --- | --- |
| [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) | T-1 | [1001](1001-draft-saves-without-image-previews.md) |
| [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) | T-2 | [2004](2004-unread-acknowledged-without-forced-snapshot.md) |
| [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) | T-3 | [2005](2005-history-reconciliation-names-rows.md) |
| [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) | T-4 | [2006](2006-lean-live-update-envelope.md) |
| [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) | T-5 | [2007](2007-opening-history-page-once.md) |
| [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) | T-6 | [2008](2008-derive-message-content-from-text-parts.md) |
| [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) | T-7 | [2009](2009-live-message-ids-as-a-splice.md) |
| [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) | T-8 | [2010](2010-session-state-delta.md) |
| [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) | T-9 | [2017](2017-compressed-or-binary-request-bodies.md) |
| [W. Gateway transport](../../docs/reports/2026-12-11-network-bytes-review.md#w-gateway-transport) | W-1 | [3001](3001-terminal-websocket-compression.md) |
| [W. Gateway transport](../../docs/reports/2026-12-11-network-bytes-review.md#w-gateway-transport) | W-2 | [3003](3003-streaming-compressor-pool.md) |
| [W. Gateway transport](../../docs/reports/2026-12-11-network-bytes-review.md#w-gateway-transport) | W-3 | [2037](2037-batch-invoke-for-bursts.md) |
| [W. Gateway transport](../../docs/reports/2026-12-11-network-bytes-review.md#w-gateway-transport) | W-4 | [2017](2017-compressed-or-binary-request-bodies.md) |
| [W. Gateway transport](../../docs/reports/2026-12-11-network-bytes-review.md#w-gateway-transport) | W-5 | [2006](2006-lean-live-update-envelope.md) |
| [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) | P-1 | [2001](2001-workflow-record-reads-follow-what-changed.md) |
| [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) | P-2 | [2002](2002-kanban-board-conditional-and-lighter.md) |
| [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) | P-3 | [3004](3004-push-read-floor-under-data-saving.md) |
| [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) | P-4 | [2011](2011-discovery-per-section-tokens.md) |
| [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) | P-5 | [2012](2012-manifest-check-without-wasted-snapshots.md) |
| [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) | P-6 | [2013](2013-pane-layout-selection-intent.md) |
| [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) | P-7 | [2014](2014-files-panel-one-request-per-tick.md) |
| [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) | P-8 | [1012](1012-narrower-small-reads.md) |
| [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) | F-1 | [3002](3002-tailnet-leaf-hop-compression.md) |
| [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) | F-2 | [1002](1002-node-summary-rows-without-opening-prompts.md), [2003](2003-conditional-node-summaries.md) |
| [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) | F-3 | [2015](2015-fewer-idle-requests-per-leaf.md) |
| [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) | F-4 | [2016](2016-batched-node-timers-per-window.md) |
| [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) | V-1 | [3010](3010-preview-tunnel-frame-compression.md) |
| [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) | V-2 | [2018](2018-compress-private-origin-preview-responses.md) |
| [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) | V-3 | [2019](2019-compress-responses-without-a-length.md) |
| [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) | V-4 | [3011](3011-macos-preview-port-reuse.md) |
| [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) | V-5 | [1010](1010-seed-annotation-asset-cache.md) |
| [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) | A-1 | [3005](3005-ios-persistent-asset-cache.md) |
| [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) | A-2 | [2020](2020-split-terminal-font-text-and-icons.md) |
| [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) | A-3 | [2021](2021-settings-page-split-by-section.md) |
| [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) | A-4 | [3012](3012-monaco-typescript-worker-on-demand.md) |
| [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) | A-5 | [1004](1004-compress-ttf-static-files.md) |
| [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) | A-6 | [2022](2022-merge-micro-chunks.md) |
| [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) | A-7 | [2023](2023-highlight-worker-es-format.md) |
| [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) | A-8 | [2024](2024-cli-transcript-follow-after-cursor.md) |
| [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) | A-9 | [2025](2025-hosted-landing-page-assets.md) |
| [R. Releases, toolchains and the container image](../../docs/reports/2026-12-11-network-bytes-review.md#r-releases-toolchains-and-the-container-image) | R-1 | [1003](1003-desktop-package-without-maps-and-declarations.md) |
| [R. Releases, toolchains and the container image](../../docs/reports/2026-12-11-network-bytes-review.md#r-releases-toolchains-and-the-container-image) | R-2 | [3006](3006-stable-chunk-names-across-releases.md) |
| [R. Releases, toolchains and the container image](../../docs/reports/2026-12-11-network-bytes-review.md#r-releases-toolchains-and-the-container-image) | R-3 | [2026](2026-container-image-layer-order.md) |
| [R. Releases, toolchains and the container image](../../docs/reports/2026-12-11-network-bytes-review.md#r-releases-toolchains-and-the-container-image) | R-4 | [2027](2027-compressed-grok-download.md) |
| [R. Releases, toolchains and the container image](../../docs/reports/2026-12-11-network-bytes-review.md#r-releases-toolchains-and-the-container-image) | R-5 | [2028](2028-generate-precompressed-siblings-on-host.md) |
| [R. Releases, toolchains and the container image](../../docs/reports/2026-12-11-network-bytes-review.md#r-releases-toolchains-and-the-container-image) | R-6 | [1011](1011-electron-languages.md) |
| [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) | X-1 | [1005](1005-pr-batch-contexts-only-when-due.md) |
| [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) | X-2 | [1006](1006-background-fetch-without-tags.md) |
| [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) | X-3 | [1014](1014-watched-pr-sweep-only-when-notifying.md) |
| [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) | X-4 | [2029](2029-terminal-pr-discovery-batched.md) |
| [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) | X-5 | [1008](1008-lean-environment-naming-run.md) |
| [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) | X-6 | [1009](1009-conditional-small-outbound-reads.md) |
| [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) | M-1 | [3007](3007-coordinator-rules-sent-once.md) |
| [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) | M-2 | [1007](1007-lean-tool-schemas.md), [3008](3008-deferred-tool-groups-for-up-front-providers.md) |
| [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) | M-3 | [3009](3009-cursor-instructions-once-per-agent.md) |
| [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) | M-4 | [2030](2030-artifact-guidance-in-one-place.md) |
| [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) | M-5 | [2031](2031-shared-sub-schemas-published-once.md) |
| [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) | M-6 | [2032](2032-goal-carrier-sends-changes.md) |
| [B. Backend to bridge](../../docs/reports/2026-12-11-network-bytes-review.md#b-backend-to-bridge) | B-1 | [2033](2033-change-evidence-pulled-when-it-moves.md) |
| [B. Backend to bridge](../../docs/reports/2026-12-11-network-bytes-review.md#b-backend-to-bridge) | B-2 | [2034](2034-idle-backoff-for-every-observed-bridge.md) |
| [B. Backend to bridge](../../docs/reports/2026-12-11-network-bytes-review.md#b-backend-to-bridge) | B-3 | [2035](2035-discovery-reads-follow-command-revision.md) |
| [B. Backend to bridge](../../docs/reports/2026-12-11-network-bytes-review.md#b-backend-to-bridge) | B-4 | [1013](1013-identity-for-host-bridges.md) |
| [B. Backend to bridge](../../docs/reports/2026-12-11-network-bytes-review.md#b-backend-to-bridge) | B-5 | [2036](2036-tools-list-cached-per-scope.md) |

## Tickets that wait on the user

These can be prepared by an agent, but a step in each is the user's.

| Ticket | What the user decides or approves |
| --- | --- |
| [3004](3004-push-read-floor-under-data-saving.md) | Whether the data saving preference should slow streaming text to one read a second. |
| [3005](3005-ios-persistent-asset-cache.md) | Persisting static assets in the iOS web view, against the recorded ephemeral-session decision. |
| [3011](3011-macos-preview-port-reuse.md) | Reusing a preview origin on macOS, which keeps the previewed site's storage between opens. |
| [3012](3012-monaco-typescript-worker-on-demand.md) | Whether the file editor needs TypeScript completions. |
| [3007](3007-coordinator-rules-sent-once.md) | A run of the live coordinator suite, which makes paid provider calls. |
| [3008](3008-deferred-tool-groups-for-up-front-providers.md) | Paid model turns to check that agents find grouped tools. |
| [3009](3009-cursor-instructions-once-per-agent.md) | A paid Cursor session to check behaviour after compaction. |
| [2030](2030-artifact-guidance-in-one-place.md) | A paid model turn to check artifact output with one copy of the guidance. |
| [2032](2032-goal-carrier-sends-changes.md) | A paid model turn to check a goal with the short carrier. |
| [2025](2025-hosted-landing-page-assets.md) | Deploying the hosted site. |

Two real machines are needed to confirm [3001](3001-terminal-websocket-compression.md), [3002](3002-tailnet-leaf-hop-compression.md), [3010](3010-preview-tunnel-frame-compression.md) on a real link, and a physical iOS device for [3005](3005-ios-persistent-asset-cache.md). Each ticket says so under *Needs live evidence or user approval*.

## Decisions on record that a ticket reopens

| Ticket | Decision on record |
| --- | --- |
| [3001](3001-terminal-websocket-compression.md) | No `permessage-deflate` for the terminal WebSocket "while it is opt-in" ([remote-bandwidth.md](../../docs/development/remote-bandwidth.md)). |
| [3002](3002-tailnet-leaf-hop-compression.md) | The relay asks a LAN or tailnet leaf for `identity` ([remote-gateway.md](../../docs/architecture/remote-gateway.md#compression-and-terminal-transport)). |
| [3004](3004-push-read-floor-under-data-saving.md) | Push frames are change signals and a viewer reads up to once per frame; data saving "is kept as it is" ([push-events.md](../../docs/architecture/push-events.md)). |
| [2006](2006-lean-live-update-envelope.md) | The same push design, for the shape of a live-update answer. |
| [3005](3005-ios-persistent-asset-cache.md) | The iOS web session is ephemeral ([apps/ios/README.md](../../apps/ios/README.md)). |
| [2021](2021-settings-page-split-by-section.md) | Settings is preloaded because its shortcuts give no warning (`startup-preloads.ts`). The ticket keeps a preload. |
| [2024](2024-cli-transcript-follow-after-cursor.md) | CLI follow polling is within budget, so no push follow ([public-cli.md](../../docs/architecture/public-cli.md)). The ticket keeps polling. |
| [3011](3011-macos-preview-port-reuse.md) | macOS always uses an OS-assigned port ([browser-previews.md](../../docs/architecture/browser-previews.md)). |
| [3007](3007-coordinator-rules-sent-once.md) | The coordinator context is paid on every turn ([coordinator.md](../../docs/architecture/coordinator.md)). |
| [3009](3009-cursor-instructions-once-per-agent.md) | Cursor's frame carries the instructions on every prompt (`bridges/cursor-bridge/src/prompt.ts`). |
| [3003](3003-streaming-compressor-pool.md) | The streaming compressor ceiling of 8 is a settled bound ([remote-gateway.md](../../docs/architecture/remote-gateway.md)). |

## Not ticketed

- **Already settled.** The report's ["Already settled, not proposed again"](../../docs/reports/2026-12-11-network-bytes-review.md#already-settled-not-proposed-again) list. Nothing there is reopened except by the tickets in the table above.
- **`AGENTS.md` injected whole** (up to 256 KiB per session that does not load it itself). Nothing lossless shortens it except a shorter file, which is an editorial matter and not a change to the app.
- **Not reviewed.** Initialization logs, the design controller, the connection switcher's probe, scheduled-job payloads and voice. A finding in one of those gets a new ticket here.
- **Not measured.** Linux AppImage contents, the hosted client's bundle and real container layer sizes. The tickets that depend on them measure first.
